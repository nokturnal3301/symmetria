/**
 * SQL compiler entry: turns a query plan into a compiled query (SQL, parameters, decoder) and executes it on a driver.
 */
import { createRowDecoder, cloneParameter } from "../codecs";
import { QueryError } from "../../errors";
import { located, startSite, type CallSite } from "../../call-site";
import { withStatement } from "../../driver/errors";
import { violatedColumns } from "../write/violated-columns";
import { throwDataErrors } from "../codecs/deferred";
import { executorProfiling } from "../../observability/profiling";
import { postgresRenderer, shapeRenderer } from "./postgres/render";
import { batchCollectors } from "../plan/batching";
import type {
  PlaceholderNode,
  PredicateDescription,
  ScopePredicate,
} from "../expressions";
import {
  normalizeResult,
  type CompiledQuery,
  type ExecutionResult,
  type MutationPlan,
  type QueryExecutor,
  type SelectPlan,
} from "../plan/types";
import { createCompilation, quoteIdentifier, type ScopeSlot } from "./state";
import { predicateSql } from "./predicates";
import { selectSql } from "./select";
import { resultOutput } from "./output";
import { mutationSql } from "./mutations";
import { collectCommonTables, withClause } from "./cte";

export { quoteIdentifier };

/** A compiled plan and where its $scope() filters landed; never handed to callers. */
export type CompiledStatement = CompiledQuery & {
  readonly scopes: readonly ScopeSlot[] | undefined;
  /** How the statement names its sources, for a part of it rendered again. */
  readonly reservedAliases: boolean;
  /** Whether it holds a sql`` template, which decides the form of that part too. */
  readonly handwritten: boolean;
};

type Placeholder = (node: PlaceholderNode) => unknown;

const compileStatement = (
  plan: SelectPlan | MutationPlan,
  placeholder?: Placeholder,
  scopeValues?: ReadonlyMap<ScopePredicate, PredicateDescription>,
  shapeOnly = false,
  /** Write every source under its reserved name (see `compile/aliases.ts`). */
  reservedAliases = false,
): CompiledStatement => {
  const output = shapeOnly ? undefined : resultOutput(plan);
  const compilation = createCompilation(
    output?.plan ?? plan,
    shapeOnly ? shapeRenderer : postgresRenderer,
    placeholder,
    (query, outerBindings, jsonValues, jsonOutput) =>
      selectSql(compilation, query, outerBindings, jsonValues, jsonOutput),
    scopeValues,
    shapeOnly,
  );

  if (reservedAliases) compilation.reservedAliases = true;
  if (output?.sources) compilation.outputSources = output.sources;
  collectCommonTables(compilation);

  const prologue = compilation.commonTables.size ? withClause(compilation) : "";
  const statement = `${prologue}${
    compilation.plan.kind === "select"
      ? selectSql(compilation, compilation.plan, {}, false, true)
      : mutationSql(compilation, compilation.plan)
  }`;

  // The readable names were given on what the plan holds. Should the
  // rendered statement hold anything else that one of them could mean, it is
  // written again with reserved names, which nothing else can be.
  if (compilation.readable && !compilation.readable.holds()) {
    return compileStatement(plan, placeholder, scopeValues, shapeOnly, true);
  }

  return {
    sql: statement,
    parameters: compilation.parameters,
    scopes: compilation.scopes,
    reservedAliases: compilation.reservedAliases,
    handwritten: compilation.handwritten,
  };
};

/** One $scope() result rendered where its slot sits, or undefined when it cannot be. */
const renderScope = (
  plan: SelectPlan | MutationPlan,
  statement: CompiledStatement,
  slot: ScopeSlot,
  predicate: PredicateDescription,
  values: ReadonlyMap<ScopePredicate, PredicateDescription>,
  placeholder?: Placeholder,
): CompiledQuery | undefined => {
  // The current values reach filters nested in this one, such as a scoped
  // query built earlier and used inside another $scope() callback.
  const compilation = createCompilation(
    plan,
    postgresRenderer,
    placeholder,
    (query, outerBindings, jsonValues, jsonOutput) =>
      selectSql(compilation, query, outerBindings, jsonValues, jsonOutput),
    values,
  );

  // Numbering continues from the slot, so equal SQL means equal parameter positions.
  compilation.parameters.length = slot.start;

  for (const [binding, alias] of slot.aliases) {
    compilation.aliasNames.set(binding, alias);
  }

  // Sources inside the filter take the names they took in the statement,
  // and its nested queries the forms they took there.
  compilation.reservedAliases = statement.reservedAliases;
  compilation.handwritten = statement.handwritten;
  compilation.readable = slot.names?.replay(slot.from, slot.to);

  try {
    return {
      sql: predicateSql(compilation, predicate, slot.bindings),
      parameters: compilation.parameters.slice(slot.start),
    };
  } catch {
    // Such as a CTE inside the filter: the full recompilation below handles it.
    return undefined;
  }
};

/**
 * `$scope()` callbacks may read a changing value (the current tenant), so a
 * compiled or prepared statement never reuses their values from build time:
 * every execution runs each callback again and binds its current values in
 * place. When a callback's current result renders different SQL, such as a
 * longer IN list, the statement is compiled again with the current results.
 */
export const currentScopes = (
  plan: SelectPlan | MutationPlan,
  statement: CompiledStatement,
  parameters: unknown[],
  placeholder?: Placeholder,
): CompiledQuery => {
  const values = new Map<ScopePredicate, PredicateDescription>();

  for (const slot of statement.scopes!) {
    const { description } = slot;

    if (!values.has(description)) {
      // A value the callback's codecs reject fails this execution.
      values.set(
        description,
        throwDataErrors(() => description.evaluate(description.binding)),
      );
    }
  }

  // Slots are recorded in rendering order; splice from the end so earlier
  // positions stay valid even if a nested filter is recorded before its parent.
  const slots = [...statement.scopes!].sort((a, b) => b.start - a.start);

  for (const slot of slots) {
    const rendered = renderScope(
      plan,
      statement,
      slot,
      values.get(slot.description)!,
      values,
      placeholder,
    );

    if (!rendered || rendered.sql !== slot.sql) {
      const recompiled = compileStatement(plan, placeholder, values);

      return { sql: recompiled.sql, parameters: recompiled.parameters };
    }

    parameters.splice(
      slot.start,
      slot.end - slot.start,
      ...rendered.parameters,
    );
  }

  return { sql: statement.sql, parameters };
};

/** A plan compiled now, with the current values of its $scope() filters. */
export const compileQuery = (
  plan: SelectPlan | MutationPlan,
  placeholder?: Placeholder,
): CompiledQuery => {
  const statement = compileStatement(plan, placeholder);

  return statement.scopes
    ? currentScopes(plan, statement, statement.parameters.slice(), placeholder)
    : { sql: statement.sql, parameters: statement.parameters };
};

/** A plan compiled once with placeholders; bind it with currentScopes() per execution. */
export const compileTemplate = (
  plan: SelectPlan | MutationPlan,
  placeholder: Placeholder,
): CompiledStatement => compileStatement(plan, placeholder);

/**
 * What a plan asks for, apart from its $scope() filters: the SQL with a marker
 * where each filter sits, and the parameters outside them. It is the same
 * whatever the callbacks return now or returned when the query was built, so
 * it can identify the query (a page cursor's fingerprint); it cannot run.
 */
export const compileShape = (
  plan: SelectPlan | MutationPlan,
): CompiledQuery => {
  const statement = compileStatement(plan, undefined, undefined, true);

  return { sql: statement.sql, parameters: statement.parameters };
};

type CachedCompilation = CompiledStatement & {
  /** Object-backed parameters must be re-cloned for every caller. */
  readonly objects: boolean;
};

const compiledPlans = new WeakMap<
  SelectPlan | MutationPlan,
  CachedCompilation
>();

/**
 * Plans are frozen, so their SQL is compiled once; every call still receives a
 * detached parameters array, with $scope() values current at the call.
 */
export const compilePlan = (plan: SelectPlan | MutationPlan): CompiledQuery => {
  let cached = compiledPlans.get(plan);

  if (!cached) {
    const compiled = compileStatement(plan);

    cached = {
      ...compiled,
      objects: compiled.parameters.some(
        (value) => value !== null && typeof value === "object",
      ),
    };

    compiledPlans.set(plan, cached);
  }

  const parameters = cached.objects
    ? cached.parameters.map(cloneParameter)
    : cached.parameters.slice();

  return cached.scopes
    ? currentScopes(plan, cached, parameters)
    : { sql: cached.sql, parameters };
};

/**
 * Compiles and runs a plan; a compilation error, such as a deferred data
 * error, rejects. `site` is where the application made the query, for the
 * stack of a failure (see `located()`).
 */
export const executePlan = (
  plan: SelectPlan | MutationPlan,
  executor?: QueryExecutor,
  site?: CallSite | null,
): Promise<ExecutionResult> => {
  // Inside an open $batch(), a read waits for the batch's single statement.
  const batched =
    executor && plan.kind === "select"
      ? batchCollectors.get(executor)?.add(plan)
      : undefined;

  if (batched) {
    return batched;
  }

  // Called by the application itself (execute(), a prepared query), this is
  // the place. A caller that recorded one, or that has none to give (`null`:
  // a statement the library runs for a query of its own), passes it.
  const here = site === undefined ? startSite() : undefined;

  const profile = executorProfiling(executor);
  const started = profile ? performance.now() : 0;
  let compiled: CompiledQuery;

  try {
    compiled = compilePlan(plan);
  } catch (error) {
    return Promise.reject(error);
  }

  return executeCompiled(
    plan,
    compiled,
    executor,
    profile ? performance.now() - started : 0,
    here ?? site,
    !here,
  );
};

/**
 * The rows of a plan, for the `then` of a query: its promise takes the
 * engine's own resolve and reject functions as they are
 * (`executeRows(plan, executor, site).then(onFulfilled, onRejected)`), which
 * is what lets V8 follow an `await` of the query back to the code that
 * awaits it. A callback wrapped around `onFulfilled` ends the trace there.
 */
export const executeRows = async (
  plan: SelectPlan | MutationPlan,
  executor?: QueryExecutor,
  site?: CallSite | null,
): Promise<ExecutionResult["rows"]> =>
  (await executePlan(plan, executor, site)).rows;

/** PostgreSQL's wire protocol counts a statement's bound values in 16 bits. */
const PARAMETER_LIMIT = 65535;

/**
 * What a failed statement reports: a database error names the statement
 * (also one from an executor of the caller's own) and, for a constraint of
 * the table a write wrote, the columns the schema declares it on; its stack
 * leads back to the code that ran the query.
 */
const failed = (
  error: unknown,
  plan: SelectPlan | MutationPlan,
  compiled: CompiledQuery,
  site: CallSite | undefined,
  recorded: boolean,
): unknown => {
  if (error instanceof QueryError) {
    withStatement(error, compiled);

    if (
      plan.kind !== "select" &&
      (error as { columns?: unknown }).columns === undefined
    ) {
      const columns = violatedColumns(plan.root.table, error);

      if (columns) {
        Object.defineProperty(error, "columns", {
          value: columns,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  }

  return located(error, site, executeCompiled, recorded);
};

export const executeCompiled = async (
  plan: SelectPlan | MutationPlan,
  compiled: CompiledQuery,
  executor?: QueryExecutor,
  compileMs = 0,
  /**
   * Where the application made the query, or `null` for a statement with no
   * place to record. Left out, it is the place this function was called
   * from, which is the application's only when it runs the query itself
   * (a prepared query, a lookup).
   */
  site?: CallSite | null,
  /**
   * False when `site` is only where the execution started, which an `await`
   * starts from no application code: a caller further out that recorded the
   * real place may still say so.
   */
  recorded = true,
): Promise<ExecutionResult> => {
  if (site === undefined) {
    site = startSite();
    recorded = false;
  }

  if (!executor) {
    throw new Error(
      "symmetria: configure a query executor or driver before calling execute()",
    );
  }

  // The drivers would send a count that wrapped around, which PostgreSQL
  // answers with a misleading protocol error (a ConnectionError on pg).
  if (compiled.parameters.length > PARAMETER_LIMIT) {
    throw failed(
      new QueryError(
        `symmetria: the statement binds ${compiled.parameters.length} values; PostgreSQL takes at most 65,535 in one statement. An in() list of plain values binds as one array, a list of expressions one value each`,
        { kind: "other", sqlState: "54000" },
        undefined,
      ),
      plan,
      compiled,
      site ?? undefined,
      recorded,
    );
  }

  const profile = executorProfiling(executor);
  let decodeMs = 0;

  try {
    // A write without RETURNING returns no rows to count.
    const result = normalizeResult(
      await executor(compiled),
      plan.kind !== "select" && !plan.selection.length && !plan.checks,
    );
    const started = profile ? performance.now() : 0;
    const rows = result.rows.map(rowDecoder(plan));
    decodeMs = profile ? performance.now() - started : 0;

    return {
      rows,
      affectedRows: result.affectedRows,
    };
  } catch (error) {
    throw failed(error, plan, compiled, site ?? undefined, recorded);
  } finally {
    profile?.annotate(compiled, { kind: plan.kind, compileMs, decodeMs });
  }
};

const rowDecoders = new WeakMap<
  SelectPlan | MutationPlan,
  ReturnType<typeof createRowDecoder>
>();

/** The cached row decoder of a plan, shared by execute() and stream(). */
export const rowDecoder = (
  plan: SelectPlan | MutationPlan,
): ReturnType<typeof createRowDecoder> => {
  let decode = rowDecoders.get(plan);

  if (!decode) {
    decode = createRowDecoder(resultOutput(plan).plan.selection, true);
    rowDecoders.set(plan, decode);
  }

  return decode;
};

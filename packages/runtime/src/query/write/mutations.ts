/**
 * Table mutation builders: insert, update, delete and upsert with RETURNING; whole-table UPDATE/DELETE
 * must be confirmed with all(), and so must one whose filter holds for every row (truth() and the
 * checks around it). A scoped database's writes check every written row against the scope.
 */
import {
  type MutationPlan,
  type TableBinding,
  type QueryExecutor,
  type SelectPlan,
  type CompiledQuery,
  WRITE_TAG,
} from "../plan/types";
import {
  type RuntimeScope,
  createScope,
  initialPlan,
  readSelection,
} from "../select";
import { type MutationOptions } from "./types";
import { executorProfiling } from "../../observability/profiling";
import { freeze } from "../plan/freeze";
import { type ColumnSnapshot, primaryKeyColumns } from "../../schema/assembly";
import {
  type ValueNode,
  type Predicate,
  type PredicateDescription,
  and,
  readPredicate,
} from "../expressions";
import { shapeFrame } from "../select/scope";
import { type PredicateList } from "../select/types";
import { writeKeySubqueries } from "../compile/select";
import { truth } from "./safety/analysis";
import { mutationValues } from "./values";
import { collectDataErrors, dataError } from "../codecs/deferred";
import { columnsOnly } from "../select/suggest";
import { createExecution } from "./execution";
import {
  prepareGuard,
  everyRowRefusal,
  emptiedBy,
  everyRowErrors,
} from "./safety/guard";
import { returningProjection, returningSelector } from "../select/projections";
import { conflictActions } from "./upsert";
import { compileQuery } from "../compile";
import { preparePlan, PREPARE_QUERY } from "../select/prepared";

export const createMutation = (
  kind: MutationPlan["kind"],
  root: TableBinding,
  input:
    | Record<string, unknown>
    | readonly Record<string, unknown>[]
    | ((row: RuntimeScope[string]) => Record<string, unknown>),
  executor?: QueryExecutor,
  options: MutationOptions = {},
): object => {
  const profile = executorProfiling(executor);
  const bindings = freeze({ [root.alias]: root });
  const scope = createScope(bindings);

  const columnNode = (column: ColumnSnapshot): ValueNode =>
    freeze({
      kind: "column",
      description: freeze({ binding: root, column }),
    });

  /**
   * Runs a callback of the write as a query runs its option callbacks: a
   * query built inside it over the written table gets a source occurrence of
   * its own, so a condition that correlates it with the written row
   * (`notExists(db.comments(…, { where: (reply) => reply.parentId.is(comment.id) }))`)
   * still compares two rows.
   */
  const ownOccurrences = <Result>(
    local: () => SelectPlan["bindings"],
    callback: () => Result,
  ): Result => {
    const previous = shapeFrame.bindings;
    shapeFrame.bindings = previous
      ? () => ({ ...previous(), ...local() })
      : local;

    try {
      return callback();
    } finally {
      shapeFrame.bindings = previous;
    }
  };

  /**
   * Predicates may follow relation paths; the resulting JOINs cannot live in an
   * UPDATE or DELETE, so they move into a primary-key subquery. `filter` is
   * the condition as written, which the every-row guard reads.
   */
  const wherePredicate = (
    callback: (row: RuntimeScope[string]) => Predicate | PredicateList,
  ): { description: PredicateDescription; filter: PredicateDescription } => {
    // An array combines with AND, like the where option of a query.
    const evaluate = (row: RuntimeScope[string]): Predicate => {
      const result = callback(row);

      return Array.isArray(result) ? and(...result) : (result as Predicate);
    };

    if (!options.context) {
      const description = readPredicate(
        ownOccurrences(
          () => bindings,
          () => evaluate(scope[root.alias]!),
        ),
      );

      return { description, filter: description };
    }

    const context = options.context(initialPlan(root));
    const description = readPredicate(
      ownOccurrences(
        () => context.plan.bindings,
        () => evaluate(context.scope()[root.alias]!),
      ),
    );

    if (!context.plan.joins.length) {
      return { description, filter: description };
    }

    const keys = primaryKeyColumns(root.table);

    if (!keys.length) {
      throw new Error(
        `symmetria: relation paths in ${kind}().where() require a primary key on "${root.alias}"`,
      );
    }

    const subquery: SelectPlan = freeze({
      ...context.plan,
      selection: freeze(
        keys.map((column) =>
          freeze({ outputName: column.name, node: columnNode(column) }),
        ),
      ),
      predicates: freeze([...context.plan.predicates, description]),
    });
    const value: ValueNode =
      keys.length === 1
        ? columnNode(keys[0]!)
        : freeze({
            kind: "tuple",
            values: freeze(keys.map(columnNode)),
          });

    writeKeySubqueries.add(subquery);

    return {
      description: freeze({
        kind: "membership",
        value,
        values: subquery,
        negated: false,
      }),
      filter: description,
    };
  };

  /** The where() filters moved into a primary-key subquery, by the predicate that carries them. */
  const movedFilters = new WeakMap<
    PredicateDescription,
    PredicateDescription
  >();

  /**
   * Whether the plan's filter has a condition that depends on the data: a
   * lookup's key or a where() that does not hold for every row. A $scope()
   * bounds the write but is no filter.
   */
  const conditioned = (plan: MutationPlan): boolean =>
    plan.predicates.some(
      (description) =>
        description.kind !== "scope" &&
        truth(movedFilters.get(description) ?? description, root) !== true,
    );

  const { readValues, atomic } = mutationValues(root);
  // A lookup's key and the $scope() restrict UPDATE and DELETE; the $scope()
  // predicates alone are checked against every row an INSERT or UPDATE writes.
  const restriction = options.scope?.() ?? [];
  const checks =
    kind !== "delete" && restriction.length
      ? restriction.filter((description) => description.kind === "scope")
      : [];

  const [initial, failure] = collectDataErrors((): MutationPlan => {
    const resolved =
      typeof input === "function"
        ? ownOccurrences(
            () => bindings,
            () =>
              input(
                columnsOnly(
                  root.table,
                  scope[root.alias]!,
                  `${kind === "insert" ? "insert" : "update"} values`,
                ),
              ),
          )
        : input;
    const rows = Array.isArray(resolved) ? resolved : [resolved];
    const single = kind === "insert" && !Array.isArray(resolved);

    if (kind === "update" && !rows.length) {
      dataError(new Error("symmetria: update() requires at least one value"));
    }

    const values = freeze(
      kind === "delete"
        ? []
        : rows.map((row) => readValues(row, kind === "insert")),
    );

    return freeze({
      kind,
      root,
      bindings,
      values,
      atomicValues: atomic(),
      predicates: freeze(kind === "insert" ? [] : [...restriction]),
      selection: freeze([]),
      ...(checks.length ? { checks: freeze(checks) } : {}),
      ...(single ? { single: true as const } : {}),
    });
  });

  /** The next immutable state; data errors found while building it fail it when it runs. */
  const derive = (next: () => MutationPlan): MutationPlan => {
    const [plan, error] = collectDataErrors(next);

    return error && !plan.failure ? freeze({ ...plan, failure: error }) : plan;
  };

  const executeChunked = createExecution(root, executor, options);
  const checkedPrepared = prepareGuard(root, movedFilters);
  const build = (state: MutationPlan): object => {
    const executeUsing = async (
      compile?: (plan: MutationPlan) => CompiledQuery,
    ) => {
      // `insert([])` is a no-op: nothing to write, nothing returned. Scope
      // checks run inside each statement, which fails as a whole.
      const result =
        state.kind === "insert" && !state.values.length
          ? { rows: [], affectedRows: 0 }
          : await executeChunked(state, compile);

      if (!state.selection.length) {
        return { affectedRows: result.affectedRows };
      }

      return state.single ? (result.rows[0] ?? null) : result.rows;
    };

    const execute = () => executeUsing();

    const builder = freeze({
      returning: (selector?: unknown, ...names: unknown[]) =>
        build(
          derive(() =>
            freeze({
              ...state,
              selection: readSelection(
                ownOccurrences(
                  () => bindings,
                  () =>
                    returningProjection(
                      returningSelector(selector, names) as never,
                      columnsOnly(root.table, scope[root.alias]!, "RETURNING"),
                      root.table,
                    ),
                ),
                bindings,
              ),
            }),
          ),
        ),
      where: (
        callback: (
          row: RuntimeScope[string],
        ) => Predicate | readonly Predicate[],
      ) => {
        if (kind === "insert") {
          throw new Error("symmetria: INSERT has no WHERE clause");
        }

        const next = derive(() => {
          const { description, filter } = wherePredicate(callback);
          const everyRow = truth(filter, root) === true;
          const filtered =
            !everyRow || !!state.unrestricted || conditioned(state);

          if (filter !== description) {
            movedFilters.set(description, filter);
          }

          // A filter that holds for every row is a missing filter: the write
          // would reach the whole table without saying so. Request values
          // often empty it (`[userId && …]`), so it is refused when the write
          // runs, like a missing where(), and reaches the write's catch(). A
          // condition from another where() or the lookup makes it a filter;
          // all(), before or after, confirms every row. A prepared write is
          // checked again with the values of each execution.
          if (!filtered) {
            const refusal = everyRowRefusal(
              kind,
              [filter, ...state.predicates]
                .filter((description) => description.kind !== "scope")
                .map((description) =>
                  emptiedBy(movedFilters.get(description) ?? description, root),
                )
                .find((emptied) => emptied),
            );
            everyRowErrors.add(refusal);
            dataError(refusal);
          }

          const { failure: earlier, ...rest } = state;

          return freeze({
            ...(earlier &&
            !(filtered && everyRowErrors.has(earlier.error as object))
              ? state
              : rest),
            predicates: freeze([...state.predicates, description]),
          });
        });

        return build(next);
      },
      all: () => {
        if (kind === "insert") {
          throw new Error("symmetria: all() applies to UPDATE and DELETE");
        }

        // Every row is what all() asks for: it lifts the refusal of a where()
        // that holds for every row.
        const { failure, ...rest } = state;

        return build(
          freeze({
            ...(failure && everyRowErrors.has(failure.error as object)
              ? rest
              : state),
            unrestricted: true as const,
          }),
        );
      },
      onConflict: (...names: string[]) =>
        conflictActions(
          names,
          state,
          build,
          derive,
          readValues,
          ownOccurrences,
        ),
      toSQL: () => compileQuery(state),
      prepare: () => preparePlan(state, executor, undefined, [], executeUsing),
      [PREPARE_QUERY]: (scope: object, names: readonly string[]) =>
        checkedPrepared(
          state,
          preparePlan(state, executor, scope, names, executeUsing),
        ),
      execute,
      [Symbol.toStringTag]: WRITE_TAG,
      then: (
        onFulfilled?: ((value: unknown) => unknown) | null,
        onRejected?: ((reason: unknown) => unknown) | null,
      ) => execute().then(onFulfilled, onRejected),
      catch: (onRejected?: ((reason: unknown) => unknown) | null) =>
        execute().catch(onRejected),
      finally: (onFinally?: (() => void) | null) =>
        execute().finally(onFinally),
    });

    return profile ? profile.trackBuilder(builder) : builder;
  };

  const error = options.failure ?? failure;

  return build(error ? freeze({ ...initial, failure: error }) : initial);
};

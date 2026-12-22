/** Query handles: the shared prototype of every query and the callable that extends it. */
import { AsyncLocalStorage } from "node:async_hooks";
import { whenCursorEnds } from "../../driver/transactions";
import { freeze } from "../plan/freeze";
import { primaryKeyColumns } from "../../schema/assembly";
import { collectDataErrors } from "../codecs/deferred";
import { createExpression } from "../expressions";
import {
  compilePlan,
  executePlan,
  executeRows,
  quoteIdentifier,
  rowDecoder,
} from "../compile";
import {
  callSite,
  located,
  withoutCallSite,
  type CallSite,
} from "../../call-site";
import { batchCollectors } from "../plan/batching";
import { derivedBinding } from "../plan/derived";
import { queryOccurrence } from "../plan/occurrence";
import { executePage } from "./pagination";
import { PREPARE_QUERY, preparePlan } from "./prepared";
import {
  CONNECTION_CLAIM,
  QUERY_PLAN,
  QUERY_TAG,
  TABLE_SOURCE,
  normalizeResult,
  type CommonTableExpression,
  type Driver,
  type QueryExecutor,
  type QueryReference,
  type SelectPlan,
  type SourceDescription,
  type ConnectionHold,
  type StreamClaim,
} from "../plan/types";
import type { InspectQueryOptions } from "../../observability/inspection";
import type { executorProfiling } from "../../observability/profiling";
import { boundMethodDescriptors } from "../expressions/callable";
import { FOREIGN_QUERY_METHODS, foreignMethods } from "../expressions/idioms";
import { createContext } from "./context";
import type { ShapeCallback } from "./joins";
import type { ScopedSource, TableRegistry } from "./registry";
import { applyShape, refuseUngrouped } from "./shape";
import {
  EMPTY,
  QUERY_STATE,
  limitedPlan,
  initialPlan,
  shapeFrame,
  type QueryHandle,
  createScope,
  readSelection,
} from "./scope";
import {
  countPlan,
  deferredRead,
  existsPlan,
  readCount,
  readExists,
  rowCountError,
} from "./terminal";

/** Numbers the cursors of streams, so two open streams never share a name. */
let streamOrdinal = 0;

const streams = new WeakMap<object, Set<() => Promise<void>>>();

/**
 * Ends the streams open on a driver, for `$close()`. A stream holds a
 * transaction until its loop ends, and a loop that awaits `$close()` would
 * wait for the close while the close waited for the loop. The loop's next
 * step fails instead, and one that stops there (`break`, `return`) just ends.
 */
export const endStreams = async (owner: object): Promise<void> => {
  await Promise.all([...(streams.get(owner) ?? [])].map((end) => end()));
};

const closedStream = () =>
  new Error("symmetria: the database was closed while this stream was open");

const endedStream = () =>
  new Error(
    "symmetria: the transaction of this stream ended while the stream was open and was rolled back; finish or break out of a stream() before its transaction callback returns",
  );

const idleStream = (milliseconds: number) => () =>
  new Error(
    `symmetria: this stream was ended because its reader asked for no row for ${milliseconds} ms while other queries waited for a connection; read on sooner, or raise the stream's idleTimeoutMs`,
  );

/** How long a stream's reader may ask for no row while others wait for a connection. */
const IDLE_TIMEOUT_MS = 60_000;

/** How a dropped stream gives its connection back: see `dropped`. */
type StreamLink = { release?: () => void };

/**
 * An iterator read partly and then dropped without `return()` never reaches
 * its `finally`; once it is garbage, its transaction ends and the connection
 * goes back to the pool. Node.js may not collect it for a long time in a
 * quiet process, so a stream of the pool also ends once its reader has asked
 * for no row for its idle timeout while other work waits for a connection,
 * and `$close()` (or the driver's `close()`) ends it.
 */
const dropped = new FinalizationRegistry<StreamLink>((link) =>
  link.release?.(),
);

/** What async generators inherit: `[Symbol.asyncIterator]`, `[Symbol.asyncDispose]`, their tag. */
const asyncGeneratorPrototype: object = Object.getPrototypeOf(
  async function* () {},
).prototype;
const asyncDispose = (Symbol as { asyncDispose?: symbol }).asyncDispose;

/**
 * The iterator of a stream that holds one of the pool's connections. The
 * connection counts as held by the code that reads the rows: a `for await`
 * loop reads each result's `done` and `value` where its body goes on, so the
 * claim enters there, and a query of the body that would wait for the
 * connection is refused at once. Where the loop starts is no place for it:
 * an async helper's loop starts in its caller's context, and the caller,
 * which waits for no row, would count the connection as its own. That code
 * only counts as having started the stream (see `gate()` in driver/pool.ts).
 * It is an async generator to the code that uses it (`await using`, its
 * tag), as the stream's own generator is.
 */
const claimedIterator = (
  rows: AsyncGenerator<Record<string, unknown>>,
  claim: StreamClaim,
): AsyncGenerator<Record<string, unknown>> => {
  const entering = (
    result: IteratorResult<Record<string, unknown>>,
  ): IteratorResult<Record<string, unknown>> => {
    if (result.done) {
      return result;
    }

    const { value } = result;

    // `value` first, as a generator's own result lists it.
    return {
      get value() {
        claim.enter();

        return value;
      },
      get done(): false {
        claim.enter();

        return false;
      },
    };
  };
  const iterator = Object.create(asyncGeneratorPrototype, {
    // A reader whose context counts the connection already gets the rows as
    // they are.
    next: {
      value: () => (claim.entered() ? rows.next() : rows.next().then(entering)),
    },
    return: { value: (value?: unknown) => rows.return(value as never) },
    throw: { value: (error?: unknown) => rows.throw(error) },
    ...(asyncDispose
      ? {
          [asyncDispose]: {
            value: async () => {
              await rows.return(undefined as never);
            },
          },
        }
      : {}),
  }) as AsyncGenerator<Record<string, unknown>>;

  return iterator;
};

/**
 * Rows through a server-side cursor on a reserved connection. The hold callback
 * publishes the connection's executor and stays open until iteration finishes,
 * so an early `break` or an error ends the transaction and frees the connection.
 */
async function* streamRows(
  hold: ConnectionHold,
  plan: SelectPlan,
  size: number,
  idleTimeoutMs: number,
  claim: StreamClaim | undefined,
  link: StreamLink,
  site: CallSite | undefined,
): AsyncGenerator<Record<string, unknown>> {
  const compiled = compilePlan(plan);
  const decode = rowDecoder(plan);
  const cursor = quoteIdentifier(`__symmetria_stream_${++streamOrdinal}`);
  const ready = Promise.withResolvers<QueryExecutor>();
  const finished = Promise.withResolvers<void>();
  // A stream of the pool holds a transaction of its own; one of a
  // transaction or savepoint runs on that transaction's connection.
  const owner = (hold as { owner?: object }).owner;
  const held = hold(async (execute) => {
    if (!owner) {
      // Like the transaction's other statements, its statements are checked
      // where they are called: a fetch from inside one of its savepoints is
      // refused as a plain query there is, instead of waiting for the
      // savepoint that waits for it.
      ready.resolve(execute);
    } else {
      // The loop runs in its caller's context; its statements run in its
      // own transaction's, as that transaction's statements do (a tracer's
      // span, a profile).
      const inside = AsyncLocalStorage.snapshot();

      ready.resolve((query) => inside(() => execute(query)));
    }

    await finished.promise;
  });
  held.catch(() => {});
  let failure: unknown;
  let failed = false;
  let execute: QueryExecutor | undefined;
  let declared = false;
  // Between two rows the stream waits for its reader and owns no statement,
  // so it can be ended there at once; a fetch in flight ends when it returns.
  let waiting = false;
  // How many times the reader asked for a row, for the idle check.
  let pulls = 0;
  // Why the stream was ended under its reader, which reading on reports.
  let closing: (() => Error) | undefined;
  let ended: Promise<void> | undefined;
  let idleCheck: ReturnType<typeof setInterval> | undefined;
  // The transaction or savepoint ended under the open stream and rolled back
  // with its cursor: rows fetched before must not be handed out.
  let rolledBack = false;
  const stopListening = whenCursorEnds(cursor, () => {
    rolledBack = true;
  });
  // Ended under its reader ($close(), the idle check): reading on fails.
  const stopIfEnded = () => {
    if (closing) {
      throw closing();
    }
  };
  const stopIdleCheck = () => {
    clearInterval(idleCheck);
    idleCheck = undefined;
  };
  const end = async (reason: () => Error = closedStream) => {
    closing ??= reason;
    stopIdleCheck();

    if (waiting && execute) {
      const run = execute;

      await (ended ??= (async () => {
        if (declared) {
          await run({ sql: `CLOSE ${cursor}`, parameters: [] }).catch(() => {});
        }

        finished.resolve();
        await held.catch(() => {});
        // Its reader may never come back to the finally below.
        claim?.release();

        if (owner) {
          streams.get(owner)?.delete(end);
        }
      })());
    }
  };

  if (owner) {
    let open = streams.get(owner);

    if (!open) {
      streams.set(owner, (open = new Set()));
    }

    open.add(end);
  }

  try {
    execute = await Promise.race([
      ready.promise,
      held.then(() => {
        throw new Error("symmetria: the stream connection closed early");
      }),
    ]);

    link.release = () => {
      stopIdleCheck();
      claim?.release();

      if (owner) {
        streams.get(owner)?.delete(end);
      }

      finished.resolve();
    };

    if (claim) {
      claim.hold(
        end,
        () => pulls,
        () => !waiting,
      );

      // A reader that asks for no row (a slow body, or an iterator dropped
      // halfway that Node.js may not collect for a long time) holds the
      // connection; while other work waits for one, the stream ends after
      // `idleTimeoutMs`. A few checks per period count the whole intervals
      // the stream spent waiting for its reader (`idle`), from a check that
      // found it waiting; one that found it fetching does not count the
      // interval after it.
      if (idleTimeoutMs !== Number.POSITIVE_INFINITY) {
        const every = Math.min(Math.max(1, idleTimeoutMs / 4), 2 ** 31 - 1);
        const periods = Math.ceil(idleTimeoutMs / every);
        let seen = -1;
        let idle = -1;

        idleCheck = setInterval(() => {
          if (!waiting || pulls !== seen) {
            seen = pulls;
            idle = waiting ? 0 : -1;

            return;
          }

          idle += 1;

          if (idle >= periods && claim.contended()) {
            void end(idleStream(idleTimeoutMs));
          }
        }, every);
        // Node.js and Bun timers; a stream alone keeps no process alive.
        (idleCheck as { unref?: () => void }).unref?.();
      }
    }

    stopIfEnded();

    // A stream reads to the end, so its cursor is planned like the plain
    // query. PostgreSQL otherwise plans a cursor to start fast, and may pick
    // an approximate index (pgvector's) that returns only some of the rows.
    // The setting is read when the cursor is declared; inside the caller's
    // transaction it goes back to its value afterwards, so the rest of that
    // transaction plans its cursors as before.
    const previous = owner
      ? undefined
      : normalizeResult(
          await execute({
            sql: "SELECT current.setting, set_config('cursor_tuple_fraction', '1', true) FROM (SELECT current_setting('cursor_tuple_fraction') AS setting OFFSET 0) AS current",
            parameters: [],
          }),
        ).rows[0]?.setting;

    if (owner) {
      await execute({
        sql: "SET LOCAL cursor_tuple_fraction = 1",
        parameters: [],
      });
    }

    await execute({
      sql: `DECLARE ${cursor} NO SCROLL CURSOR FOR ${compiled.sql}`,
      parameters: compiled.parameters,
    });
    declared = true;

    if (typeof previous === "string") {
      await execute({
        sql: "SELECT set_config('cursor_tuple_fraction', $1, true)",
        parameters: [previous],
      });
    }

    while (true) {
      const { rows } = normalizeResult(
        await execute({
          sql: `FETCH FORWARD ${size} FROM ${cursor}`,
          parameters: [],
        }),
      );

      stopIfEnded();

      if (rolledBack) {
        throw endedStream();
      }

      for (const row of rows) {
        waiting = true;
        yield decode(row);
        waiting = false;
        pulls += 1;

        stopIfEnded();

        if (rolledBack) {
          throw endedStream();
        }
      }

      if (rows.length < size) {
        break;
      }
    }
  } catch (error) {
    // The statements of a stream run from its reader's loop: a failure's
    // stack leads to where stream() was called, or (V8) through the loop
    // that reads it.
    failure = located(error, site, streamRows);
    failed = true;
    throw failure;
  } finally {
    stopIdleCheck();
    claim?.release();
    dropped.unregister(link);
    stopListening();

    if (owner) {
      streams.get(owner)?.delete(end);
    }

    // Ended under its reader ($close(), the idle check): its transaction is
    // over already; only the error, if the reader went on, is left to report.
    if (ended) {
      await ended;

      if (failed) {
        throw failure;
      }

      return;
    }

    // Runs on completion, on an early `break` and on errors, also on a row
    // that failed to decode: inside $transaction an open cursor would roll
    // the whole transaction back. After a failed statement CLOSE fails too;
    // the first error is the one reported. A rollback closed it already, and
    // a reader that stops there (`break`, `return`) just ends.
    if (declared && execute && !rolledBack) {
      try {
        await execute({ sql: `CLOSE ${cursor}`, parameters: [] });
      } catch (error) {
        if (!failed) {
          failure = error;
          failed = true;
        }
      }
    }

    if (failed) {
      // Acquisition can fail before the hold callback starts waiting on finished.
      if (execute) {
        finished.reject(failure);
      } else {
        finished.resolve();
      }

      await held.catch(() => {});
      throw failure;
    }

    finished.resolve();
    // A failed CLOSE or COMMIT must not look like successful iteration.
    await held;
  }
}

/**
 * What the queries of one bound database share: its tables with their
 * `$scope()` filters, and where its statements run. A database is bound for
 * every transaction attempt, `$scope()` and `$batch()`, so nothing is built
 * for one: the methods of every query live on one prototype, and each query
 * carries the binding of the database it was made from.
 */
export type QueryBinding = {
  readonly registry: TableRegistry;
  readonly executor: QueryExecutor | undefined;
  readonly profile: ReturnType<typeof executorProfiling>;
  readonly hold: ConnectionHold | undefined;
};

/** What a query handle keeps beside its plan. */
type QueryState = QueryHandle[typeof QUERY_STATE] & {
  readonly bound: QueryBinding;
  /**
   * Where the application made the query, for the stack of a failure when
   * the query itself is awaited (see call-site.ts).
   */
  readonly site: CallSite | undefined;
  /** What the table that made the handle keeps on it for its own methods. */
  readonly owner: unknown;
};

/** The state of a query handle, with the database it belongs to. */
export const queryState = (handle: QueryHandle): QueryState =>
  handle[QUERY_STATE] as QueryState;

/**
 * A failure of a read with a stack that leads to `site`, where the read was
 * asked for. Without a recorded site it stays as it is: V8 follows the
 * functions that await the read by itself.
 */
export const readFailure = (
  error: unknown,
  site: CallSite | undefined,
): unknown => (site ? located(error, site) : error);

const startPlan = (
  registry: TableRegistry,
  state: SelectPlan,
  allowScopedAlias: boolean,
  freshSource: boolean,
): SelectPlan => {
  if (!freshSource) {
    return state;
  }

  // Inside a shape callback the same table needs its own occurrence; at the top
  // level the table's root binding (and its cached column handles) is reused.
  if (shapeFrame.bindings) {
    const root = freeze({ ...state.root });

    return allowScopedAlias ? registry.scopedPlan(root) : initialPlan(root);
  }

  return allowScopedAlias
    ? registry.scopedPlan(state.root)
    : initialPlan(state.root);
};

/** The row of one() and maybeOne(): two are asked for, and a second one is refused. */
const single = async (
  executor: QueryExecutor | undefined,
  state: SelectPlan,
  required: boolean,
  site: CallSite | undefined,
): Promise<Record<string, unknown> | null> => {
  try {
    if (typeof state.limit === "object") {
      throw new Error("symmetria: bind a parameterized LIMIT with prepare()");
    }

    const rows = (await executePlan(limitedPlan(state, 2), executor, site))
      .rows;

    if (rows.length > 1 || (required && !rows.length)) {
      throw rowCountError(state, rows.length, required);
    }

    return rows[0] ?? null;
  } catch (error) {
    throw readFailure(error, site);
  }
};

/** The row of first(): the query with LIMIT 1. */
const firstRow = async (
  executor: QueryExecutor | undefined,
  state: QueryState,
  site: CallSite | undefined,
): Promise<Record<string, unknown> | null> => {
  try {
    const plan = runnable(state);

    if (typeof plan.limit === "object") {
      throw new Error("symmetria: bind a parameterized LIMIT with prepare()");
    }

    return (
      (await executePlan(limitedPlan(plan, 1), executor, site)).rows[0] ?? null
    );
  } catch (error) {
    throw readFailure(error, site);
  }
};

/**
 * The row of `one()`, `maybeOne()` or `first()` of a handle, read now: what
 * a table's key lookups run when their own statement cannot serve.
 */
export const readRow = (
  handle: QueryHandle,
  read: "one" | "maybeOne" | "first",
  site: CallSite | undefined,
): Promise<Record<string, unknown> | null> => {
  const state = queryState(handle);
  const { executor } = state.bound;

  return read === "first"
    ? firstRow(executor, state, site)
    : single(executor, runnable(state), read === "one", site);
};

/**
 * A CTE named like a table would hide that table everywhere in the
 * statement, so `FROM "products"` would silently read the CTE instead.
 */
const commonTableName = (registry: TableRegistry, name: string): string => {
  quoteIdentifier(name);
  const hidden = registry.snapshot.tables.find(
    (table) => table.sqlName === name,
  );

  if (hidden) {
    throw new Error(
      `symmetria: CTE "${name}" has the SQL name of table "${hidden.name}" and would hide it; choose another CTE name`,
    );
  }

  return name;
};

/**
 * A plan on its way to being compiled or run, where no later call can give
 * it a `groupBy` any more: one that selects a plain column beside an
 * aggregate without grouping fails as a query's data errors do. `toSQL()` and
 * `prepare()` throw what the check found, and a read rejects with it.
 */
const groupingChecked = (plan: SelectPlan): SelectPlan => {
  if (plan.failure || !plan.selection.length) {
    return plan;
  }

  try {
    refuseUngrouped(plan);
  } catch (error) {
    return freeze({ ...plan, failure: freeze({ error }) });
  }

  return plan;
};

/**
 * The plan of a table, an alias or a CTE that was awaited or compiled as it
 * is (`await db.posts`, `db.posts.toSQL()`, `db.posts()` without arguments):
 * it fails, as a query's data errors do, with the reads to write instead. A
 * whole table is never read by accident.
 */
const bareSource = (plan: SelectPlan): SelectPlan => {
  if (plan.failure) {
    return plan;
  }

  const { root } = plan;
  const columns = root.table.columns
    .filter((column) => !column.hidden)
    .map((column) => column.name);
  const key = primaryKeyColumns(root.table)[0]?.name ?? columns[0] ?? "id";
  const fields = columns.slice(0, 2).join(", ") || key;
  const table = !root.derived && !root.cte && !root.cteReference;
  const source = table
    ? `db.${root.table.name}${root.explicitAlias ? `.as(${JSON.stringify(root.alias)})` : ""}`
    : "source";

  return freeze({
    ...plan,
    failure: freeze({
      error: new Error(
        `symmetria: ${table ? `${source} is a table` : `"${root.alias}" is a source to read from`}, not a query: awaiting it, compiling it or calling it without arguments reads no rows. Write await ${source}({ orderBy: { ${key}: "asc" }, limit: 50 }) or await ${source}({ where: { ${key}: value } }) for whole rows, or await ${source}(({ ${fields} }) => ({ ${fields} })) for chosen fields${table ? `; ${source}.count() counts them` : ""}`,
      ),
    }),
  });
};

/**
 * The plan a terminal runs. A query that was given options but no fields
 * (`users({ where })`) reads the root's own columns, computed fields
 * included. A bare table or alias is not such a query: awaiting `db.users`
 * by accident must not read a whole table.
 */
const runnable = (state: QueryHandle[typeof QUERY_STATE]): SelectPlan => {
  const { plan } = state;

  if (plan.selection.length || state.freshSource || plan.grouping.length) {
    return (state.checked ??=
      state.freshSource && !plan.selection.length
        ? bareSource(plan)
        : groupingChecked(plan));
  }

  return (state.whole ??= freeze({
    ...plan,
    selection: readSelection(
      createScope({ [plan.root.alias]: plan.root })[plan.root.alias]!,
      plan.bindings,
    ),
  }));
};

// Top-level queries share their table's root binding, so a query placed inside
// another one gets its own occurrence; one per query object keeps repeated
// embeds of the same query consistent.
const embedded = (state: QueryHandle[typeof QUERY_STATE]): SelectPlan => {
  // Inside another query it is read as it stands: its grouping is checked
  // here, where the query around it is built.
  if (!state.grouped) {
    refuseUngrouped(state.plan);
    state.grouped = true;
  }

  return state.sharedRoot
    ? (state.embedded ??= queryOccurrence(state.plan))
    : state.plan;
};

type Shaped = (shape: ShapeCallback) => QueryHandle;

/** A handle's own shape call, as a step of the read that asked for it. */
const shapedPlan = (handle: QueryHandle, shape: ShapeCallback): SelectPlan =>
  // Read as built: the shape of aggregate() is all the grouping there will
  // be, so a plain column beside an aggregate is PostgreSQL's to refuse
  // there (see `refuseUngrouped`).
  withoutCallSite(() => (handle as unknown as Shaped)(shape))[QUERY_STATE].plan;

/**
 * The plan of `aggregate()`: its shape over the rows the source selects.
 * A grouped source keeps its groups (and its LIMIT, OFFSET and ordering of
 * them), so a shape over several groups yields several rows. Otherwise
 * LIMIT, OFFSET, DISTINCT and row locks pick the rows, which therefore stay
 * in a derived table with the source's columns under their own names and
 * the table's relations, so relation paths and relation aggregates still
 * work; an ordering only matters there with a LIMIT or OFFSET, and with
 * a row lock, whose rows it locks in its order (as the query does).
 */
const aggregatePlan = (
  handle: QueryHandle,
  shape: ShapeCallback,
): SelectPlan => {
  const { plan, bound } = queryState(handle);

  if (plan.grouping.length || plan.having.length) {
    return shapedPlan(handle, shape);
  }

  if (typeof plan.limit === "object" || typeof plan.offset === "object") {
    throw new Error("symmetria: bind a parameterized LIMIT with prepare()");
  }

  if (plan.distinct && plan.selection.length) {
    throw new Error(
      `symmetria: aggregate() reads rows of "${plan.root.table.name}", and a DISTINCT query returns distinct values of its fields instead; count them with count(), or aggregate the fields through a derived table: query.as("name").aggregate(…)`,
    );
  }

  const limited = plan.limit !== undefined || plan.offset !== undefined;

  if (!limited && !plan.distinct && !plan.locking) {
    const shaped = shapedPlan(handle, shape);

    return shaped.ordering.length
      ? freeze({ ...shaped, ordering: EMPTY })
      : shaped;
  }

  const { root } = plan;
  const { cte: _cte, cteReference: _reference, ...binding } = root;
  const rows = freeze({
    ...plan,
    selection: freeze(
      root.table.columns.map((column) =>
        freeze({
          outputName: column.sqlName,
          node: freeze({
            kind: "column" as const,
            description: freeze({ binding: root, column }),
          }),
        }),
      ),
    ),
    ordering: limited || plan.locking ? plan.ordering : EMPTY,
  });
  const source = createQuery(
    bound,
    initialPlan(freeze({ ...binding, derived: rows })),
    false,
    true,
  ) as unknown as QueryHandle;

  return shapedPlan(source, shape);
};

/**
 * Every query is a callable whose methods live on this one prototype. A
 * method reads the database it runs on from the query (`queryState`), so
 * binding a database for a transaction builds no methods.
 */
/**
 * What a table or a query is called in an error: `db.posts` for the table,
 * `db.posts(…)` for a query made from it.
 */
const writtenAs = (handle: unknown): string => {
  const state =
    typeof handle === "function" && QUERY_STATE in handle
      ? (handle as QueryHandle)[QUERY_STATE]
      : undefined;

  return state
    ? `db.${state.plan.root.table.name}${state.freshSource && !state.plan.root.explicitAlias ? "" : "(…)"}`
    : "db.<table>";
};

/**
 * `findMany()`, `create()`, `.where()` and the other methods Prisma, Drizzle
 * and Kysely taught: every query inherits them through its prototype, and
 * each throws what to write instead (see `foreignMethods`).
 */
const foreignQueryMethods = foreignMethods(
  Function.prototype,
  writtenAs,
  FOREIGN_QUERY_METHODS,
);

export const queryPrototype: object = Object.freeze(
  Object.create(
    foreignQueryMethods,
    boundMethodDescriptors({
      get [QUERY_PLAN](): SelectPlan {
        return embedded((this as unknown as QueryHandle)[QUERY_STATE]);
      },
      get [TABLE_SOURCE](): SourceDescription {
        const state = queryState(this as unknown as QueryHandle);

        // A JOIN reads the table itself: the fields, filters and limits of
        // a built query would be dropped without a word.
        if (!state.freshSource) {
          throw new Error(
            'symmetria: a join source is a table (db.users), a table alias (db.users.as("author")) or a derived table (a query with selected fields named with .as("name")); this query\'s own fields and options (where, orderBy, limit, …) would be lost in a JOIN of its table',
          );
        }

        const { registry } = state.bound;

        // Its database's $scope() filters follow the table into the JOIN.
        return (state.source ??= freeze({
          binding: state.plan.root,
          schema: registry.snapshot,
          registry,
        } satisfies ScopedSource));
      },
      cte(
        this: QueryHandle,
        name: string,
        options: { materialized?: boolean } = {},
      ) {
        const { plan: state, bound } = queryState(this);

        if (!state.selection.length) {
          throw new Error("symmetria: a CTE requires selected fields");
        }

        if (
          options.materialized !== undefined &&
          typeof options.materialized !== "boolean"
        ) {
          throw new Error("symmetria: materialized must be a boolean");
        }

        const derived = derivedBinding(
          embedded(this[QUERY_STATE]),
          commonTableName(bound.registry, name),
        );
        const { derived: _query, ...binding } = derived;
        const identity = freeze({});
        const definition: CommonTableExpression = freeze({
          name,
          identity,
          query: embedded(this[QUERY_STATE]),
          ...(options.materialized === undefined
            ? {}
            : { materialized: options.materialized }),
        });

        return createQuery(
          bound,
          initialPlan(
            freeze({
              ...binding,
              cte: definition,
              cteReference: { name, identity },
            }),
          ),
          false,
          true,
        );
      },
      recursive(
        this: QueryHandle,
        name: string,
        step: (self: object) => QueryReference,
        options: { unionAll?: boolean } = {},
      ) {
        const { plan: state, bound } = queryState(this);

        if (!state.selection.length) {
          throw new Error(
            "symmetria: a recursive CTE requires a selected anchor",
          );
        }

        if (
          options.unionAll !== undefined &&
          typeof options.unionAll !== "boolean"
        ) {
          throw new Error("symmetria: unionAll must be a boolean");
        }

        const derived = derivedBinding(
          embedded(this[QUERY_STATE]),
          commonTableName(bound.registry, name),
        );
        const { derived: _query, ...binding } = derived;
        const identity = freeze({});
        const reference = freeze({
          ...binding,
          cteReference: { name, identity },
        });
        const selected = step(
          createQuery(bound, initialPlan(reference), false, true),
        );
        const recursive = selected?.[QUERY_PLAN];

        if (
          !recursive ||
          recursive.selection.length !== state.selection.length ||
          recursive.selection.some(
            (expression, position) =>
              expression.outputName !== state.selection[position]!.outputName,
          )
        ) {
          throw new Error(
            "symmetria: recursive term must select the same fields in the same order as its anchor",
          );
        }

        const definition: CommonTableExpression = freeze({
          name,
          identity,
          query: embedded(this[QUERY_STATE]),
          recursive,
          unionAll: options.unionAll ?? true,
        });

        return createQuery(
          bound,
          initialPlan(freeze({ ...reference, cte: definition })),
          false,
          true,
        );
      },
      as(this: QueryHandle, name: string) {
        const { plan: state, allowScopedAlias, bound } = queryState(this);
        quoteIdentifier(name);

        if (state.selection.length) {
          return createQuery(
            bound,
            initialPlan(derivedBinding(embedded(this[QUERY_STATE]), name)),
            false,
            true,
          );
        }

        if (
          state.joins.length ||
          (state.predicates.length && !allowScopedAlias) ||
          state.grouping.length ||
          state.ordering.length ||
          state.having.length ||
          state.limit !== undefined ||
          state.offset !== undefined ||
          state.distinct ||
          state.locking
        ) {
          throw new Error(
            "symmetria: alias the table before building the query, or select fields before creating a derived table",
          );
        }

        const binding = freeze({
          ...state.root,
          alias: name,
          explicitAlias: true,
        });

        // Bare table aliases re-evaluate implicit scopes against the new binding.
        return createQuery(
          bound,
          allowScopedAlias
            ? bound.registry.scopedPlan(binding)
            : initialPlan(binding),
          allowScopedAlias,
          true,
        );
      },
      scalar(this: QueryHandle) {
        const state = this[QUERY_STATE].plan;

        if (state.selection.length !== 1) {
          throw new Error("symmetria: scalar() requires one selected column");
        }

        const query = embedded(this[QUERY_STATE]);

        return createExpression({
          ...query.selection[0]!,
          node: freeze({ kind: "subquery", query }),
          outputName: "scalar",
        });
      },
      toSQL(this: QueryHandle) {
        return compilePlan(runnable(this[QUERY_STATE]));
      },
      prepare(this: QueryHandle) {
        const state = queryState(this);

        return preparePlan(runnable(state), state.bound.executor);
      },
      [PREPARE_QUERY](
        this: QueryHandle,
        scope: object,
        names: readonly string[],
      ) {
        const state = queryState(this);

        return preparePlan(runnable(state), state.bound.executor, scope, names);
      },
      execute(this: QueryHandle) {
        const state = queryState(this);
        const { executor } = state.bound;
        const rows = async () =>
          (await executePlan(runnable(state), executor)).rows;

        // Inside a $batch() it is one of the batch's reads; see deferredRead.
        return executor && batchCollectors.has(executor)
          ? deferredRead(rows, executor)
          : rows();
      },
      [Symbol.toStringTag]: QUERY_TAG,
      // The promise of the rows takes the callbacks as they are: an `await`
      // passes the engine's own, and V8 then follows the query back to the
      // code that awaits it (see executeRows). JavaScriptCore cannot, so a
      // failure there leads to where the query was made.
      then(
        this: QueryHandle,
        onFulfilled?: ((rows: Record<string, unknown>[]) => unknown) | null,
        onRejected?: ((reason: unknown) => unknown) | null,
      ) {
        const state = queryState(this);

        return executeRows(
          runnable(state),
          state.bound.executor,
          state.site,
        ).then(onFulfilled, onRejected);
      },
      catch(
        this: QueryHandle,
        onRejected?: ((reason: unknown) => unknown) | null,
      ) {
        const state = queryState(this);

        return executeRows(
          runnable(state),
          state.bound.executor,
          state.site,
        ).then(undefined, onRejected);
      },
      finally(this: QueryHandle, onFinally?: (() => void) | null) {
        const state = queryState(this);

        return executeRows(
          runnable(state),
          state.bound.executor,
          state.site,
        ).finally(onFinally);
      },
      async inspect(this: QueryHandle, options?: InspectQueryOptions) {
        const state = queryState(this);

        return (await import("../../observability/inspection")).inspectQuery(
          runnable(state),
          state.bound.executor,
          options,
        );
      },
      // Reads start when they are awaited, as the query itself does; see
      // deferredRead. execute() and inspect() start when called. Each
      // records where it was called, for the stack of a failure.
      one(this: QueryHandle) {
        const state = queryState(this);
        const { executor } = state.bound;
        const plan = runnable(state);
        const site = callSite();

        return deferredRead(() => single(executor, plan, true, site), executor);
      },
      maybeOne(this: QueryHandle) {
        const state = queryState(this);
        const { executor } = state.bound;
        const plan = runnable(state);
        const site = callSite();

        return deferredRead(
          () => single(executor, plan, false, site),
          executor,
        );
      },
      page(
        this: QueryHandle,
        options: {
          size: number;
          after?: string | null | undefined;
          before?: string | null | undefined;
        },
      ) {
        const state = queryState(this);
        const { executor } = state.bound;
        const plan = runnable(state);
        const { size, after, before } = options;
        const site = callSite();

        return deferredRead(
          site
            ? async () => {
                try {
                  return await executePage(
                    plan,
                    { size, after, before },
                    executor,
                  );
                } catch (error) {
                  throw located(error, site);
                }
              }
            : () => executePage(plan, { size, after, before }, executor),
          executor,
        );
      },
      pages(
        this: QueryHandle,
        options: { size: number; after?: string | null | undefined },
      ) {
        const state = queryState(this);
        const { executor } = state.bound;
        const plan = runnable(state);
        const { size, after: start } = options;
        const site = callSite();

        return {
          // A generator queues overlapping next() calls: the following
          // page needs the cursor returned by the preceding one.
          async *[Symbol.asyncIterator]() {
            let after = start;
            do {
              let page: Awaited<ReturnType<typeof executePage>>;

              try {
                page = await executePage(plan, { size, after }, executor);
              } catch (error) {
                throw readFailure(error, site);
              }

              after = page.nextCursor;
              yield page;
            } while (after !== null);
          },
        };
      },
      stream(
        this: QueryHandle,
        options: { size?: number; idleTimeoutMs?: number } = {},
      ) {
        const state = queryState(this);
        const { hold } = state.bound;
        const plan = runnable(state);
        const size = options.size ?? 1000;
        const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;

        if (!Number.isSafeInteger(size) || size < 1) {
          throw new Error("symmetria: stream size must be a positive integer");
        }

        if (typeof idleTimeoutMs !== "number" || !(idleTimeoutMs > 0)) {
          throw new Error(
            "symmetria: stream idleTimeoutMs must be a positive number of milliseconds (Infinity: never end the stream for its reader)",
          );
        }

        if (!hold) {
          throw new Error(
            "symmetria: stream() requires a driver with transaction support",
          );
        }

        const site = callSite();

        return {
          [Symbol.asyncIterator]: () => {
            // A stream of the pool counts its connection as held by the
            // code that reads its rows; see claimedIterator.
            const claim = (hold as { owner?: Driver }).owner?.[
              CONNECTION_CLAIM
            ]?.();
            const link: StreamLink = {};
            const rows = streamRows(
              hold,
              plan,
              size,
              idleTimeoutMs,
              claim,
              link,
              site,
            );
            const iterator = claim ? claimedIterator(rows, claim) : rows;

            dropped.register(iterator, link, link);

            return iterator;
          },
        };
      },
      /** The shape's single row: aggregates over the source, as one object. */
      aggregate(this: QueryHandle, shape: ShapeCallback) {
        const { executor } = queryState(this).bound;
        const site = callSite();
        let plan: SelectPlan;

        // Built now, as a query is; a callback that throws rejects.
        try {
          plan = aggregatePlan(this, shape);
        } catch (error) {
          return deferredRead(() => Promise.reject(error), executor);
        }

        return deferredRead(() => single(executor, plan, true, site), executor);
      },
      first(this: QueryHandle) {
        const state = queryState(this);
        const { executor } = state.bound;
        const site = callSite();

        return deferredRead(() => firstRow(executor, state, site), executor);
      },
      count(this: QueryHandle) {
        const state = queryState(this);
        const { executor } = state.bound;
        const { plan } = state;
        const site = callSite();

        return deferredRead(async () => {
          try {
            return readCount(
              (await executePlan(countPlan(plan), executor, site)).rows,
            );
          } catch (error) {
            throw readFailure(error, site);
          }
        }, executor);
      },
      exists(this: QueryHandle) {
        const state = queryState(this);
        const { executor } = state.bound;
        const { plan } = state;
        const site = callSite();

        return deferredRead(async () => {
          try {
            return readExists(
              (await executePlan(existsPlan(plan, false), executor, site)).rows,
            );
          } catch (error) {
            throw readFailure(error, site);
          }
        }, executor);
      },
    }),
  ),
);

/**
 * A query handle of the database `bound` belongs to. `site` is where the
 * application made it; `owner` is kept on it for the table that made it;
 * `members` become its own enumerable members (a table's `get`, `insert`, …).
 */
export const createQuery = (
  bound: QueryBinding,
  state: SelectPlan,
  allowScopedAlias = false,
  freshSource = false,
  prototype: object = queryPrototype,
  sharedRoot = false,
  site?: CallSite,
  owner?: unknown,
  members?: Readonly<Record<string, unknown>>,
): object => {
  const query = ((
    ...shape: [
      callback?: ShapeCallback | Record<string, unknown>,
      options?: Record<string, unknown>,
    ]
  ) => {
    // node:assert's rejects() and doesNotReject() call a function with no
    // arguments and await what it returns: called so, the query runs.
    if (shape.length === 0) {
      return Promise.resolve(query);
    }

    // Any other call is a shape; applyShape() refuses what is not one.
    const [callback, options] = shape as [
      ShapeCallback | Record<string, unknown>,
      Record<string, unknown>?,
    ];
    const nested = shapeFrame.bindings !== undefined;
    const shared = freshSource && !nested;
    const { registry } = bound;
    // Data errors in the callbacks fail the query when it runs.
    const [plan, failure] = collectDataErrors(() => {
      const current = freshSource
        ? startPlan(registry, state, allowScopedAlias, freshSource)
        : queryOccurrence(state);

      return applyShape(
        createContext(registry, current),
        current.root,
        callback,
        options,
      );
    });

    return createQuery(
      bound,
      failure && !plan.failure ? freeze({ ...plan, failure }) : plan,
      false,
      false,
      queryPrototype,
      shared,
      // A query made inside a shape callback is part of the query around it.
      nested ? undefined : callSite(),
    );
  }) as unknown as QueryHandle;
  Object.setPrototypeOf(query, prototype);
  Object.defineProperty(query, QUERY_STATE, {
    value: {
      plan: state,
      allowScopedAlias,
      freshSource,
      sharedRoot,
      bound,
      site,
      owner,
    } satisfies QueryState,
  });

  if (members) {
    const target = query as unknown as Record<string, unknown>;

    for (const key of Object.keys(members)) {
      // Assigned, which is the cheap way; a name the prototype already has
      // could not be assigned over its getter.
      if (key in query) {
        Object.defineProperty(query, key, {
          value: members[key],
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        target[key] = members[key];
      }
    }
  }

  Object.freeze(query);

  return bound.profile ? bound.profile.trackBuilder(query) : query;
};

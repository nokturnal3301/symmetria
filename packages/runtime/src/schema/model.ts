/**
 * Table identity comes from object keys. References carry
 * only that key, so contextual typing does not depend on another table's body.
 * Runtime lowering reuses the snapshot assembler; queries use the typed graph.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { extendBuilder } from "../query/expressions/callable";
import {
  FOREIGN_DATABASE_METHODS,
  foreignMethods,
} from "../query/expressions/idioms";
import {
  COLUMN_CODEC,
  isColumn,
  type ColumnMetadata as ColumnTypeMetadata,
  type Column,
} from "./column";
import { assembleSchema, type SchemaSnapshot } from "./assembly";
import { conditionRelations, type TableRelationCallback } from "./conditions";
import {
  table,
  junction,
  isTable,
  tableState,
  type ColumnInput,
  type Table,
  type TableHandle,
  type TableIndexCallback,
  type TableCheckCallback,
  type TableState,
  type OnDeleteAction,
  tableBody,
} from "./table";
import type { SlotState, ThroughInput } from "./slots";
import {
  createQueryTables,
  createSchemaTables,
  type QueryExecutor,
  type Driver,
  type Predicate,
  type RuntimeScope,
  type TableScopes,
} from "../query/select";
import { endStreams } from "../query/select/query";
import {
  NO_SCOPES,
  narrowedScope,
  scopeWrittenAs,
} from "../query/select/registry";
import type { SchemaCodecs } from "../query/codecs";
import { collectDataErrors } from "../query/codecs/deferred";
import type { SchemaTables } from "../query/select/registry";
import type { TableMembers } from "../query/select/tables";
import {
  createIndexQuery,
  type IndexDefinition,
  type CreateIndexesOptions,
} from "./indexes";
import {
  CLOSE_REFUSAL,
  type ConnectionHold,
  type TransactionDriver,
  type TransactionOptions,
} from "../query/plan/types";
import { SCHEMA_BIND } from "./binding";
import { computedFields, type ComputedCallback } from "./computed";
import { declareRowsHidden, declareRowsVisible } from "./row-security";
import {
  createMissing,
  createReindex,
  createSearch,
  deferredWrite,
  embeddedSearches,
  embeddingInputs,
  type InOrder,
} from "../query/search";
import { embeddingColumns } from "./search-columns";
import { createScope } from "../query/select/scope";
import {
  declaredSearches,
  searchColumns,
  tableSearches,
  type Search,
  type SearchCallback,
} from "./search";
import { createNestedInsert } from "../query/write/nested-inserts";
import { captureSource } from "../query/write/nested-input";
import { readsOnly, runBatch } from "../query/batch";
import { executorProfiling } from "../observability/profiling";
import { isRetryableTransactionError } from "../driver/errors";

import {
  LINK,
  type LinkOptions,
  type LinkMetadata,
  createLink,
  isLink,
} from "./links";
import type {
  TableReferences,
  KeyInference,
  TableDefinition,
  NormalizeDefinitions,
  RelationGraph,
  MetadataOf,
  ValidateDirectReferences,
  ValidateSchema,
  ValidateSlots,
} from "./graph";
import type { QueryRows, SchemaOptions, Database } from "./database";
import {
  type TableHandles,
  type InverseRelation,
  linkDefinitions,
  addJunctions,
  claimSlots,
  inferPrimaryKeys,
  inverseOverrides,
  declareConditions,
  declaredExtensions,
  columnCodecs,
  encodeDefaults,
  applyDeclarations,
  indexJunctionSecondKeys,
} from "./lowering";

/** Where a bound database keeps the function that builds its table handles. */
const TABLE_HANDLE = Symbol("symmetria.schema.tableHandle");
/** The longest wait between two `$transaction` retries, unless retryDelayMs is longer. */
const MAX_RETRY_DELAY_MS = 1000;
/**
 * Starts a transaction, and starts it again after a retryable failure. Each
 * attempt gets a fresh connection, BEGIN and bound database; the callback must
 * therefore be safe to run again.
 */
const retryTransaction = async <Result>(
  begin: (settings: TransactionOptions | undefined) => Promise<Result>,
  options: TransactionOptions | undefined,
): Promise<Result> => {
  const { retries = 0, retryDelayMs = 10, ...settings } = options ?? {};

  if (!Number.isSafeInteger(retries) || retries < 0 || retries > 20) {
    throw new Error("symmetria: retries must be an integer between 0 and 20");
  }

  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new Error("symmetria: retryDelayMs must be a non-negative number");
  }

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await begin(options === undefined ? undefined : settings);
    } catch (error) {
      if (attempt >= retries || !isRetryableTransactionError(error)) {
        throw error;
      }

      // The wait doubles per attempt up to a second (or retryDelayMs when
      // larger), so twenty retries under contention never wait for hours.
      const delay =
        Math.random() *
        Math.min(
          retryDelayMs * 2 ** attempt,
          Math.max(retryDelayMs, MAX_RETRY_DELAY_MS),
        );

      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
};

type ScopeInput = Readonly<
  Record<string, ((columns: never) => Predicate) | undefined>
>;

/** What `$scope()` was given, when it is no object of callbacks it can read. */
const unreadableScopes = (next: unknown): string | undefined =>
  next === null || (typeof next !== "object" && typeof next !== "function")
    ? String(next)
    : typeof next === "function"
      ? "a function"
      : Array.isArray(next)
        ? "an array"
        : next instanceof Map ||
            next instanceof Set ||
            next instanceof WeakMap ||
            next instanceof WeakSet
          ? `a ${next.constructor.name}`
          : typeof (next as { then?: unknown }).then === "function"
            ? "a promise"
            : undefined;

/**
 * A table's callback, looked up as a property, so a class's method, an
 * inherited or a non-enumerable property counts; a member every object has
 * (`toString` for a table of that name) is none.
 */
const scopeCallback = (next: object, tableName: string): unknown => {
  const value = (next as Record<string, unknown>)[tableName];

  return value === (Object.prototype as Record<string, unknown>)[tableName]
    ? undefined
    : value;
};

/**
 * The scopes in force after `$scope(next)`: a table filtered before keeps its
 * filter, ANDed with the new one. `added` names the tables `next` filters.
 */
const mergeScopes = (
  tablesByName: ReadonlyMap<string, unknown>,
  scopes: TableScopes,
  next: ScopeInput,
): { scopes: TableScopes; added: readonly string[] } => {
  const unreadable = unreadableScopes(next);

  if (unreadable !== undefined) {
    throw new Error(
      `symmetria: $scope() expects an object of predicate callbacks by table name, such as { posts: (post) => post.tenantId.is(tenantId) }; received ${unreadable}`,
    );
  }

  // A typo of a table name. A class instance may keep other data for its
  // methods; a function under another name is still a typo there.
  const prototype = Object.getPrototypeOf(next);
  const plain = prototype === Object.prototype || prototype === null;

  for (const name of Object.keys(next)) {
    if (
      !tablesByName.has(name) &&
      (plain || typeof next[name] === "function")
    ) {
      throw new Error(`symmetria: $scope() received unknown table "${name}"`);
    }
  }

  const merged: Record<string, TableScopes[string]> = Object.assign(
    Object.create(null),
    scopes,
  );
  const added: string[] = [];

  for (const tableName of tablesByName.keys()) {
    const callback = scopeCallback(next, tableName);

    if (callback === undefined) {
      continue;
    }

    if (typeof callback !== "function") {
      throw new Error(
        `symmetria: $scope() expects a predicate callback for "${tableName}"`,
      );
    }

    // A method reads its object as `this`, as when called on it.
    const scope = (columns: RuntimeScope[string]) =>
      (callback as (columns: RuntimeScope[string]) => Predicate).call(
        next,
        columns,
      );
    const previous = scopes[tableName];

    scopeWrittenAs(scope, callback);
    merged[tableName] = previous ? narrowedScope(previous, scope) : scope;
    added.push(tableName);
  }

  return { scopes: merged, added };
};

/**
 * What every bound database of a schema shares. It depends on the schema
 * alone, so it is built once and used by each transaction and each $scope().
 */
type SchemaRuntime = {
  readonly snapshot: SchemaSnapshot;
  readonly codecs: SchemaCodecs;
  readonly schemaTables: SchemaTables;
  readonly relationNames: ReadonlyMap<string, readonly string[]>;
  /**
   * Tables are own, enumerable members of a database, as `Object.keys()` and
   * spreads expect; reading one asks that database for the handle.
   */
  readonly tableAccessors: PropertyDescriptorMap;
};

const schemaRuntime = (
  snapshot: SchemaSnapshot,
  codecs: SchemaCodecs,
): SchemaRuntime => ({
  snapshot,
  codecs,
  schemaTables: createSchemaTables(snapshot, codecs),
  relationNames: new Map(
    snapshot.tables.map((table) => [
      table.name,
      table.relations.map((relation) => relation.name),
    ]),
  ),
  tableAccessors: Object.fromEntries(
    snapshot.tables.map((table) => [
      table.name,
      {
        enumerable: true,
        get(this: { [TABLE_HANDLE]: (tableName: string) => object }) {
          return this[TABLE_HANDLE](table.name);
        },
      },
    ]),
  ),
});

/** The drivers whose transaction callback the current async context runs in. */
const openTransactions = new AsyncLocalStorage<
  readonly { readonly driver: object; open: boolean }[]
>();

const declaredByTable = new WeakMap<object, readonly Search[]>();

/** A table's searches, read once against its own columns: names, kinds and models. */
const searchesOf = (
  table: SchemaSnapshot["tables"][number],
): readonly Search[] => {
  let declared = declaredByTable.get(table);

  if (!declared) {
    const binding = Object.freeze({
      table,
      alias: table.name,
      codecs: Object.freeze({}),
    });

    declared = declaredSearches(
      tableSearches.get(table) ?? [],
      createScope({ [binding.alias]: binding })[binding.alias]!,
    );
    declaredByTable.set(table, declared);
  }

  return declared;
};

/**
 * What a table of a bound database has beside its query table's members: its
 * SQL name, an insert() that also takes related rows and, for a table with
 * searches, search() over `queryTable` and writes that wait for embeddings.
 */
const tableMembers = (
  { snapshot, codecs, schemaTables, relationNames }: SchemaRuntime,
  tableName: string,
  /** The query table's members: its plain insert() and upsert(). */
  members: TableMembers,
  /** The query table itself, which a table with searches reads through. */
  queryTable: object | undefined,
  runTransaction: Parameters<typeof createNestedInsert>[3],
  scoped: boolean,
  /** The handle belongs to a transaction or one of its savepoints. */
  transaction: TransactionDriver | undefined,
): TableMembers => {
  const tableSnapshot = schemaTables.tablesByName.get(tableName)!;
  const relations = relationNames.get(tableName)!;

  const searches = queryTable ? (tableSearches.get(tableSnapshot) ?? []) : [];
  const embedded = embeddingColumns.get(tableSnapshot) ?? [];
  // In a transaction, a write or a search that waits for a model takes its
  // place in the transaction's order when it starts: a savepoint, which holds
  // the connection until the model has answered and its statement has run.
  const ordered: InOrder | undefined = transaction
    ? (run) => runTransaction((database) => run(database[tableName] as object))
    : undefined;
  // Rows whose searches keep an embedding wait for it before they are written.
  type Write = (values: unknown, ...options: unknown[]) => object;
  const embedding = (write: Write): Write => {
    if (!embedded.length) {
      return write;
    }
    const sources = new Map(
      embedded.flatMap((search) => [...(search.reads ?? [])]),
    );
    const resolved = schemaTables.codecsFor(tableSnapshot);
    const capture = (row: Record<string, unknown>) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        return row;
      }
      // Every search and the INSERT must see the same value, even for
      // accessors. Keep custom codec inputs (including class instances) intact.
      const result = { ...row };
      for (const name of Object.keys(result)) {
        const value = result[name];
        const read = sources.get(name);
        if (read && value && typeof value === "object") {
          result[name] = captureSource(name, value, resolved[name], read);
        }
      }
      return result;
    };
    return (input, ...options) => {
      const [rows, failure] = collectDataErrors(() =>
        (Array.isArray(input) ? input : [input]).map(capture),
      );
      const inputs = embeddingInputs(embedded, rows);
      const build = () => {
        if (failure) {
          throw failure.error;
        }
        return write(Array.isArray(input) ? rows : rows[0], ...options);
      };
      return failure ||
        inputs.some(({ texts }) =>
          texts.some((text) => typeof text === "string"),
        )
        ? deferredWrite(build, inputs, transaction)
        : build();
    };
  };

  const insert = embedding(members.insert as Write);
  return {
    $name: tableSnapshot.sqlName,
    ...(queryTable && searches.length
      ? {
          search: Object.assign(
            createSearch(
              queryTable,
              tableSnapshot,
              searches,
              searchesOf(tableSnapshot),
              scoped,
              ordered,
              (name) => snapshot.tables.some((entry) => entry.sqlName === name),
            ),
            {
              reindex: createReindex(queryTable, tableSnapshot, embedded),
              missing: createMissing(queryTable, tableSnapshot, embedded),
            },
          ),
        }
      : {}),
    ...(embedded.length
      ? {
          upsert: embedding(members.upsert as Write),
        }
      : {}),
    insert: (
      values: Record<string, unknown> | readonly Record<string, unknown>[],
    ) => {
      if (!relations.length) {
        return insert(values);
      }

      // Inspect the same rows and relation values the chosen insert will use.
      // An omitted relation keeps the flat, single-statement INSERT.
      let nested = false;
      const capture = (row: Record<string, unknown>) => {
        if (!row || !relations.some((name) => Object.hasOwn(row, name))) {
          return row;
        }
        const result = { ...row };
        for (const name of relations) {
          if (!Object.hasOwn(result, name)) {
            continue;
          }
          if (result[name] === undefined) {
            delete result[name];
          } else {
            nested = true;
          }
        }
        return result;
      };
      const input = Array.isArray(values)
        ? values.map(capture)
        : capture(values as Record<string, unknown>);
      return nested
        ? createNestedInsert(
            snapshot,
            tableSnapshot.name,
            input,
            runTransaction,
            codecs,
          )
        : insert(input);
    },
  };
};

/** Whether a table's handle needs its query table as an object of its own. */
const readsThroughQueryTable = (
  { schemaTables }: SchemaRuntime,
  tableName: string,
): boolean => {
  const tableSnapshot = schemaTables.tablesByName.get(tableName)!;

  return (
    !!tableSearches.get(tableSnapshot)?.length ||
    !!embeddingColumns.get(tableSnapshot)?.length
  );
};

/**
 * What every bound database inherits: `db.select()`, `db.insert(posts)`,
 * `db.selectFrom("posts")` and the other entry points Drizzle, Kysely and
 * Prisma taught, each of which throws what to write instead. A table of the
 * same name is the database's own member and comes first.
 */
const foreignDatabase = foreignMethods(
  Object.prototype,
  () => "db",
  FOREIGN_DATABASE_METHODS,
);

/** A database object over one executor: the schema itself, a transaction, a savepoint or a `$scope()`. */
const bindDatabase = (
  runtime: SchemaRuntime,
  executor: QueryExecutor | undefined,
  transactionDriver: TransactionDriver | undefined,
  driver: Driver | undefined,
  scopes: TableScopes = NO_SCOPES,
  addedScopes?: readonly string[],
): object => {
  const { snapshot, schemaTables } = runtime;
  // Atomic multi-statement work (chunked bulk inserts): a savepoint inside a
  // transaction, otherwise a transaction of the configured driver.
  const atomicDriver = transactionDriver ?? driver;
  // Streams hold a connection for the whole iteration: the current
  // transaction's connection when there is one (a savepoint would block the
  // caller), otherwise a transaction of the configured driver.
  const hold: ConnectionHold | undefined = transactionDriver
    ? (run) => run(transactionDriver.execute)
    : driver?.transaction
      ? Object.assign(
          ((run) =>
            driver.transaction!((connection) =>
              run(connection.execute),
            )) as ConnectionHold,
          // $close() ends the streams open on this driver.
          { owner: driver },
        )
      : undefined;
  const queryTables = createQueryTables(
    schemaTables,
    executor,
    scopes,
    atomicDriver?.transaction
      ? (run) =>
          atomicDriver.transaction!((connection) => run(connection.execute))
      : undefined,
    hold,
  );
  const profile = executorProfiling(executor);

  // A callback $scope() was just given runs once now, so one that cannot
  // be a filter fails $scope() itself, not the first query on its table.
  addedScopes?.forEach(queryTables.checkScope);

  const runTransaction = async <Result>(
    callback: (database: Record<string, unknown>) => PromiseLike<Result>,
    options?: TransactionOptions,
  ): Promise<Result> => {
    // `$transaction([a, b])` is Prisma's list of queries.
    if (typeof callback !== "function") {
      throw new Error(
        `symmetria: $transaction() takes a callback${Array.isArray(callback) ? ", not a list of queries" : ""}: await db.$transaction(async (tx) => { await tx.posts.insert(…); return tx.posts.count(); }), with every statement run on tx. For several reads in one statement use db.$batch((db) => ({ … }))`,
      );
    }

    const run = async (connection: TransactionDriver) =>
      callback(
        bindDatabase(
          runtime,
          connection.execute,
          connection,
          driver,
          scopes,
        ) as Record<string, unknown>,
      );

    if (transactionDriver) {
      if (options !== undefined) {
        throw new Error(
          "symmetria: transaction options cannot be changed inside a savepoint",
        );
      }

      return transactionDriver.transaction(run);
    }

    if (!driver?.transaction) {
      throw new Error(
        "symmetria: the configured driver does not support transactions",
      );
    }

    return retryTransaction((settings) => {
      // Code the callback starts that runs on after it returns (a timer, a
      // shutdown hook) counts as outside the transaction: `open` turns false
      // when the callback ends.
      const entry = { driver, open: true };
      const held = [
        ...(openTransactions.getStore() ?? []).filter((outer) => outer.open),
        entry,
      ];

      return driver.transaction!(
        (connection) =>
          openTransactions.run(held, async () => {
            try {
              return await run(connection);
            } finally {
              entry.open = false;
            }
          }),
        settings,
      );
    }, options);
  };

  // A transaction usually touches a few tables of many: handles are built
  // on first use and kept, so a table reads as the same object every time.
  const tableHandles = new Map<string, object>();

  const tableHandle = (tableName: string): object => {
    let handle = tableHandles.get(tableName);

    if (!handle) {
      let table: object;

      if (readsThroughQueryTable(runtime, tableName)) {
        // search(), reindex() and missing() read through the query table,
        // which is therefore a handle of its own with this one around it.
        const queryTable = queryTables.table(tableName);

        table = extendBuilder(
          queryTable,
          tableMembers(
            runtime,
            tableName,
            queryTable as TableMembers,
            queryTable,
            runTransaction,
            !!scopes[tableName],
            transactionDriver,
          ),
        );
      } else {
        // Any other table is made in one step, with every member its own.
        table = queryTables.table(tableName, (members) => ({
          ...members,
          ...tableMembers(
            runtime,
            tableName,
            members,
            undefined,
            runTransaction,
            !!scopes[tableName],
            transactionDriver,
          ),
        }));
      }

      handle = profile ? profile.trackBuilder(table) : table;
      tableHandles.set(tableName, handle);
    }

    return handle;
  };

  const database = Object.create(foreignDatabase, runtime.tableAccessors);

  Object.defineProperty(database, TABLE_HANDLE, { value: tableHandle });

  return Object.freeze(
    Object.assign(database, {
      ...(!transactionDriver
        ? {
            [SCHEMA_BIND]: (connection: Driver) =>
              bindDatabase(
                runtime,
                connection.execute,
                undefined,
                connection,
                scopes,
              ),
          }
        : {}),
      $scope: (next: ScopeInput) => {
        const merged = mergeScopes(schemaTables.tablesByName, scopes, next);

        return bindDatabase(
          runtime,
          executor,
          transactionDriver,
          driver,
          merged.scopes,
          merged.added,
        );
      },
      // Reads only: what needs a connection of its own (a nested insert, a
      // stream, a transaction) is refused by the handle's driver.
      $batch: (callback: (database: object) => unknown) =>
        runBatch(
          executor,
          (collecting) =>
            callback(
              bindDatabase(
                runtime,
                collecting,
                undefined,
                {
                  execute: collecting,
                  close: async () => {},
                  transaction: () => Promise.reject(readsOnly()),
                },
                scopes,
              ),
            ),
          snapshot.tables,
        ),
      $snapshot: () => structuredClone(snapshot),
      $createIndexes: (settings?: CreateIndexesOptions) =>
        createIndexQuery(snapshot, executor, settings, !!transactionDriver),
      $transaction: runTransaction,
      ...(transactionDriver
        ? {}
        : {
            $close: async () => {
              // Closing waits for open transactions, and this one would
              // wait for the close: neither would ever finish.
              if (
                driver &&
                openTransactions
                  .getStore()
                  ?.some((entry) => entry.open && entry.driver === driver)
              ) {
                throw new Error(
                  "symmetria: $close() was called inside a $transaction() of the same database; close it after the transaction ends",
                );
              }

              // The driver says at once whether it would refuse a close
              // started here (inside one of its sessions or transactions),
              // also when it is wrapped. Asked before anything is closed: a
              // refused $close() ends no stream. A driver without the method
              // is closed unasked.
              const refusal = driver?.[CLOSE_REFUSAL]?.();

              if (refusal) {
                throw refusal;
              }

              // The driver refuses new work from the call on, so nothing
              // starts while the open streams end (a stream started then
              // would keep the close waiting for its whole loop).
              const closed = driver?.close();
              // Reported by the await below, not as unhandled meanwhile.
              closed?.catch(() => {});

              if (driver) {
                await endStreams(driver);
              }

              await closed;
            },
          }),
    }),
  );
};

/**
 * Assembles tables into a schema: resolves their relations and returns an
 * object whose properties are the tables, ready to build queries and print
 * SQL without a connection. `createDatabase()` adds the connection.
 * Options: `casing`, `rowSecurity`, `extensions`, `indexes`.
 *
 * @example
 * const appSchema = schema({ users, tags, posts });
 * appSchema.posts({ where: { state: "draft" } }).toSQL(); // no connection needed
 */
const createSchema = <
  const TableNames extends string,
  const KeyValues extends Record<TableNames, unknown>,
  const Shapes extends Record<TableNames, unknown>,
  const Definition extends Record<
    TableNames,
    Record<string, Exclude<ColumnInput, undefined> | LinkMetadata>
  >,
  const Indexes extends Record<string, IndexDefinition> = {},
>(
  definitions: Record<TableNames, unknown> & {
    // Column records of tables declared without a callback; keyed links carry them.
    [TableName in keyof Shapes]:
      | Shapes[TableName]
      | Table<Shapes[TableName]>
      | ((
          references: TableReferences<TableNames, KeyValues, Shapes>,
        ) => unknown);
  } & {
    [TableName in keyof KeyValues]:
      | KeyInference<KeyValues[TableName]>
      | ((
          references: TableReferences<TableNames, KeyValues, Shapes>,
        ) => KeyInference<KeyValues[TableName]>);
  } & {
    [TableName in keyof Definition]:
      | Definition[TableName]
      | Table<Definition[TableName]>
      | ((
          references: TableReferences<TableNames, KeyValues, Shapes>,
        ) => Definition[TableName] | Table<Definition[TableName]>);
    // One NoInfer around the checks: the types they normalize are then the
    // very ones the returned database has, computed once.
  } & NoInfer<
      ValidateSchema<NormalizeDefinitions<Definition>, Definition> &
        ValidateDirectReferences<Definition> &
        ValidateSlots<Definition>
    >,
  options: SchemaOptions<
    NoInfer<QueryRows<NormalizeDefinitions<Definition>>>,
    Indexes
  > = {},
): Database<
  NormalizeDefinitions<Definition>,
  RelationGraph<NormalizeDefinitions<Definition>>,
  Indexes
> => {
  const tableNames = Object.keys(definitions);
  const references = Object.freeze(
    Object.fromEntries(
      tableNames.map((tableName) => [tableName, createLink(tableName, {})]),
    ),
  );
  const tableIndexes = new Map<string, readonly TableIndexCallback[]>();
  const tableChecks = new Map<string, readonly TableCheckCallback[]>();
  const tableComputed = new Map<string, readonly ComputedCallback[]>();
  const tableSearch = new Map<string, readonly SearchCallback[]>();
  // What `.search()` declarations need: `vector`, `pg_search`.
  const neededExtensions = new Set<string>();
  const tableSqlNames = new Map<string, string>();
  const tableRelations = new Map<string, readonly TableRelationCallback[]>();
  const primaryKeys = new Map<string, readonly string[]>();
  const junctionTables = new Set<string>();
  // link(): what a delete does to a reference that does not say.
  const defaultDeletes = new Map<string, OnDeleteAction>();
  const tableNamesByState = new Map<TableState, string[]>();
  // Plain column records are tracked by identity so to(users) can name them too.
  const tableNamesByRecord = new Map<object, string[]>();
  const tableSlots = new Map<string, Readonly<Record<string, SlotState>>>();
  const tableThroughs = new Map<
    string,
    Readonly<Record<string, ThroughInput>>
  >();
  const rawDefinitions = Object.fromEntries(
    Object.entries(definitions).map(([tableName, definition]) => {
      const resolved =
        typeof definition === "function"
          ? definition(references as TableReferences<TableNames, KeyValues>)
          : definition;

      if (!isTable(resolved)) {
        if (resolved && typeof resolved === "object") {
          tableNamesByRecord.set(resolved, [
            ...(tableNamesByRecord.get(resolved) ?? []),
            tableName,
          ]);

          // A plain record declares slots like table() does.
          const body = tableBody(resolved as Record<string, unknown>);

          tableSlots.set(tableName, body.slots);
          tableThroughs.set(tableName, body.throughs);

          return [tableName, body.columns];
        }

        return [tableName, resolved];
      }

      const state = tableState(resolved);

      tableSlots.set(tableName, state.slots);
      tableThroughs.set(tableName, state.throughs);
      tableNamesByState.set(state, [
        ...(tableNamesByState.get(state) ?? []),
        tableName,
      ]);
      tableIndexes.set(tableName, state.indexCallbacks);
      tableChecks.set(tableName, state.checkCallbacks);
      tableComputed.set(tableName, state.computedCallbacks);
      tableSearch.set(tableName, state.searchCallbacks);

      for (const extension of state.extensions) {
        neededExtensions.add(extension);
      }

      if (state.named !== undefined) {
        tableSqlNames.set(tableName, state.named);
      }
      tableRelations.set(tableName, state.relationCallbacks);

      if (state.primaryKey) {
        primaryKeys.set(tableName, state.primaryKey);
      }

      if (state.junction) {
        junctionTables.add(tableName);
      }

      if (state.defaultDelete) {
        defaultDeletes.set(tableName, state.defaultDelete);
      }

      return [tableName, state.columns];
    }),
  ) as Record<string, Record<string, unknown>>;
  const claimedSlots = new Set<string>();

  addJunctions(
    rawDefinitions,
    tableThroughs,
    tableNamesByState,
    junctionTables,
    tableSqlNames,
    claimedSlots,
  );

  const tableDefinitions = linkDefinitions(rawDefinitions, tableNamesByState);

  claimSlots(tableDefinitions, tableSlots, claimedSlots);
  inferPrimaryKeys(tableDefinitions, primaryKeys, junctionTables);

  const tableHandles: TableHandles = Object.create(null);
  const inverseRelations: InverseRelation[] = [];

  for (const [tableName, tableDefinition] of Object.entries(tableDefinitions)) {
    // Database methods a table of the same name would replace or be replaced
    // by, and `then`, which would make the database object awaitable.
    if (
      [
        "$scope",
        "$batch",
        "$snapshot",
        "$close",
        "$transaction",
        "$createIndexes",
        "then",
        "__proto__",
        "constructor",
        "prototype",
      ].includes(tableName)
    ) {
      throw new Error(`symmetria: reserved table name "${tableName}"`);
    }

    const columns: Record<string, ColumnInput> = Object.create(null);
    const columnEntries = Object.entries(tableDefinition);
    const isJunction = junctionTables.has(tableName);

    for (const [columnName, value] of columnEntries) {
      if (isColumn(value)) {
        if (
          primaryKeys.get(tableName)!.includes(columnName) &&
          !value.definition.notNull
        ) {
          throw new Error(
            `symmetria: primary key "${tableName}.${columnName}" cannot be nullable`,
          );
        }

        columns[columnName] = value;
        continue;
      }

      if (!isLink(value)) {
        throw new Error(
          `symmetria: invalid column "${tableName}.${columnName}"`,
        );
      }

      const { target } = value[LINK];
      const defaultDelete = defaultDeletes.get(tableName);
      const flags: LinkOptions =
        defaultDelete && value[LINK].flags.onDelete === undefined
          ? { ...value[LINK].flags, onDelete: defaultDelete }
          : value[LINK].flags;
      const targetDefinition = tableDefinitions[target];
      const targetKeys = primaryKeys.get(target) ?? [];

      if (!targetDefinition) {
        throw new Error(
          `symmetria: "${tableName}.${columnName}" references unknown table "${target}"`,
        );
      }

      if (flags.by !== undefined) {
        const referenced = targetDefinition[flags.by];

        if (
          !isColumn(referenced) ||
          !(
            referenced.definition.unique ||
            (targetKeys.length === 1 && targetKeys[0] === flags.by)
          )
        ) {
          throw new Error(
            `symmetria: "${tableName}.${columnName}" references "${target}.${flags.by}", which must be a unique column or the primary key`,
          );
        }
      } else if (
        targetKeys.length !== 1 ||
        !isColumn(targetDefinition[targetKeys[0]!])
      ) {
        throw new Error(
          `symmetria: "${tableName}.${columnName}" must reference a table with a single scalar primary key`,
        );
      }

      // A many-to-many relation named by its declaration: `tags: many(tags.posts)`.
      if (flags.through !== undefined && isJunction) {
        inverseRelations.push({
          target,
          name: flags.through,
          source: tableName,
          column: columnName,
        });
      }

      if (flags.inverse !== undefined) {
        if (isJunction) {
          throw new Error(
            "symmetria: junction inverse renaming is not implemented",
          );
        }

        inverseRelations.push({
          target,
          name: flags.inverse,
          source: tableName,
          column: columnName,
        });
      }

      // Resolve all handles only after every table body has been evaluated.
      columns[columnName] = Object.freeze({
        kind: "reference",
        target: target === tableName ? "self" : () => tableHandles[target]!,
        flags: Object.freeze({ ...flags }),
      }) as unknown as ColumnInput;
    }

    tableHandles[tableName] = (
      isJunction ? junction(columns) : table(columns)
    ) as TableHandle<Record<string, ColumnInput>>;
    const named = tableSqlNames.get(tableName);

    if (named !== undefined) {
      tableHandles[tableName] = tableHandles[tableName]!.named(named);
    }
    const explicitKeys = primaryKeys.get(tableName)!;

    if (!isJunction && explicitKeys.length) {
      tableHandles[tableName] = tableHandles[tableName]!.primaryKey(
        (columns) => {
          const scope =
            columns as unknown as import("../query/select").RuntimeScope[string];

          return [
            scope[explicitKeys[0]!]!,
            ...explicitKeys.slice(1).map((name) => scope[name]!),
          ];
        },
      );
    }
  }

  const overrides = inverseOverrides(inverseRelations, tableHandles);
  const conditions = declareConditions(
    tableRelations,
    tableHandles,
    tableDefinitions,
    tableNamesByState,
    tableNamesByRecord,
  );

  if (
    options.casing !== undefined &&
    options.casing !== "snake_case" &&
    options.casing !== "preserve"
  ) {
    throw new Error('symmetria: casing must be "snake_case" or "preserve"');
  }

  if (
    options.rowSecurity !== undefined &&
    typeof options.rowSecurity !== "boolean"
  ) {
    throw new Error("symmetria: rowSecurity must be true or false");
  }

  const snapshot = assembleSchema(
    tableHandles,
    overrides,
    conditions,
    options.casing,
  );

  for (const [tableName, slots] of tableSlots) {
    for (const key of Object.keys(slots)) {
      if (!claimedSlots.has(`${tableName}.${key}`)) {
        throw new Error(
          `symmetria: slot "${tableName}.${key}" is never claimed; the table on the other side declares it: one(${tableName}.${key}), maybe(${tableName}.${key}) or many(${tableName}.${key})`,
        );
      }
    }
  }

  if (options.extensions?.length || neededExtensions.size) {
    snapshot.extensions = declaredExtensions([
      ...(options.extensions ?? []),
      ...neededExtensions,
    ]);
  }

  const codecs = columnCodecs(tableDefinitions, primaryKeys);
  for (const table of snapshot.tables) {
    computedFields.set(table, tableComputed.get(table.name) ?? []);
    tableSearches.set(table, tableSearch.get(table.name) ?? []);

    if (tableSearch.get(table.name)?.length) {
      const ranked = searchesOf(table).filter(
        (search) => search.words?.kind === "bm25",
      );

      // pg_search refuses a second bm25 index on a table when it is created.
      if (ranked.length > 1) {
        throw new Error(
          `symmetria: table "${table.name}" declares ${ranked.length} searches with bm25(), ${ranked.map((search) => `"${search.name}"`).join(" and ")}, and pg_search allows one bm25 index per table; give one search all the columns, bm25([...]), or declare the others with fullText(), which has no such limit`,
        );
      }

      embeddingColumns.set(
        table,
        embeddedSearches(
          searchesOf(table),
          searchColumns,
          table,
          codecs[table.name],
        ),
      );

      for (const search of searchesOf(table)) {
        if (search.meaning) {
          table.columns.find(
            (column) => column.name === search.name,
          )!.embedding = {
            model: search.meaning.model.name,
            sources: searchColumns(search.meaning).map(
              (name) =>
                table.columns.find((column) => column.name === name)!.sqlName,
            ),
          };
        }
      }
    }
    conditionRelations.set(table, tableRelations.get(table.name) ?? []);
  }

  if (options.executor && options.driver) {
    throw new Error("symmetria: supply either driver or executor");
  }

  encodeDefaults(snapshot, codecs);
  applyDeclarations(
    snapshot,
    codecs,
    tableIndexes,
    tableChecks,
    options.indexes as unknown as
      | ((scope: RuntimeScope) => Record<string, IndexDefinition>)
      | undefined,
  );
  indexJunctionSecondKeys(snapshot, codecs);

  if (options.rowSecurity === false) {
    declareRowsVisible(snapshot.tables);
  } else if (options.rowSecurity === true) {
    declareRowsHidden(snapshot.tables);
  }

  return bindDatabase(
    schemaRuntime(snapshot, codecs),
    options.executor ?? options.driver?.execute,
    undefined,
    options.driver,
  ) as Database<
    NormalizeDefinitions<Definition>,
    RelationGraph<NormalizeDefinitions<Definition>>,
    Indexes
  >;
};

type KeyValuesOf<Keys extends Record<string, Column<ColumnTypeMetadata>>> = {
  [Name in keyof Keys]: MetadataOf<Keys[Name]>["valueType"];
};

/** Anchor key types before checking mutually recursive table callbacks. */
const withKeys =
  <const Keys extends Record<string, Column<ColumnTypeMetadata>>>(keys: Keys) =>
  <
    const Definition extends Record<keyof Keys & string, TableDefinition>,
    const Indexes extends Record<string, IndexDefinition> = {},
  >(
    definitions: {
      [Name in keyof Definition]:
        | Definition[Name]
        | Table<Definition[Name]>
        | ((
            references: TableReferences<keyof Keys & string, KeyValuesOf<Keys>>,
          ) => Definition[Name] | Table<Definition[Name]>);
    } & NoInfer<ValidateSchema<Definition>>,
    options: SchemaOptions<NoInfer<QueryRows<Definition>>, Indexes> = {},
  ): Database<Definition, RelationGraph<Definition>, Indexes> => {
    for (const [name, key] of Object.entries(keys)) {
      if (!isColumn(key)) {
        throw new Error(
          "symmetria: schema.keys() expects primary-key column types",
        );
      }

      if (!Object.hasOwn(definitions, name)) {
        throw new Error(`symmetria: unknown schema.keys() table "${name}"`);
      }
    }

    const anchored = Object.fromEntries(
      Object.entries(definitions).map(([name, definition]) => [
        name,
        (
          references: TableReferences<keyof Keys & string, KeyValuesOf<Keys>>,
        ) => {
          const resolved =
            typeof definition === "function"
              ? definition(references)
              : definition;
          const key = keys[name];

          if (key) {
            const state = isTable(resolved) ? tableState(resolved) : undefined;
            const columns = state?.columns ?? (resolved as TableDefinition);
            const marked = Object.entries(columns)
              .filter(
                ([, column]) =>
                  isColumn(column) && column.definition.primaryKey,
              )
              .map(([name]) => name);
            const names =
              state?.primaryKey ?? (marked.length ? marked : ["id"]);
            const primary = names.length === 1 ? columns[names[0]!] : undefined;

            if (
              !isColumn(primary) ||
              primary.definition.sqlType !== key.definition.sqlType ||
              primary[COLUMN_CODEC] !== key[COLUMN_CODEC] ||
              JSON.stringify(primary.definition.enumerationValues) !==
                JSON.stringify(key.definition.enumerationValues)
            ) {
              throw new Error(
                `symmetria: primary key for "${name}" does not match schema.keys()`,
              );
            }
          }

          return resolved;
        },
      ]),
    );

    return createSchema(
      anchored as never,
      options as never,
    ) as unknown as Database<Definition, RelationGraph<Definition>, Indexes>;
  };

/**
 * Assembles tables into a schema: resolves their relations and returns an
 * object whose properties are the tables, ready to build queries and print
 * SQL without a connection. `createDatabase()` adds the connection.
 * Options: `casing`, `rowSecurity`, `extensions`, `indexes`.
 *
 * @example
 * import { postgres } from "symmetria/pg";
 * const appSchema = schema({ users, tags, posts });
 * const db = createDatabase({ schema: appSchema, driver: postgres({ url: process.env.DATABASE_URL! }) });
 */
export const schema = Object.assign(createSchema, { keys: withKeys });

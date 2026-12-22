/** createQueryTables(): one callable per table with lookups, shapes and mutations. */
import { freeze } from "../plan/freeze";
import {
  primaryKeyColumns,
  type ColumnSnapshot,
  type TableSnapshot,
} from "../../schema/assembly";
import { computedFields } from "../../schema/computed";
import { embeddingColumns } from "../../schema/search-columns";
import { cloneParameter, encodeValue, writesAsBuiltIn } from "../codecs";
import {
  collectDataErrors,
  dataError,
  throwDataErrors,
  valueSubject,
} from "../codecs/deferred";
import { callSite, withoutCallSite, type CallSite } from "../../call-site";
import { compileTemplate, executeCompiled } from "../compile";
import { batchCollectors } from "../plan/batching";
import {
  COLUMN_EXPRESSION,
  createExpression,
  readColumn,
  readPredicate,
  valueNode,
  type PlaceholderNode,
  type ExpressionDescription,
  type PredicateDescription,
  type ScopePredicate,
  type ValueNode,
} from "../expressions";
import { objectForScalar } from "../expressions/idioms";
import { ValueError } from "../../errors";
import { createMutation } from "../write/mutations";
import { upsertFields, upsertKey } from "../write/upsert";
import type { AtomicRunner, MutationOptions } from "../write/types";
import { SHAPE_SOURCE } from "./projections";
import type {
  QueryExecutor,
  SelectPlan,
  ConnectionHold,
  TableBinding,
} from "../plan/types";
import { executorProfiling } from "../../observability/profiling";
import { boundMethodDescriptors } from "../expressions/callable";
import { createContext } from "./context";
import type { ShapeCallback } from "./joins";
import { equalityPredicates, plainRecord, takesArray } from "./shape";
import {
  createQuery,
  queryPrototype,
  queryState,
  readFailure,
  readRow,
  type QueryBinding,
} from "./query";
import {
  NO_SCOPES,
  createTableRegistry,
  restrictingScope,
  type SchemaTables,
  type TableScopes,
} from "./registry";
import {
  QUERY_STATE,
  createScope,
  initialPlan,
  limitedPlan,
  type QueryHandle,
  shapeFrame,
} from "./scope";
import { deferredRead, rowCountError } from "./terminal";
import type { RuntimeScope } from "./types";

export {
  createSchemaTables,
  type SchemaTables,
  type TableScopes,
} from "./registry";

type WriteBuilder = {
  readonly where: (callback: (row: RuntimeScope[string]) => unknown) => object;
  readonly onConflict: (...columns: string[]) => {
    readonly doUpdate: (
      ...columns:
        | string[]
        | [(row: RuntimeScope[string]) => Record<string, unknown>]
    ) => object;
  };
};

/**
 * `update(values, { where })` and `delete({ where })`: the options form of
 * `.where()`. An object of equalities must name at least one column, because
 * a filter that ends up empty would otherwise write every row.
 */
const restricted = (
  kind: "update" | "delete",
  mutation: object,
  options: unknown,
): object => {
  if (options === undefined) {
    return mutation;
  }

  if (!plainRecord(options)) {
    throw new Error(`symmetria: ${kind}() options must be an object`);
  }

  for (const name of Object.keys(options)) {
    if (name !== "where") {
      // `delete({ id: 1 })`: a filter given as the options themselves.
      throw new Error(
        `symmetria: unknown ${kind}() option "${name}"; the option is where: ${kind}(${kind === "update" ? "values, " : ""}{ where: { id: 1 } })`,
      );
    }
  }

  const { where } = options;

  if (where === undefined) {
    return mutation;
  }

  return (
    mutation as WriteBuilder & {
      where(callback: (row: never) => unknown, written: unknown): object;
    }
  ).where((row: RuntimeScope[string]) => {
    const value = typeof where === "function" ? where(row) : where;

    if (!plainRecord(value)) {
      return value;
    }

    const predicates = equalityPredicates(row, value) as readonly unknown[];

    if (!predicates.length) {
      // Refused when the write runs, as an emptied list is.
      dataError(
        new Error(
          `symmetria: ${kind}() where: {} names no column; call .all() to ${kind} every row`,
        ),
      );

      return [];
    }

    // One condition is that condition, as `.where()` would write it.
    return predicates.length === 1 ? predicates[0] : predicates;
  }, where);
};

/** A lookup as `get()` and `find()` use it. */
type LookupQuery = {
  (shape: ShapeCallback): LookupQuery;
  readonly one: () => Promise<Record<string, unknown>>;
  readonly maybeOne: () => Promise<Record<string, unknown> | null>;
};

type LookupKey = {
  readonly label: "primary key" | "unique key";
  readonly keys: readonly ColumnSnapshot[];
  readonly values: readonly unknown[];
};

/**
 * How a lookup reads its row: `one()` and `maybeOne()` ask for two rows and
 * refuse a second one, `first()` asks for one.
 */
type LookupRead = "one" | "maybeOne" | "first";

/** A whole-row key lookup compiled once: its plan, SQL and where the key's values go. */
type LookupTemplate = {
  readonly plan: SelectPlan;
  readonly sql: string;
  readonly slots: readonly (
    | { readonly position: number; readonly codec: PlaceholderNode["codec"] }
    | { readonly value: unknown }
  )[];
};

/** Shared by every database bound to the schema: a transaction reuses the pool's. */
const schemaLookups = new WeakMap<
  SchemaTables,
  Map<string, Map<string, LookupTemplate>>
>();

const lookupsOf = (schemaTables: SchemaTables, tableName: string) => {
  let tables = schemaLookups.get(schemaTables);

  if (!tables) {
    tables = new Map();
    schemaLookups.set(schemaTables, tables);
  }

  let lookups = tables.get(tableName);

  if (!lookups) {
    lookups = new Map();
    tables.set(tableName, lookups);
  }

  return lookups;
};

/**
 * `byId(7).one()` is `get(7)`: while a lookup is still the plan its table
 * built for the key (no shape, no options), its row comes from the statement
 * compiled once for that key. `byId(7).first()` likewise, from the same
 * statement with its own LIMIT 1. A plan belongs to one table of one bound
 * database, so one map serves them all.
 */
const lookupKeys = new WeakMap<SelectPlan, LookupKey>();

/** What a table of one bound database does for its key lookups; kept on each of them. */
type TableLookups = {
  readonly row: (
    handle: QueryHandle,
    read: LookupRead,
  ) => Promise<Record<string, unknown> | null>;
  readonly update: (
    handle: QueryHandle,
    values:
      | Record<string, unknown>
      | ((row: RuntimeScope[string]) => Record<string, unknown>),
    options: unknown,
  ) => object;
  readonly delete: (handle: QueryHandle, options: unknown) => object;
};

const lookupsOfHandle = (handle: QueryHandle): TableLookups =>
  queryState(handle).owner as TableLookups;

/**
 * The methods of a key lookup beside a query's own, on one prototype for
 * every table of every bound database: each reads its table from the lookup.
 */
const lookupPrototype: object = Object.freeze(
  Object.create(
    queryPrototype,
    boundMethodDescriptors({
      one(this: QueryHandle) {
        return lookupsOfHandle(this).row(this, "one");
      },
      maybeOne(this: QueryHandle) {
        return lookupsOfHandle(this).row(this, "maybeOne");
      },
      first(this: QueryHandle) {
        return lookupsOfHandle(this).row(this, "first");
      },
      update(
        this: QueryHandle,
        values:
          | Record<string, unknown>
          | ((row: RuntimeScope[string]) => Record<string, unknown>),
        options?: unknown,
      ) {
        return lookupsOfHandle(this).update(this, values, options);
      },
      delete(this: QueryHandle, options?: unknown) {
        return lookupsOfHandle(this).delete(this, options);
      },
    }),
  ),
);

/** A table's own members, beside what every query has. */
export type TableMembers = Readonly<Record<string, unknown>>;

/** The table handles of one bound database, each created when first asked for. */
export type QueryTables = {
  /**
   * A table's handle. `extend` adds to the members it is made with (or
   * replaces some), in one step: a handle is built once and then frozen.
   */
  readonly table: (
    tableName: string,
    extend?: (members: TableMembers) => TableMembers,
  ) => object;
  /**
   * Runs a table's `$scope()` callback now, so a mistake in it is reported
   * by `$scope()` itself rather than by the first query on that table.
   */
  readonly checkScope: (tableName: string) => void;
};

/**
 * A database is bound for every transaction attempt and every `$scope()`,
 * and most of them touch a few tables: a handle, its root binding and its
 * `$scope()` filter are therefore built on first use, not for every table.
 */
export const createQueryTables = (
  schemaTables: SchemaTables,
  executor?: QueryExecutor,
  scopes: TableScopes = NO_SCOPES,
  atomic?: AtomicRunner,
  hold?: ConnectionHold,
): QueryTables => {
  const profile = executorProfiling(executor);
  const registry = createTableRegistry(schemaTables, scopes);
  // What every query of this database carries: nothing else is built for it.
  const bound: QueryBinding = { registry, executor, profile, hold };

  const roots = new Map<string, { root: TableBinding; plan: SelectPlan }>();

  const rootOf = (tableName: string) => {
    let entry = roots.get(tableName);

    if (!entry) {
      const root = registry.bindingFor(tableName, tableName);

      entry = { root, plan: registry.scopedPlan(root) };
      roots.set(tableName, entry);
    }

    return entry;
  };

  const createTable = (
    table: TableSnapshot,
    extend?: (members: TableMembers) => TableMembers,
  ): object => {
    const { root, plan: rootPlan } = rootOf(table.name);
    const lookupTemplates = lookupsOf(schemaTables, table.name);
    const mutationOptions: MutationOptions = freeze({
      ...(atomic ? { atomic } : {}),
      scope: () => registry.scopePredicates(root),
      context: (plan: SelectPlan) => createContext(registry, plan),
    });
    const lookups: TableLookups = {
      // Starts when awaited, as the query's own one() does.
      row: (handle, read) => {
        const state = queryState(handle);
        const key = lookupKeys.get(state.plan);
        // A lookup and its terminal are written as one expression
        // (`byId(7).one()`): where the lookup was made is where its row
        // was asked for.
        const site = state.site ?? callSite();

        return deferredRead(
          () =>
            key && canCompileRow(key)
              ? compiledRow(key, read, site)
              : readRow(handle, read, site),
          executor,
        );
      },
      update: (handle, values, options) => {
        const plan = handle[QUERY_STATE].plan;

        return restricted(
          "update",
          createMutation("update", plan.root, values, executor, {
            ...mutationOptions,
            scope: () => plan.predicates,
            ...(plan.failure ? { failure: plan.failure } : {}),
          }),
          options,
        );
      },
      delete: (handle, options) => {
        const plan = handle[QUERY_STATE].plan;

        return restricted(
          "delete",
          createMutation("delete", plan.root, {}, executor, {
            ...mutationOptions,
            scope: () => plan.predicates,
            ...(plan.failure ? { failure: plan.failure } : {}),
          }),
          options,
        );
      },
    };

    /**
     * Key lookups build their plan directly instead of materializing a column
     * scope; scoped tables and computed fields still need the full scope. A
     * key value the codecs reject fails the lookup when it runs.
     */
    const keyLookup = (
      label: "primary key" | "unique key",
      keys: readonly ColumnSnapshot[],
      values: readonly unknown[],
    ): object => {
      const [plan, failure] = collectDataErrors(() =>
        keyPlan(label, keys, values),
      );

      if (!failure) {
        lookupKeys.set(plan, { label, keys, values });
      }

      return createQuery(
        bound,
        failure ? freeze({ ...plan, failure }) : plan,
        false,
        false,
        lookupPrototype,
        plan.root === root,
        callSite(),
        lookups,
      );
    };

    const keyPlan = (
      label: "primary key" | "unique key",
      keys: readonly ColumnSnapshot[],
      keyValues: readonly unknown[],
    ): SelectPlan => {
      const binding = shapeFrame.bindings ? freeze({ ...root }) : root;
      const values = keyValues.map((value, position) => {
        const node =
          value && typeof value === "object" && COLUMN_EXPRESSION in value
            ? readColumn(value as never).node
            : undefined;

        // A key is one row; a parameter that may be null would compare as
        // `IS NULL` and reach every row whose key is NULL.
        if (node?.kind === "placeholder" && node.nullable) {
          throw new Error(
            `symmetria: ${label} "${keys[position]!.name}" cannot be a nullable parameter (${node.name}); declare it without .nullable`,
          );
        }

        if (
          Array.isArray(value) &&
          !takesArray(
            keys[position]!.sqlType,
            binding.codecs[keys[position]!.name],
          )
        ) {
          dataError(
            new ValueError(
              `symmetria: ${label} "${keys[position]!.name}" takes one value, received an array`,
              "invalid",
              table.name,
              keys[position]!.name,
            ),
          );

          return null;
        }

        // `find({ email: { contains: "x" } })`: a key is one value.
        if (typeof value === "object" && value !== null && !node) {
          const refused = objectForScalar(
            value,
            keys[position]!.sqlType,
            binding.codecs[keys[position]!.name],
            `${label} "${keys[position]!.name}"`,
            table.name,
            keys[position]!.name,
          );

          if (refused) {
            dataError(refused);

            return null;
          }
        }

        if (value !== null && value !== undefined) {
          return value;
        }

        dataError(
          new ValueError(
            `symmetria: ${label} "${keys[position]!.name}" cannot be null or undefined`,
            "null",
            table.name,
            keys[position]!.name,
          ),
        );

        return null;
      });

      if (registry.scopes[table.name] || computedFields.get(table)?.length) {
        const columns = createScope({ [binding.alias]: binding })[
          binding.alias
        ]!;

        return freeze({
          ...initialPlan(binding),
          predicates: freeze([
            ...registry.scopePredicates(binding),
            ...keys.map((column, position) =>
              readPredicate(
                columns[column.name]!.is(values[position] as never),
              ),
            ),
          ]),
          selection: freeze(Object.values(columns).map(readColumn)),
        });
      }

      const columnNode = (column: ColumnSnapshot): ValueNode =>
        freeze({
          kind: "column",
          description: freeze({ binding, column }),
        });

      const predicates = keys.map((column, position): PredicateDescription => {
        // A key its column's codec rejects names the column.
        const outer = valueSubject([table.name, column.name]);
        let right: ValueNode;

        try {
          right = valueNode(values[position], binding.codecs[column.name]);
        } finally {
          valueSubject(outer);
        }

        return freeze({
          kind: "comparison",
          left: columnNode(column),
          operator: "=",
          right,
          ...(right.kind === "placeholder" && right.nullable
            ? { nullableParameter: true as const }
            : {}),
        });
      });
      const selection = table.columns
        .filter((column) => !column.hidden)
        .map((column): ExpressionDescription => {
          const codec = binding.codecs[column.name];

          return freeze({
            node: columnNode(column),
            outputName: column.name,
            ...(codec ? { codec } : {}),
          });
        });

      return freeze({
        ...initialPlan(binding),
        predicates: freeze(predicates),
        selection: freeze(selection),
      });
    };

    const uniqueLookup = (names: readonly string[], value: unknown) => {
      if (
        !names.length ||
        (names.length > 1 &&
          (!value ||
            typeof value !== "object" ||
            Object.keys(value).length !== names.length ||
            names.some((name) => !Object.hasOwn(value, name))))
      ) {
        throw new Error(
          `symmetria: unique lookup requires exactly these key fields: ${names.join(", ")}`,
        );
      }

      return keyLookup(
        "unique key",
        names.map(
          (name) => table.columns.find((column) => column.name === name)!,
        ),
        names.map((name) =>
          names.length === 1 ? value : (value as Record<string, unknown>)[name],
        ),
      );
    };

    const uniqueKeys = schemaTables.uniqueKeys.get(table.name)!;

    const byId = (value: unknown) => {
      const keys = primaryKeyColumns(table);

      if (!keys.length) {
        throw new Error(
          `symmetria: "${table.name}" has no primary key to look a row up by`,
        );
      }

      if (
        keys.length > 1 &&
        (!value ||
          typeof value !== "object" ||
          Object.keys(value).length !== keys.length ||
          keys.some((column) => !Object.hasOwn(value, column.name)))
      ) {
        throw new Error(
          `symmetria: the primary key of "${table.name}" takes exactly these fields: ${keys.map((column) => column.name).join(", ")}`,
        );
      }

      return keyLookup(
        "primary key",
        keys,
        keys.map((column) =>
          keys.length === 1
            ? value
            : (value as Record<string, unknown>)[column.name],
        ),
      );
    };

    /**
     * INSERT … ON CONFLICT (by) DO UPDATE: the row is inserted, or the row
     * with the same key takes the listed columns, by default every column the
     * rows carry except the key.
     */
    const upsert = (
      values: Record<string, unknown> | readonly Record<string, unknown>[],
      options: unknown,
    ) => {
      const validOptions = plainRecord(options);
      const target = validOptions ? options.by : undefined;
      if (!validOptions || target === undefined) {
        throw new Error(
          `symmetria: upsert() on "${table.name}" needs the conflict key: upsert(values, { by: "column" })`,
        );
      }

      for (const name of Object.keys(options)) {
        if (name !== "by" && name !== "update") {
          throw new Error(`symmetria: unknown upsert() option "${name}"`);
        }
      }

      const by = upsertKey(table, uniqueKeys, target);
      const keys = [
        primaryKeyColumns(table).map((column) => column.name),
        ...uniqueKeys.values(),
      ].filter((key) => key.length);

      if (
        !keys.some(
          (key) =>
            key.length === by.length && key.every((name) => by.includes(name)),
        )
      ) {
        const primary = primaryKeyColumns(table).map((column) => column.name);
        // A unique index by its name and columns, as by.<name> and onConflict() take it.
        const described = [
          ...(primary.length
            ? [primary.length > 1 ? `[${primary.join(", ")}]` : primary[0]!]
            : []),
          ...[...uniqueKeys].map(([name, columns]) =>
            columns.length === 1 && columns[0] === name
              ? name
              : `${name} [${columns.join(", ")}]`,
          ),
        ];

        throw new Error(
          `symmetria: upsert() by: ${by.map((name) => JSON.stringify(name)).join(", ")} is not the primary key or a unique key of "${table.name}"; its keys: ${described.join(", ") || "none"}`,
        );
      }

      const embedded = embeddingColumns.get(table)?.length;
      let update = options.update as readonly string[] | undefined;

      if (update === undefined) {
        // Infer the assignments from the same values the INSERT will bind.
        // A table with embeddings has already captured its rows for the model.
        const input = Array.isArray(values) ? values : [values];
        const rows = embedded
          ? input
          : input.map((row) =>
              row && typeof row === "object" && !Array.isArray(row)
                ? { ...row }
                : row,
            );
        values = Array.isArray(values) ? rows : rows[0];
        const present = (row: Record<string, unknown>) =>
          upsertFields(table, by, row);
        const first = present(rows[0] ?? {});
        const shared = new Set(first);
        let uneven: string | undefined;

        for (let i = 1; i < rows.length; i++) {
          const names = present(rows[i]!);

          uneven ??=
            names.find((name) => !shared.has(name)) ??
            (names.length < first.length
              ? first.find((name) => !names.includes(name))
              : undefined);
        }

        // A column some rows leave out would be overwritten with its default.
        if (uneven !== undefined) {
          throw new Error(
            `symmetria: upsert() rows carry different columns ("${uneven}" is not in every row); list the columns to overwrite: upsert(rows, { by, update: [...] })`,
          );
        }

        update = first;
      } else if (!Array.isArray(update)) {
        throw new Error("symmetria: upsert() update must be a list of columns");
      }

      const key = by as readonly string[];

      const conflict = (
        createMutation(
          "insert",
          root,
          values,
          executor,
          mutationOptions,
        ) as WriteBuilder
      ).onConflict(...key);

      // Nothing to overwrite: still return the row without replacing or
      // invalidating embeddings that read the conflict key.
      return !update.length && embedded
        ? conflict.doUpdate((row) =>
            Object.fromEntries(key.map((name) => [name, row[name]])),
          )
        : conflict.doUpdate(...(update.length ? update : key));
    };

    /**
     * `get({ email })`: an object names the columns of the primary key or of
     * one unique key; any other value is the primary key itself.
     */
    const resolveKey = (value: unknown): LookupKey | undefined => {
      const primary = primaryKeyColumns(table);

      if (!plainRecord(value)) {
        // byId() reports a missing or composite primary key.
        return primary.length === 1
          ? { label: "primary key", keys: primary, values: [value] }
          : undefined;
      }

      const names = Object.keys(value);
      const sameColumns = (columns: readonly string[]) =>
        columns.length > 0 &&
        columns.length === names.length &&
        columns.every((name) => names.includes(name));

      if (sameColumns(primary.map((column) => column.name))) {
        return {
          label: "primary key",
          keys: primary,
          values: primary.map((column) => value[column.name]),
        };
      }

      const unique = [...uniqueKeys.values()].find(sameColumns);

      if (!unique) {
        const keys = [
          primary.map((column) => column.name),
          ...uniqueKeys.values(),
        ].filter((key) => key.length);

        throw new Error(
          `symmetria: ${names.map((name) => JSON.stringify(name)).join(", ") || "{}"} is not the primary key or a unique key of "${table.name}"; its keys: ${keys.map((key) => (key.length > 1 ? `[${key.join(", ")}]` : key[0])).join(", ") || "none"}`,
        );
      }

      return {
        label: "unique key",
        keys: unique.map(
          (name) => table.columns.find((column) => column.name === name)!,
        ),
        values: unique.map((name) => value[name]),
      };
    };

    /**
     * `get(7)` and `find({ email })` without a shape ask for the same statement
     * every time, so it is compiled once per table and key and only the key is
     * bound afterwards. A scope, a computed field, a batch, a profiler or a key
     * that is not a plain value takes the ordinary path. A custom encoder
     * must run once at build time, never again for byId().one().
     */
    const canCompileRow = (key: LookupKey) =>
      !!executor &&
      !shapeFrame.bindings &&
      !registry.scopes[table.name] &&
      !computedFields.get(table)?.length &&
      !batchCollectors.has(executor) &&
      !profile &&
      key.values.every((item, index) => {
        const codec = root.codecs[key.keys[index]!.name];
        return (
          (!codec || writesAsBuiltIn(codec)) &&
          (typeof item === "string" ||
            typeof item === "number" ||
            typeof item === "bigint" ||
            typeof item === "boolean")
        );
      });

    const compiledRow = (
      key: LookupKey,
      read: LookupRead,
      site: CallSite | undefined,
    ): Promise<Record<string, unknown> | null> => {
      const required = read === "one";
      // first() sends LIMIT 1 and takes the row as it comes; the others send
      // LIMIT 2 and refuse a second row. A column name holds no "\0".
      const rowLimit = read === "first" ? 1 : 2;
      const name = `${rowLimit}\0${key.keys.map((column) => column.name).join("\0")}`;
      let template = lookupTemplates.get(name);

      if (!template) {
        const scope = {};
        const plan = limitedPlan(
          keyPlan(
            key.label,
            key.keys,
            key.keys.map((column, position) => {
              const codec = root.codecs[column.name];

              return createExpression({
                outputName: column.name,
                node: freeze({
                  kind: "placeholder",
                  name: String(position),
                  scope,
                  nullable: false,
                  sqlType: column.sqlType,
                  ...(codec ? { codec } : {}),
                }),
                ...(codec ? { codec } : {}),
              });
            }),
          ),
          rowLimit,
        );
        const statement = compileTemplate(plan, (node) => node);

        template = {
          plan,
          sql: statement.sql,
          slots: statement.parameters.map((parameter) => {
            const node = parameter as PlaceholderNode | null;

            return node && typeof node === "object" && node.scope === scope
              ? { position: Number(node.name), codec: node.codec }
              : { value: parameter };
          }),
        };
        lookupTemplates.set(name, template);
      }

      const { plan, sql, slots } = template;
      let parameters: unknown[];

      try {
        parameters = throwDataErrors(() =>
          slots.map((slot) => {
            if (!("position" in slot)) {
              return cloneParameter(slot.value);
            }

            // A key its column's codec rejects names the column.
            const outer = valueSubject([
              table.name,
              key.keys[slot.position]!.name,
            ]);

            try {
              return cloneParameter(
                encodeValue(key.values[slot.position], slot.codec),
              );
            } finally {
              valueSubject(outer);
            }
          }),
        );
      } catch (error) {
        throw readFailure(error, site);
      }

      return executeCompiled(plan, { sql, parameters }, executor, 0, site).then(
        ({ rows }) => {
          if (
            read !== "first" &&
            (rows.length > 1 || (required && !rows.length))
          ) {
            throw readFailure(rowCountError(plan, rows.length, required), site);
          }

          return rows[0] ?? null;
        },
      );
    };

    /**
     * `get()` and `find()`: a read that starts when it is awaited, as a
     * query does. A shape is applied now, as a query's is; a malformed key
     * or a shape that throws rejects like any other failure of the read.
     */
    const keyedRow = (
      value: unknown,
      shape: ShapeCallback | undefined,
      required: boolean,
    ): Promise<Record<string, unknown> | null> => {
      let lookup: LookupQuery;

      try {
        // Read the key once, before the caller can reuse it. Only immutable
        // values can wait for the compiled lookup to bind them at execution.
        const key = resolveKey(value);
        if (shape === undefined && key && canCompileRow(key)) {
          // Where get() or find() was called, for the stack of a failure.
          const site = callSite();

          return deferredRead(
            () => compiledRow(key, required ? "one" : "maybeOne", site),
            executor,
          );
        }
        // The lookup is a step of this read, whose terminal below records
        // where the read was asked for.
        lookup = withoutCallSite(() => {
          const keyed = (
            key ? keyLookup(key.label, key.keys, key.values) : byId(value)
          ) as LookupQuery;

          return shape === undefined ? keyed : keyed(shape);
        });
      } catch (error) {
        return deferredRead(() => Promise.reject(error), executor);
      }

      return required ? lookup.one() : lookup.maybeOne();
    };

    const members: TableMembers = {
      shape: (callback: ShapeCallback) => {
        if (typeof callback !== "function") {
          throw new Error("symmetria: shape() requires a synchronous callback");
        }

        return freeze(
          Object.assign(
            (columns: RuntimeScope[string], tools: unknown) =>
              callback(columns, tools as Parameters<ShapeCallback>[1]),
            { [SHAPE_SOURCE]: table },
          ),
        );
      },
      by: freeze(
        Object.fromEntries(
          [...uniqueKeys].map(([name, columns]) => [
            name,
            (value: unknown) => uniqueLookup(columns, value),
          ]),
        ),
      ),
      byId,
      get: (value: unknown, shape?: ShapeCallback) =>
        keyedRow(value, shape, true),
      find: (value: unknown, shape?: ShapeCallback) =>
        keyedRow(value, shape, false),
      insert: (
        values: Record<string, unknown> | readonly Record<string, unknown>[],
      ) => createMutation("insert", root, values, executor, mutationOptions),
      upsert,
      update: (
        values:
          | Record<string, unknown>
          | ((row: RuntimeScope[string]) => Record<string, unknown>),
        options?: unknown,
      ) =>
        restricted(
          "update",
          createMutation("update", root, values, executor, mutationOptions),
          options,
        ),
      delete: (options?: unknown) =>
        restricted(
          "delete",
          createMutation("delete", root, {}, executor, mutationOptions),
          options,
        ),
    };

    // The table is a query of its own rows with these members as its own,
    // enumerable ones, made in one step.
    return createQuery(
      bound,
      rootPlan,
      true,
      true,
      queryPrototype,
      false,
      undefined,
      undefined,
      extend ? extend(members) : members,
    );
  };

  const handles = new Map<string, object>();

  return {
    table: (tableName, extend) => {
      let handle = handles.get(tableName);

      if (!handle) {
        handle = createTable(registry.tablesByName.get(tableName)!, extend);
        handles.set(tableName, handle);
      }

      return handle;
    },
    checkScope: (tableName) => {
      const { root, plan } = rootOf(tableName);

      // A callback that already admits every row fails `$scope()` itself.
      restrictingScope((plan.predicates[0] as ScopePredicate).predicate, root);
    },
  };
};

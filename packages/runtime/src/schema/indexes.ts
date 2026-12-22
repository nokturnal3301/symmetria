/**
 * Index definitions: declaration, snapshot shape and CREATE INDEX generation including $createIndexes.
 */
import { codecFor, codecMap, type SchemaCodecs } from "../query/codecs";
import { quoteIdentifier } from "../query/compile";
import { ddlExpressions } from "./ddl-expressions";
import {
  ORDERING_EXPRESSION,
  isPredicate,
  readColumn,
  readPredicate,
  type Ordering,
  type Predicate,
  type PredicateDescription,
  type SelectedColumn,
  type ValueNode,
} from "../query/expressions";
import { objectName } from "./naming";
import {
  createScope,
  type RuntimeScope,
  type ScopedColumn,
} from "../query/select";
import type { ColumnTable } from "../query/select/types";
import type {
  CompiledQuery,
  QueryExecutor,
  TableBinding,
} from "../query/plan/types";
import {
  primaryKeyColumns,
  sqlKey,
  type ColumnSnapshot,
  type SchemaSnapshot,
  type TableSnapshot,
} from "./assembly";

const INDEX_DEFINITION = Symbol("symmetria.index");
const OPERATOR_CLASS = Symbol("symmetria.index.opclass");
export type IndexMethod =
  | "btree"
  | "hash"
  | "gin"
  | "gist"
  | "spgist"
  | "brin"
  | "hnsw"
  | "ivfflat"
  | "bm25";
export const INDEX_METHODS: readonly IndexMethod[] = Object.freeze([
  "btree",
  "hash",
  "gin",
  "gist",
  "spgist",
  "brin",
  "hnsw",
  "ivfflat",
  "bm25",
]);
/** Methods that index exactly one column without ordering or INCLUDE (pgvector). */
const VECTOR_METHODS: readonly IndexMethod[] = Object.freeze([
  "hnsw",
  "ivfflat",
]);
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** An index key with an operator class: `operatorClass(posts.embedding, "vector_cosine_ops")`. */
export interface OperatorClassKey<Name extends string = string> {
  readonly [OPERATOR_CLASS]: {
    readonly key: SelectedColumn | Ordering;
    readonly name: string;
    readonly column: Name;
  };
}
type IndexKey = SelectedColumn | Ordering | OperatorClassKey;
export type IndexStorageOptions = Readonly<Record<string, string | number>>;

/**
 * A condition in a CHECK constraint or partial-index WHERE clause: a predicate such
 * as `price.above(0)`, or a boolean expression such as ``sql<boolean>`${price} > 0` ``,
 * which is written as it is rather than compared with `= true`.
 */
export type SchemaCondition = Predicate | SelectedColumn<boolean | null>;

/** A schema condition as SQL: predicates through `predicateSQL`, boolean expressions as their own SQL. */
export type ConditionDescription =
  | { readonly kind: "predicate"; readonly predicate: PredicateDescription }
  | { readonly kind: "expression"; readonly node: ValueNode };

export const readCondition = (
  condition: SchemaCondition,
): ConditionDescription =>
  isPredicate(condition)
    ? { kind: "predicate", predicate: readPredicate(condition) }
    : { kind: "expression", node: readColumn(condition).node };

export const conditionSQL = (
  condition: ConditionDescription,
  expressions: ReturnType<typeof ddlExpressions>,
): string =>
  condition.kind === "predicate"
    ? expressions.predicateSQL(condition.predicate)
    : expressions.valueSQL(condition.node);

type IndexDescription = {
  readonly keys: readonly IndexKey[];
  readonly unique: boolean;
  readonly method: IndexMethod;
  readonly include: readonly SelectedColumn[];
  readonly where?: ConditionDescription;
  readonly with?: IndexStorageOptions;
  /** The column that stores the single key's expression; the index is on the column. */
  readonly stored?: string;
};

/**
 * An index on an expression that a generated column keeps: the column stores
 * what the expression computes, so a query reads it instead of computing it
 * again for every row. For `search()`; not part of the public API.
 * @internal
 */
export const storedIndex = (
  definition: IndexDefinition,
  column: string,
): IndexDefinition =>
  defineIndex({ ...definition[INDEX_DEFINITION], stored: column });

/** Attaches a PostgreSQL operator class to an index key (`text_pattern_ops`, `vector_cosine_ops`, ...). */
export const operatorClass = <Key extends SelectedColumn | Ordering>(
  key: Key,
  name: string,
): OperatorClassKey<
  Key extends ScopedColumn & SelectedColumn<unknown, infer Name> ? Name : never
> => {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`symmetria: invalid operator class "${name}"`);
  }

  return Object.freeze({
    [OPERATOR_CLASS]: Object.freeze({ key, name }),
  }) as never;
};

/** `WITH (m = 16, ef_construction = 64)` storage parameters, validated as identifiers and scalars. */
const storageOptions = (
  options: Record<string, string | number>,
): IndexStorageOptions => {
  const entries = Object.entries(options).filter(
    ([, value]) => value !== undefined,
  );

  if (!entries.length) {
    throw new Error("symmetria: with() requires at least one storage option");
  }

  for (const [name, value] of entries) {
    if (!IDENTIFIER.test(name)) {
      throw new Error(`symmetria: invalid index storage option "${name}"`);
    }

    if (
      !(
        (typeof value === "number" && Number.isFinite(value)) ||
        (typeof value === "string" && value.length && !/[\0']/.test(value))
      )
    ) {
      throw new Error(
        `symmetria: index storage option "${name}" must be a finite number or a plain string`,
      );
    }
  }

  return Object.freeze(
    Object.fromEntries(
      entries.sort(([left], [right]) => (left < right ? -1 : 1)),
    ),
  );
};
declare const INDEX_TYPES: unique symbol;

export interface IndexDefinition<
  ColumnNames extends string = string,
  Unique extends boolean = boolean,
  Complete extends boolean = boolean,
  /** The table of the keys, where a schema-level callback names it. */
  Table extends string = string,
> {
  readonly [INDEX_TYPES]: {
    columns: ColumnNames;
    unique: Unique;
    complete: Complete;
    table: Table;
  };
  readonly [INDEX_DEFINITION]: IndexDescription;
  /**
   * A unique index. Over a table's columns it is also a key of the table,
   * for `find()`, `by.<name>()`, `upsert` and `onConflict`.
   */
  readonly unique: IndexDefinition<ColumnNames, true, Complete, Table>;
  /**
   * The index method when it is not a B-tree: `"gin"`, `"gist"`, `"hash"`,
   * `"brin"`, `"hnsw"`, … .
   */
  readonly using: (
    method: IndexMethod,
  ) => IndexDefinition<ColumnNames, Unique, Complete, Table>;
  /**
   * Columns stored in the index beside its keys (`INCLUDE`), so that a query
   * reading only them does not visit the table.
   */
  readonly include: (
    first: SelectedColumn,
    ...columns: SelectedColumn[]
  ) => IndexDefinition<ColumnNames, Unique, Complete, Table>;
  /**
   * A partial index: a predicate, or a boolean expression such as ``sql<boolean>`${posts.deletedAt} IS NULL` ``.
   *
   * @example
   * table({ id: int.auto, views: bigint }).indexes(({ views }) => ({
   *   viewed: index(views).where(views.above(0)),
   * }));
   */
  readonly where: (
    condition: SchemaCondition,
  ) => IndexDefinition<ColumnNames, Unique, false, Table>;
  /** Storage parameters: `index(...).using("hnsw").with({ m: 16, ef_construction: 64 })`. */
  readonly with: (
    options: Record<string, string | number>,
  ) => IndexDefinition<ColumnNames, Unique, Complete, Table>;
}
export type IndexSnapshot = {
  readonly name: string;
  readonly sqlName: string;
  readonly unique: boolean;
  readonly method: IndexMethod;
  readonly keys: readonly string[];
  readonly include: readonly string[];
  readonly where?: string;
  /** Operator class per key; absent when every key uses the default class. */
  readonly opclasses?: readonly (string | null)[];
  /** Storage parameters; absent when none are set. */
  readonly with?: IndexStorageOptions;
};
export type CreateIndexesOptions = {
  /**
   * `CREATE INDEX CONCURRENTLY`: no lock that blocks writes; not inside a
   * transaction.
   */
  readonly concurrently?: boolean;
  /** `IF NOT EXISTS`: an index that is already there is left alone. */
  readonly ifNotExists?: boolean;
};
export type IndexQuery = {
  readonly toSQL: () => CompiledQuery[];
  readonly execute: () => Promise<void>;
};

const defineIndex = (description: IndexDescription): IndexDefinition => {
  const result = {
    [INDEX_DEFINITION]: Object.freeze(description),
    using: (method: IndexMethod) => {
      if (!INDEX_METHODS.includes(method)) {
        throw new Error(`symmetria: unsupported index method "${method}"`);
      }

      return defineIndex({ ...description, method });
    },
    with: (options: Record<string, string | number>) =>
      defineIndex({ ...description, with: storageOptions(options) }),
    include: (first: SelectedColumn, ...columns: SelectedColumn[]) =>
      defineIndex({
        ...description,
        include: Object.freeze([first, ...columns]),
      }),
    where: (condition: SchemaCondition) =>
      defineIndex({ ...description, where: readCondition(condition) }),
  };
  Object.defineProperty(result, "unique", {
    get: () => defineIndex({ ...description, unique: true }),
  });

  return Object.freeze(result) as IndexDefinition;
};

/** Names come from the keys returned by an indexes callback. */
type KeyName<Key> =
  Key extends OperatorClassKey<infer Name>
    ? Name
    : Key extends ScopedColumn & SelectedColumn<unknown, infer Name>
      ? Name
      : Key extends Ordering<infer Name>
        ? // An ordering of an expression names no column.
          string extends Name
          ? never
          : Name
        : never;

/** Whether every key is a column: an expression among them leaves no key of columns. */
type ColumnKeys<Keys> = Keys extends readonly [infer First, ...infer Rest]
  ? [KeyName<First>] extends [never]
    ? false
    : ColumnKeys<Rest>
  : true;

/**
 * An index over the given keys, declared in a table's `.indexes()`: columns,
 * `column.descending`, or expressions. `.unique`, `.where()`, `.using()`
 * and `.include()` follow it. It is named by its key in the callback's
 * result.
 *
 * @example
 * table({ id: int.auto, title: text, createdAt: timestamptz.now }).indexes(({ title, createdAt }) => ({
 *   feed: index(createdAt.descending, title),
 *   slug: index(title.toLowerCase()).unique,
 * }));
 */
export const index = <const Keys extends readonly [IndexKey, ...IndexKey[]]>(
  ...[first, ...keys]: Keys
): IndexDefinition<
  KeyName<Keys[number]>,
  false,
  ColumnKeys<Keys>,
  ColumnTable<Keys[number]>
> => {
  if (!first) {
    throw new Error("symmetria: an index requires at least one key");
  }

  return defineIndex({
    keys: Object.freeze([first, ...keys]),
    unique: false,
    method: "btree",
    include: Object.freeze([]),
  }) as IndexDefinition<
    KeyName<Keys[number]>,
    false,
    ColumnKeys<Keys>,
    ColumnTable<Keys[number]>
  >;
};

/** An index key that is a column by itself, in either direction. */
const COLUMN_KEY =
  /^("(?:[^"]|"")+")(?:\s+(?:ASC|DESC))?(?:\s+NULLS\s+(?:FIRST|LAST))?$/;

/**
 * The column whose lookups an index serves, quoted as its key is: the first
 * key of a btree index over every row, when that key is the column itself
 * under its default operator class, ascending or descending. Any lookup by
 * that column alone can use such an index, whatever keys follow. A partial
 * index holds only some rows, an expression or a named operator class
 * compares something else, and no other method serves all a btree does (a
 * hash index answers equality, but neither ranges nor an order).
 */
export const leadingColumn = (
  definition: Pick<IndexSnapshot, "method" | "keys" | "where" | "opclasses">,
): string | undefined =>
  definition.method === "btree" &&
  definition.where === undefined &&
  !definition.opclasses?.[0]
    ? COLUMN_KEY.exec(definition.keys[0] ?? "")?.[1]
    : undefined;

/**
 * Whether lookups by a column already have an index: the table's primary key
 * starts with it, it is unique, or a declared index leads with it (see
 * leadingColumn). The one rule behind every index a reference would get by
 * itself: a junction's first key (its primary key starts there), a reference
 * that is the key or unique, and a reference a declared index starts with.
 */
export const lookupIndexed = (
  table: TableSnapshot,
  column: ColumnSnapshot,
): boolean =>
  column.unique ||
  primaryKeyColumns(table)[0] === column ||
  (table.indexes ?? []).some(
    (definition) =>
      leadingColumn(definition) === quoteIdentifier(column.sqlName),
  );

/**
 * What the applyIndexes() calls of one schema share: built once, where every
 * call used to walk all tables again (quadratic in their number).
 */
type IndexRegistry = {
  /** SQL names of every table and index: relations of a schema share names. */
  readonly names: Set<string>;
  readonly tables: Map<string, TableSnapshot>;
  /** Names of the indexes references got by themselves (see referenceIndexes). */
  readonly replaceable: Set<string>;
};

const registries = new WeakMap<SchemaSnapshot, IndexRegistry>();

/**
 * The indexes references got by themselves. A declared index that serves the
 * same lookups takes the place of one: a schema declares its indexes after
 * its tables are assembled, so the automatic index is there first.
 */
const referenceIndexes = new WeakSet<IndexSnapshot>();

const registryOf = (snapshot: SchemaSnapshot): IndexRegistry => {
  const known = registries.get(snapshot);

  if (known && known.tables.size === snapshot.tables.length) {
    return known;
  }

  const registry: IndexRegistry = {
    names: new Set(
      snapshot.tables.flatMap((table) => [
        table.sqlName,
        ...(table.indexes ?? []).map((definition) => definition.sqlName),
      ]),
    ),
    tables: new Map(snapshot.tables.map((table) => [table.name, table])),
    replaceable: new Set(
      snapshot.tables.flatMap((table) =>
        (table.indexes ?? [])
          .filter((definition) => referenceIndexes.has(definition))
          .map((definition) => definition.sqlName),
      ),
    ),
  };
  registries.set(snapshot, registry);

  return registry;
};

/**
 * Adds the indexes a callback returns to the snapshot. Schema-level keys are exact
 * SQL names; a table's keys derive `<table>_<key>_idx`, and automatic indexes
 * (`columnIndexes`) are keyed by column and named after its SQL name. Derived
 * names over 63 bytes are shortened with a hash, as constraint names are.
 *
 * The automatic index of a junction's second key holds both keys, second
 * first, and is named after both (`<table>_<second>_<first>_idx`): the primary
 * key serves reads from the first side, this one the same reads from the
 * other (the links of one row in key order, their count from the index alone).
 *
 * A declared index that leads with a reference's column (see leadingColumn)
 * removes the index that reference got by itself, also under its name.
 */
export const applyIndexes = (
  snapshot: SchemaSnapshot,
  codecs: SchemaCodecs,
  callback: (scope: RuntimeScope) => Record<string, IndexDefinition>,
  tableName?: string,
  columnIndexes = false,
): void => {
  const registry = registryOf(snapshot);
  const { names } = registry;
  const bound =
    tableName === undefined
      ? snapshot.tables
      : registry.tables.has(tableName)
        ? [registry.tables.get(tableName)!]
        : [];
  const bindings: Record<string, TableBinding> = Object.fromEntries(
    bound.map((table) => [
      table.name,
      Object.freeze({
        table,
        alias: table.name,
        codecs: Object.freeze(
          codecMap(
            Object.fromEntries(
              table.columns.flatMap((column) => {
                const codec =
                  codecs[table.name]?.[column.name] ?? codecFor(column.sqlType);

                return codec ? [[column.name, codec]] : [];
              }),
            ),
          ),
        ),
      }),
    ]),
  );
  const scope = createScope(bindings);
  const definitions = callback(scope);

  for (const [name, definition] of Object.entries(definitions)) {
    if (!definition || !(INDEX_DEFINITION in definition)) {
      throw new Error(`symmetria: "${name}" is not an index definition`);
    }

    quoteIdentifier(name);
    const table =
      tableName === undefined ? undefined : bindings[tableName]!.table;
    // The column an automatic index is for.
    const indexed =
      table && columnIndexes
        ? table.columns.find((candidate) => candidate.name === name)!
        : undefined;
    const [firstKey, secondKey] =
      table?.junction && indexed?.references ? primaryKeyColumns(table) : [];
    // A junction's second key: its index holds the first key as well.
    const reverse = indexed && indexed === secondKey ? firstKey : undefined;
    const sqlName = !table
      ? sqlKey(name, snapshot.casing)
      : indexed
        ? objectName(
            table.sqlName,
            indexed.sqlName,
            ...(reverse ? [reverse.sqlName] : []),
            "idx",
          )
        : objectName(table.sqlName, sqlKey(name, snapshot.casing), "idx");
    quoteIdentifier(sqlName);

    // The name of an index a reference got by itself is free again when this
    // index takes its place, which is known once its keys are.
    if (names.has(sqlName) && !registry.replaceable.has(sqlName)) {
      throw new Error(`symmetria: duplicate SQL index name "${sqlName}"`);
    }

    const description: IndexDescription = reverse
      ? {
          ...definition[INDEX_DEFINITION],
          keys: Object.freeze([
            ...definition[INDEX_DEFINITION].keys,
            scope[table!.name]![reverse.name]!,
          ]),
        }
      : definition[INDEX_DEFINITION];
    let owner: TableBinding | undefined;

    const columnSql = (node: ValueNode): string => {
      if (node.kind !== "column") {
        throw new Error("symmetria: INCLUDE requires plain columns");
      }

      const { binding, column } = node.description;

      if (bindings[binding.alias] !== binding) {
        throw new Error(
          "symmetria: index columns must come from the indexes callback",
        );
      }

      if (owner && owner !== binding) {
        throw new Error("symmetria: an index can reference only one table");
      }

      owner = binding;

      return quoteIdentifier(column.sqlName);
    };

    const expressions = ddlExpressions(columnSql, { index: true });
    const valueSql = expressions.valueSQL;

    if (description.unique && description.method !== "btree") {
      throw new Error("symmetria: unique indexes require btree");
    }

    if (
      ["hash", "spgist"].includes(description.method) &&
      description.keys.length !== 1
    ) {
      throw new Error(
        `symmetria: ${description.method} indexes require one key`,
      );
    }

    if (
      description.include.length &&
      !["btree", "gist", "spgist"].includes(description.method)
    ) {
      throw new Error(
        `symmetria: ${description.method} does not support INCLUDE`,
      );
    }

    if (
      VECTOR_METHODS.includes(description.method) &&
      description.keys.length !== 1
    ) {
      throw new Error(
        `symmetria: ${description.method} indexes require one key`,
      );
    }

    const keyColumns = new Set<string>();
    const opclasses: (string | null)[] = [];
    const keys = description.keys.map((entry) => {
      const operatorClassKey =
        entry && OPERATOR_CLASS in entry ? entry[OPERATOR_CLASS] : undefined;
      const key = operatorClassKey?.key ?? (entry as SelectedColumn | Ordering);
      opclasses.push(operatorClassKey?.name ?? null);
      const ordering =
        key && ORDERING_EXPRESSION in key
          ? key[ORDERING_EXPRESSION]
          : undefined;
      const expression =
        ordering?.expression ?? readColumn(key as SelectedColumn);

      if (ordering && description.method !== "btree") {
        throw new Error("symmetria: ordered index keys require btree");
      }

      const expressionSql = valueSql(expression.node);

      if (expression.node.kind === "column") {
        keyColumns.add(expressionSql);
      }

      return `${expression.node.kind === "column" ? expressionSql : `(${expressionSql})`}${ordering ? ` ${ordering.direction}${ordering.nulls ? ` NULLS ${ordering.nulls}` : ""}` : ""}`;
    });

    if (!owner) {
      throw new Error("symmetria: index keys must reference a table column");
    }

    if (description.stored) {
      const column = owner.table.columns.find(
        (candidate) => candidate.name === description.stored,
      )!;

      // The key is `(expression)`; the column stores it and takes its place.
      column.generated = keys[0]!.slice(1, -1);
      keys[0] = quoteIdentifier(column.sqlName);
    }

    const include = description.include.map((column) =>
      columnSql(readColumn(column).node),
    );

    if (
      new Set(include).size !== include.length ||
      include.some((column) => keyColumns.has(column))
    ) {
      throw new Error("symmetria: duplicate INCLUDE column or key");
    }

    const where = description.where
      ? conditionSQL(description.where, expressions)
      : undefined;
    const indexSnapshot: IndexSnapshot = Object.freeze({
      name,
      sqlName,
      unique: description.unique,
      method: description.method,
      keys: Object.freeze(keys),
      include: Object.freeze(include),
      ...(where === undefined ? {} : { where }),
      ...(opclasses.some(Boolean)
        ? { opclasses: Object.freeze(opclasses) }
        : {}),
      ...(description.with ? { with: description.with } : {}),
    });
    const leading = columnIndexes ? undefined : leadingColumn(indexSnapshot);
    // What the table keeps: not the index a reference got by itself, when
    // this declared one serves the same lookups.
    const kept = (owner.table.indexes ?? []).filter((existing) => {
      if (
        leading === undefined ||
        existing.keys[0] !== leading ||
        !referenceIndexes.has(existing)
      ) {
        return true;
      }

      names.delete(existing.sqlName);
      registry.replaceable.delete(existing.sqlName);

      return false;
    });

    if (names.has(sqlName)) {
      throw new Error(`symmetria: duplicate SQL index name "${sqlName}"`);
    }

    names.add(sqlName);

    if (indexed?.references) {
      referenceIndexes.add(indexSnapshot);
      registry.replaceable.add(sqlName);
    }

    owner.table.indexes = Object.freeze([...kept, indexSnapshot]);
  }
};

/** A snapshot key with its operator class inserted before any trailing ordering. */
export const indexKeySQL = (key: string, opclass: string | null): string => {
  if (!opclass) {
    return key;
  }

  const ordering = /(?:\s+(?:ASC|DESC))?(?:\s+NULLS\s+(?:FIRST|LAST))?$/.exec(
    key,
  )!;

  return `${key.slice(0, ordering.index)} ${opclass}${key.slice(ordering.index)}`;
};

/** The `(key opclass, ...)`, `INCLUDE`, `WITH` and `WHERE` clauses shared by every CREATE INDEX renderer. */
export const indexClausesSQL = (definition: IndexSnapshot): string =>
  `(${definition.keys.map((key, position) => indexKeySQL(key, definition.opclasses?.[position] ?? null)).join(", ")})${definition.include.length ? ` INCLUDE (${definition.include.join(", ")})` : ""}${
    definition.with
      ? ` WITH (${Object.entries(definition.with)
          .map(
            ([name, value]) =>
              // Text with a backslash as an escape string, which reads the
              // same with standard_conforming_strings off.
              `${name} = ${typeof value === "number" ? value : value.includes("\\") ? `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'` : `'${value.replaceAll("'", "''")}'`}`,
          )
          .join(", ")})`
      : ""
  }${definition.where === undefined ? "" : ` WHERE ${definition.where}`}`;

/**
 * The `CREATE INDEX` statements of a schema's declared indexes, from its
 * snapshot: what `db.$createIndexes().toSQL()` returns.
 *
 * @example
 * createIndexesSQL(appSchema.$snapshot(), { ifNotExists: true });
 */
export const createIndexesSQL = (
  snapshot: SchemaSnapshot,
  options: CreateIndexesOptions = {},
): CompiledQuery[] =>
  snapshot.tables.flatMap((table) =>
    (table.indexes ?? []).map((definition) => ({
      sql: `CREATE ${definition.unique ? "UNIQUE " : ""}INDEX ${options.concurrently ? "CONCURRENTLY " : ""}${options.ifNotExists ? "IF NOT EXISTS " : ""}${quoteIdentifier(definition.sqlName)} ON ${quoteIdentifier(table.sqlName)} USING ${definition.method} ${indexClausesSQL(definition)}`,
      parameters: [],
    })),
  );

export const createIndexQuery = (
  snapshot: SchemaSnapshot,
  executor: QueryExecutor | undefined,
  options: CreateIndexesOptions = {},
  transaction = false,
): IndexQuery => {
  if (transaction && options.concurrently) {
    throw new Error(
      "symmetria: CREATE INDEX CONCURRENTLY cannot run inside a transaction",
    );
  }

  const settings = Object.freeze({ ...options });

  return Object.freeze({
    toSQL: () => createIndexesSQL(snapshot, settings),
    execute: async () => {
      if (!executor) {
        throw new Error(
          "symmetria: configure a driver or executor before creating indexes",
        );
      }

      for (const query of createIndexesSQL(snapshot, settings)) {
        await executor(query);
      }
    },
  });
};

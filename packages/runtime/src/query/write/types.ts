/**
 * The types of writes: what insert(), update(), delete() and upsert() accept
 * and what each builder resolves to.
 */
import type { DeferredError } from "../codecs/deferred";
import type {
  Condition,
  PredicateDescription,
  SelectedColumn,
} from "../expressions";
import type { COLUMN_TRAITS } from "../expressions/nodes";
import type {
  Awaitable,
  CompiledQuery,
  DEFAULT_VALUE,
  QueryExecutor,
  SelectPlan,
} from "../plan/types";
import type {
  Columns,
  Projection,
  ProjectionRow,
  RuntimeScope,
} from "../select";
import type { Preparable, PreparedQuery } from "../select/prepared";
import type { ReturningTools, ReusableShape } from "../select/projections";
import type { EqualityFilter, PredicateList } from "../select/types";
import type { Inherited, Omissible } from "../../schema/infer";

/**
 * An expression that stores what a column takes: a jsonb(schema) column or
 * prepared parameter holds the schema's input, though it reads as the output.
 */
type StoredColumn<Stored> = SelectedColumn & {
  readonly [COLUMN_TRAITS]: { readonly stored: Stored };
};
/** Optional write fields accept `undefined` as "omitted", even under exactOptionalPropertyTypes. */
type InputValues<Insert extends Record<string, unknown>> = {
  [ColumnName in keyof Insert]:
    | Insert[ColumnName]
    | SelectedColumn<Exclude<Insert[ColumnName], undefined>>
    | StoredColumn<Exclude<Insert[ColumnName], undefined>>
    | (Omissible<Insert, ColumnName> extends true
        ? typeof DEFAULT_VALUE | undefined
        : never);
};
/** The `update()` / `doUpdate()` input: every field optional, SQL expressions and `defaultValue` allowed. */
export type UpdateValues<Insert extends Record<string, unknown>> = {
  [ColumnName in keyof Insert]?:
    | Exclude<Insert[ColumnName], undefined>
    | SelectedColumn<Exclude<Insert[ColumnName], undefined>>
    | StoredColumn<Exclude<Insert[ColumnName], undefined>>
    | (Omissible<Insert, ColumnName> extends true
        ? typeof DEFAULT_VALUE
        : never)
    | Inherited<ColumnName>
    | undefined;
};
type WritableColumnNames<Insert> = {
  [Name in keyof Insert & string]: [Exclude<Insert[Name], undefined>] extends [
    never,
  ]
    ? never
    : Name;
}[keyof Insert & string];

/** The column names of a row type: its string keys. */
type ColumnNames<Row extends Record<string, unknown>> = keyof Columns<Row> &
  string;
/**
 * The options form of `.where()`: a callback, conditions, or an object of
 * equalities (`{ id: 1 }`), which must name at least one column. A boolean
 * column is a condition by itself (`where: ({ archived }) => archived`).
 */
export type WriteOptions<WhereScope> = {
  /**
   * The rows to write: a callback, a list of conditions or an object of
   * equalities. A filter that names no row to spare is refused.
   *
   * @example
   * db.posts.delete({ where: { state: "draft", editorId: null } }); // => "posts"."editor_id" IS NULL)
   */
  readonly where?:
    | Condition
    | PredicateList
    | EqualityFilter<WhereScope>
    | ((
        scope: WhereScope,
      ) => Condition | PredicateList | EqualityFilter<WhereScope>)
    | undefined;
};
/** `upsert()`: the conflict key and, optionally, the columns an existing row takes. */
export type UpsertOptions<
  Row extends Record<string, unknown>,
  Insert,
  KeyNames extends string = never,
  /** The columns of the primary key and the unique keys. */
  KeyColumns extends string = ColumnNames<Row>,
> = {
  /**
   * The primary key or a unique key: one column, all columns of a composite
   * key, or the key's name (`by.<name>`).
   */
  readonly by: KeyColumns | KeyNames | readonly [KeyColumns, ...KeyColumns[]];
  /**
   * Columns to overwrite on conflict; by default every column the rows carry except the key.
   *
   * @example
   * db.users.upsert([{ email: "ada@x.io", name: "Ada", active: true }], { by: "email", update: ["active"] });
   */
  readonly update?: readonly WritableColumnNames<Insert>[] | undefined;
};

/** Runs several statements atomically: a transaction, or a savepoint inside one. */
export type AtomicRunner = <Result>(
  run: (executor: QueryExecutor) => Promise<Result>,
) => Promise<Result>;

/** Hooks a table's query machinery hands to its mutations: $scope() filters and relation-path contexts. */
export type MutationOptions = {
  readonly atomic?: AtomicRunner;
  /**
   * The rows an UPDATE or DELETE may reach, evaluated each time a write is
   * built: the `$scope()` predicates, plus a lookup's key. Its `$scope()`
   * predicates are also checked against every row an INSERT or UPDATE writes.
   */
  readonly scope?: () => readonly PredicateDescription[];
  readonly context?: (plan: SelectPlan) => {
    readonly plan: SelectPlan;
    readonly scope: () => RuntimeScope;
  };
  /** A data error of the lookup the write starts from. */
  readonly failure?: DeferredError;
};

type FlatInsert<
  Insert extends Record<string, unknown>,
  RelationNames extends string,
> = InputValues<Insert> & {
  [Name in RelationNames]?: Inherited<Name> | undefined;
};

/** `insert(object)` resolves to one row, `insert(array)` to an array; DO NOTHING may skip the row. */
type MutationResult<
  Selection extends Projection | undefined,
  Single extends boolean,
  Optional extends boolean = false,
> = Selection extends Projection
  ? Single extends true
    ? ProjectionRow<Selection> | (Optional extends true ? null : never)
    : ProjectionRow<Selection>[]
  : { affectedRows: number };

export type NestedInsertQuery<
  Row extends Record<string, unknown>,
  TableName extends string,
  Single extends boolean,
  Selection extends Projection | undefined = undefined,
> = {
  /**
   * What the insert resolves to in place of `{ affectedRows }`: the inserted
   * row, some of its columns, or the fields a callback selects.
   */
  readonly returning: {
    /** The whole inserted row. */
    (): NestedInsertQuery<Row, TableName, Single, Columns<Row>>;
    /** The named columns of the inserted row. Not `returning({ id: true })`. */
    <const Names extends readonly [ColumnNames<Row>, ...ColumnNames<Row>[]]>(
      ...columns: Names
    ): NestedInsertQuery<
      Row,
      TableName,
      Single,
      Pick<Columns<Row>, Names[number]>
    >;
    /**
     * The fields a callback returns from the inserted row, or a reusable shape.
     */
    <const NextSelection extends Projection>(
      selector:
        | ((row: Columns<Row>, tools: ReturningTools) => NextSelection)
        | ReusableShape<TableName, NextSelection>,
    ): NestedInsertQuery<Row, TableName, Single, NextSelection>;
  };
  readonly execute: () => Promise<MutationResult<Selection, Single>>;
} & Awaitable<MutationResult<Selection, Single>>;
export type Mutation<
  Row extends Record<string, unknown>,
  Insert extends Record<string, unknown>,
  TableName extends string,
  Kind extends "insert" | "update" | "delete",
  Selection extends Projection | undefined = undefined,
  Single extends boolean = false,
  Optional extends boolean = false,
  WhereScope = Columns<Row>,
  /** Names of the table's unique keys, which onConflict() takes as well as columns. */
  KeyNames extends string = never,
  /** The columns of the primary key and the unique keys, which onConflict() takes. */
  KeyColumns extends string = keyof Row & string,
> = Preparable<MutationResult<Selection, Single, Optional>, "mutation"> & {
  /**
   * The write compiled once, to run many times. For values that change
   * between runs use the `prepare()` function, which takes parameters.
   */
  readonly prepare: () => PreparedQuery<
    MutationResult<Selection, Single, Optional>,
    Record<never, never>,
    "mutation"
  >;
  /**
   * What the write resolves to in place of `{ affectedRows }`: the written
   * rows, some of their columns, or the fields a callback selects.
   */
  readonly returning: {
    /**
     * The whole written row: one object for `insert(object)`, an array for
     * `insert(array)`, `update()` and `delete()`.
     *
     * @example
     * const removed = await db.posts.delete({ where: { state: "draft" } }).returning();
     */
    (): Mutation<
      Row,
      Insert,
      TableName,
      Kind,
      Columns<Row>,
      Single,
      Optional,
      WhereScope,
      KeyNames,
      KeyColumns
    >;
    /**
     * The named columns of each written row. Not `returning({ id: true })`.
     *
     * @example
     * const { id } = await db.users.insert({ email: "ada@x.io", name: "Ada" }).returning("id");
     */
    <const Names extends readonly [ColumnNames<Row>, ...ColumnNames<Row>[]]>(
      ...columns: Names
    ): Mutation<
      Row,
      Insert,
      TableName,
      Kind,
      Pick<Columns<Row>, Names[number]>,
      Single,
      Optional,
      WhereScope,
      KeyNames,
      KeyColumns
    >;
    /**
     * The fields a callback returns from each written row, or a reusable
     * shape of the table. Relations and aggregates are not available here.
     *
     * @example
     * const changed = await db.posts
     *   .update({ state: "published" }, { where: { state: "draft" } })
     *   .returning(({ id, title }) => ({ id, title }));
     */
    <const NextSelection extends Projection>(
      selector:
        | ((row: Columns<Row>, tools: ReturningTools) => NextSelection)
        | ReusableShape<TableName, NextSelection>,
    ): Mutation<
      Row,
      Insert,
      TableName,
      Kind,
      NextSelection,
      Single,
      Optional,
      WhereScope,
      KeyNames,
      KeyColumns
    >;
  };
  /**
   * The statement and its parameters, without running it.
   *
   * @example
   * const { sql, parameters } = db.posts.byId(1).delete().toSQL();
   */
  readonly toSQL: () => CompiledQuery;
  /** Runs the write; `await` does the same. */
  readonly execute: () => Promise<MutationResult<Selection, Single, Optional>>;
} & Awaitable<MutationResult<Selection, Single, Optional>> &
  (Kind extends "insert"
    ? {
        /**
         * What to do when the row's key already exists (`ON CONFLICT`): name the
         * key's columns, or a unique key by its name, then call `doNothing()` or
         * `doUpdate()`.
         *
         * @example
         * db.users
         *   .insert({ email: "ada@x.io", name: "Ada" })
         *   .onConflict("email")
         *   .doNothing(); // => ON CONFLICT ("email") DO NOTHING
         */
        readonly onConflict: (...target: KeyColumns[] | [KeyNames]) => {
          /**
           * Leaves the existing row as it is. With `returning()`, a single insert
           * that was skipped resolves to `null`.
           */
          readonly doNothing: () => Mutation<
            Row,
            Insert,
            TableName,
            Kind,
            Selection,
            Single,
            true
          >;
          /**
           * Updates the existing row: column names, values, or a callback
           * `(row, excluded)`, where `excluded` is the row that was not inserted.
           */
          readonly doUpdate: {
            /** Update only when `where` holds for the conflicting row; otherwise nothing is written and a single `returning()` is `null`. */
            (
              values:
                | UpdateValues<Insert>
                | ((
                    row: Columns<Row>,
                    excluded: Columns<Row>,
                  ) => UpdateValues<Insert>),
              options: {
                readonly where: (
                  row: Columns<Row>,
                  excluded: Columns<Row>,
                ) => Condition | PredicateList;
              },
            ): Mutation<Row, Insert, TableName, Kind, Selection, Single, true>;
            /**
             * The named columns take their values from the row that was not inserted.
             *
             * @example
             * db.users
             *   .insert({ email: "ada@x.io", name: "Ada" })
             *   .onConflict("email")
             *   .doUpdate("name"); // => DO UPDATE SET "name" = "excluded"."name"
             */
            (
              first: WritableColumnNames<Insert>,
              ...columns: WritableColumnNames<Insert>[]
            ): Mutation<
              Row,
              Insert,
              TableName,
              Kind,
              Selection,
              Single,
              Optional
            >;
            /**
             * Values for the existing row, or a callback `(row, excluded)` that
             * computes them; `excluded` is the row that was not inserted.
             *
             * @example
             * db.users
             *   .insert({ email: "ada@x.io", name: "Ada" })
             *   .onConflict("email")
             *   .doUpdate((row, excluded) => ({ name: excluded.name, active: row.active }));
             */
            (
              values:
                | UpdateValues<Insert>
                | ((
                    row: Columns<Row>,
                    excluded: Columns<Row>,
                  ) => UpdateValues<Insert>),
            ): Mutation<
              Row,
              Insert,
              TableName,
              Kind,
              Selection,
              Single,
              Optional
            >;
          };
        };
      }
    : {
        /**
         * The rows to write. Relation paths and quantifiers compile to a
         * correlated subquery. A filter that holds for every row (an empty
         * list, `and()`, `notIn([])`) is refused like a missing one; call
         * `all()` to write every row.
         *
         * @example
         * db.posts.delete().where(({ author }) => author.name.is("Ada"));
         */
        readonly where: (
          predicate: (scope: WhereScope) => Condition | PredicateList,
        ) => Mutation<
          Row,
          Insert,
          TableName,
          Kind,
          Selection,
          Single,
          Optional,
          WhereScope,
          KeyNames,
          KeyColumns
        >;
        /**
         * Confirms a whole-table UPDATE or DELETE; without where() or all() the statement is refused.
         *
         * @example
         * db.posts.update({ state: "draft" }).all(); // => SET "state" = $1
         */
        readonly all: () => Mutation<
          Row,
          Insert,
          TableName,
          Kind,
          Selection,
          Single,
          Optional,
          WhereScope,
          KeyNames,
          KeyColumns
        >;
      });

export type TableMutations<
  Row extends Record<string, unknown>,
  Insert extends Record<string, unknown>,
  TableName extends string,
  RelationNames extends string = never,
  WhereScope = Columns<Row>,
  /** Names of the table's unique keys, as `by.<name>` lists them. */
  KeyNames extends string = never,
  /** The columns of the primary key and the unique keys: what a conflict target names. */
  KeyColumns extends string = keyof Row & string,
> = {
  /**
   * Inserts one row (an object) or several (an array); `returning()` and
   * `onConflict()` follow it.
   */
  readonly insert: {
    /**
     * Inserts one row (an object) or several (an array). Awaited, it is
     * `{ affectedRows }`; with `returning()`, the row, or an array of rows for
     * an array. Not `create({ data })`, not `insert(table).values()`.
     *
     * @example
     * const ada = await db.users.insert({ email: "ada@x.io", name: "Ada" }).returning("id");
     * await db.tags.insert([{ label: "sql" }, { label: "bun" }]);
     */
    (
      values: readonly FlatInsert<Insert, RelationNames>[],
    ): Mutation<
      Row,
      Insert,
      TableName,
      "insert",
      undefined,
      false,
      false,
      Columns<Row>,
      KeyNames,
      KeyColumns
    >;
    (
      values: FlatInsert<Insert, RelationNames>,
    ): Mutation<
      Row,
      Insert,
      TableName,
      "insert",
      undefined,
      true,
      false,
      Columns<Row>,
      KeyNames,
      KeyColumns
    >;
  };
  /** Insert, or overwrite the row that has the same key: `upsert(row, { by: "sku" })`. */
  readonly upsert: {
    /**
     * Inserts the row, or updates the row that already has its key
     * (`ON CONFLICT … DO UPDATE`). `by` is the primary key or a unique key.
     * Not `upsert({ where, create, update })`.
     *
     * @example
     * db.users.upsert({ email: "ada@x.io", name: "Ada" }, {
     *   by: "email",
     * }); // => ON CONFLICT ("email") DO UPDATE SET "name" = "excluded"."name"
     */
    (
      values: readonly FlatInsert<Insert, RelationNames>[],
      options: UpsertOptions<Row, Insert, KeyNames, KeyColumns>,
    ): Mutation<Row, Insert, TableName, "insert", undefined, false>;
    (
      values: FlatInsert<Insert, RelationNames>,
      options: UpsertOptions<Row, Insert, KeyNames, KeyColumns>,
    ): Mutation<Row, Insert, TableName, "insert", undefined, true>;
  };
  /**
   * Updates the rows a filter selects: the `where` option, a chained
   * `.where()`, or a lookup such as `byId()`. Without a filter it is refused;
   * `.all()` updates every row. A callback computes from the row itself.
   * Not `update({ where, data })`, not `{ increment: 1 }`.
   *
   * @example
   * db.posts.update({ state: "published" }, {
   *   where: ({ views }) => views.above(0),
   * }); // => SET "state" = $1 WHERE "posts"."views" > $2
   * db.posts.byId(1).update(({ views }) => ({ views: views.plus(1) }));
   */
  readonly update: (
    values:
      | UpdateValues<Insert>
      | ((row: Columns<Row>) => UpdateValues<Insert>),
    options?: WriteOptions<WhereScope>,
  ) => Mutation<
    Row,
    Insert,
    TableName,
    "update",
    undefined,
    false,
    false,
    WhereScope
  >;
  /**
   * Deletes the rows a filter selects, by the rules of `update()`. Awaited,
   * it is `{ affectedRows }`; with `returning()`, the deleted rows.
   *
   * @example
   * db.posts.delete({ where: { id: 1 } }); // => WHERE "posts"."id" = $1
   * db.posts.byId(1).delete();
   */
  readonly delete: (
    options?: WriteOptions<WhereScope>,
  ) => Mutation<
    Row,
    Insert,
    TableName,
    "delete",
    undefined,
    false,
    false,
    WhereScope
  >;
};

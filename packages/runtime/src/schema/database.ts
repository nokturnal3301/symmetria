import type { Condition, TraitedRow } from "../query/expressions";
import type { Column } from "./column";
import type { Casing, SchemaSnapshot } from "./assembly";
import type { PrimaryKeyNames, TABLE_SEARCH, TABLE_UNIQUE_KEYS } from "./table";
import type { TableSearch } from "../query/select/types";
import type {
  QueryTable,
  QueryExecutor,
  Driver,
  Columns,
} from "../query/select";
import type {
  IndexDefinition,
  IndexQuery,
  CreateIndexesOptions,
} from "./indexes";
import type { TransactionOptions } from "../query/plan/types";
import { SCHEMA_BIND } from "./binding";
import type { NestedInsertQuery } from "../query/write/types";
import type { Inherited, TableTraits, WriteValue } from "./infer";
import type { LinkMetadata } from "./links";
import type {
  SchemaDefinitions,
  StringKeys,
  ReferenceColumnNames,
  ReferenceTarget,
  ReferenceBy,
  ThroughBy,
  Row,
  OptionalColumnNames,
  Insert,
  IsUnion,
  RelationMap,
  RelationGraph,
} from "./graph";

/** Read rows carrying their columns' query traits (float and jsonb columns, stored jsonb(schema) input). */
export type QueryRows<Definition extends SchemaDefinitions> = {
  [TableName in StringKeys<Definition>]: TraitedRow<
    Row<Definition, TableName>,
    TableTraits<Definition[TableName]>
  >;
};

export type UniqueColumnNames<Columns> = {
  [Name in keyof Columns & string]: Columns[Name] extends Column<infer Metadata>
    ? Metadata extends { unique: true }
      ? Name
      : never
    : Columns[Name] extends LinkMetadata<string, infer Options>
      ? Options extends { unique: true }
        ? `${Name}Id`
        : never
      : never;
}[keyof Columns & string];

export type UniqueKeys<Columns> = {
  [Name in UniqueColumnNames<Columns>]: Name;
} & (Columns extends { readonly [TABLE_UNIQUE_KEYS]: infer Keys } ? Keys : {});

/** A key's columns, valued as a write takes them (a `bigint` key accepts a safe integer). */
export type KeyFields<Row, Names extends keyof Row> = {
  [Name in Names]: WriteValue<NonNullable<Row[Name]>>;
};
export type PrimaryConnect<
  Definition extends SchemaDefinitions,
  TableName extends StringKeys<Definition>,
  Names extends keyof Row<Definition, TableName> = PrimaryKeyNames<
    Definition[TableName]
  >[number] &
    keyof Row<Definition, TableName>,
> = [Names] extends [never]
  ? never
  :
      | KeyFields<Row<Definition, TableName>, Names>
      | (IsUnion<Names> extends true
          ? never
          : WriteValue<NonNullable<Row<Definition, TableName>[Names]>>);

export type ConnectValue<
  Definition extends SchemaDefinitions,
  TableName extends StringKeys<Definition>,
  By extends string | undefined = undefined,
> =
  | (By extends string
      ? // A reference through by(): the scalar is the referenced column's value.
          | WriteValue<
              NonNullable<
                Row<Definition, TableName>[By &
                  keyof Row<Definition, TableName>]
              >
            >
          | KeyFields<
              Row<Definition, TableName>,
              PrimaryKeyNames<Definition[TableName]>[number] &
                keyof Row<Definition, TableName>
            >
      : PrimaryConnect<Definition, TableName>)
  | {
      [Name in keyof UniqueKeys<Definition[TableName]>]: KeyFields<
        Row<Definition, TableName>,
        UniqueKeys<Definition[TableName]>[Name] &
          keyof Row<Definition, TableName>
      >;
    }[keyof UniqueKeys<Definition[TableName]>];

export type NestedOne<
  Definition extends SchemaDefinitions,
  Relations extends RelationMap,
  TableName extends StringKeys<Definition> & StringKeys<Relations>,
  Omitted extends string = never,
  By extends string | undefined = undefined,
> =
  | {
      /**
       * Links an existing row, named by its primary key's value or by an object
       * of one unique key. A missing row rejects with `NotFoundError`.
       *
       * @example
       * await db.posts.insert({ title: "Linked", author: { connect: 1 } });
       */
      connect: ConnectValue<Definition, TableName, By>;
      create?: undefined;
      connectOrCreate?: undefined;
    }
  | {
      /**
       * Inserts the related row with this one, in the same transaction.
       *
       * @example
       * await db.posts.insert({ title: "With its author", author: { create: { email: "ed@x.io", name: "Ed" } } });
       */
      create: NestedInsert<Definition, Relations, TableName, Omitted>;
      connect?: undefined;
      connectOrCreate?: undefined;
    }
  | {
      /**
       * Links the row that has this unique key, or inserts it when there is none.
       *
       * @example
       * await db.posts.insert({ title: "Tagged", authorId: 1, tags: { connectOrCreate: [{ label: "sql" }] } });
       */
      connectOrCreate: Omit<Insert<Definition, TableName>, Omitted>;
      connect?: undefined;
      create?: undefined;
    };

export type ForwardInputs<
  Definition extends SchemaDefinitions,
  Relations extends RelationMap,
  TableName extends StringKeys<Definition> & StringKeys<Relations>,
  Omitted extends string,
> = {
  [Name in ReferenceColumnNames<Definition[TableName]>]: (
    value: `${Name}Id` extends Omitted
      ? {}
      :
          | (Pick<
              Insert<Definition, TableName>,
              `${Name}Id` & keyof Insert<Definition, TableName>
            > & {
              [RelationName in Name]?: Inherited<RelationName> | undefined;
            })
          | ((`${Name}Id` extends OptionalColumnNames<Definition[TableName]>
              ? {
                  // A nullable reference may be omitted or `undefined` in the nested form too.
                  [RelationName in Name]?:
                    | NestedOne<
                        Definition,
                        Relations,
                        ReferenceTarget<Definition[TableName][Name]> &
                          StringKeys<Definition> &
                          StringKeys<Relations>,
                        never,
                        ReferenceBy<Definition[TableName][Name]>
                      >
                    | Inherited<RelationName>
                    | undefined;
                }
              : {
                  [RelationName in Name]: NestedOne<
                    Definition,
                    Relations,
                    ReferenceTarget<Definition[TableName][Name]> &
                      StringKeys<Definition> &
                      StringKeys<Relations>,
                    never,
                    ReferenceBy<Definition[TableName][Name]>
                  >;
                }) & { [ColumnName in `${Name}Id`]?: undefined }),
  ) => void;
}[ReferenceColumnNames<Definition[TableName]>] extends (
  value: infer Fields,
) => void
  ? Fields
  : never;

export type NestedInsert<
  Definition extends SchemaDefinitions,
  Relations extends RelationMap,
  TableName extends StringKeys<Definition> & StringKeys<Relations>,
  Omitted extends string = never,
> = Omit<
  Insert<Definition, TableName>,
  `${ReferenceColumnNames<Definition[TableName]>}Id` | Omitted
> &
  ([ReferenceColumnNames<Definition[TableName]>] extends [never]
    ? {}
    : ForwardInputs<Definition, Relations, TableName, Omitted>) & {
    // Condition relations have no foreign key, so nested writes skip them.
    [Name in Exclude<
      keyof Relations[TableName] & string,
      ReferenceColumnNames<Definition[TableName]>
    > as Relations[TableName][Name] extends { origin: `condition${string}` }
      ? never
      : Name]?:
      | undefined
      | Inherited<Name>
      | (Relations[TableName][Name] extends {
          target: infer Target extends StringKeys<Definition> &
            StringKeys<Relations>;
          many: infer Many;
          origin: infer Origin;
        }
          ? Many extends true
            ? {
                /** Links existing rows, each named by its key. */
                connect?:
                  | readonly ConnectValue<
                      Definition,
                      Target,
                      ThroughBy<Definition, Origin>
                    >[]
                  | undefined;
                /**
                 * Inserts the related rows with this one, in the same transaction.
                 */
                create?:
                  | readonly NestedInsert<
                      Definition,
                      Relations,
                      Target,
                      Origin extends `reverse:${string}.${infer ReferenceName}`
                        ? `${ReferenceName}Id`
                        : never
                    >[]
                  | undefined;
                /**
                 * For each entry, links the row that has its unique key or inserts it.
                 */
                connectOrCreate?:
                  | readonly Omit<
                      Insert<Definition, Target>,
                      Origin extends `reverse:${string}.${infer ReferenceName}`
                        ? `${ReferenceName}Id`
                        : never
                    >[]
                  | undefined;
              }
            : NestedOne<
                Definition,
                Relations,
                Target,
                Origin extends `reverse:${string}.${infer ReferenceName}`
                  ? `${ReferenceName}Id`
                  : never
              >
          : never);
  };

/** No further arguments for an array that is not an array of rows; otherwise more than a call has. */
type InvalidRows<Source, Row> = [Source] extends [readonly unknown[]]
  ? [Source] extends [readonly Row[]]
    ? [never, never]
    : []
  : [never, never];

export type SchemaOptions<
  Rows extends Record<string, Record<string, unknown>> = Record<
    string,
    Record<string, unknown>
  >,
  Indexes extends Record<string, IndexDefinition> = Record<
    string,
    IndexDefinition
  >,
> = {
  /** A function that runs a compiled statement, in place of a driver. */
  readonly executor?: QueryExecutor;
  /**
   * A connection pool for the schema itself; `createDatabase({ schema, driver })`
   * binds one to a schema declared without it.
   */
  readonly driver?: Driver;
  /** PostgreSQL extensions the schema needs (for example `["vector"]`); migrations create them first. */
  readonly extensions?: readonly string[];
  /**
   * How keys become SQL names. `"snake_case"` (default): `createdAt` →
   * `created_at`, `author` → `author_id`. `"preserve"`: keys are used as written,
   * `author` → `authorId`, the convention of databases created by Prisma.
   * `.named()` on a table or column overrides either rule.
   *
   * @example
   * schema({ user: table({ id: int.auto, createdAt: timestamptz.now }).named("User") }, { casing: "preserve" });
   */
  readonly casing?: Casing;
  /**
   * `false` promises that no table of this schema has a PostgreSQL row-level
   * security policy that hides rows from the roles the application connects
   * as, and that the foreign keys it declares are enforced, as migrations
   * create them. A row that a required foreign key points at can then always
   * be read, so a JOIN that would only prove it exists is left out or made
   * after the page is cut: `count()` and `exists()` of a list no longer join
   * what only its fields read, a many-to-many `count()`, `exists()`, `some()`
   * and `none()` read the link table alone, and a `limit`/`offset` page
   * joins required relations for its own rows only. A JOIN to a table with a
   * `$scope()` always stays. Left out (the default), every such JOIN stays,
   * so a row whose related row a policy hides is still left out.
   *
   * `true` says that policies do hide rows of these tables from the roles
   * the application connects as. It changes no result, only how relation
   * aggregates of a read without `where` or `limit` are computed: per parent
   * row returned, where a schema that says nothing or `false` groups the
   * related rows of the whole table once, which reads every related row the
   * role can see, also those of parents the policy hides.
   *
   * @example
   * schema({ users, tags, posts }, { rowSecurity: false });
   */
  readonly rowSecurity?: boolean;
  /**
   * Indexes declared for the whole schema, by their SQL names. The callback
   * receives every table's columns, a junction table's too.
   *
   * @example
   * schema({ users, tags, posts }, { indexes: ({ posts }) => ({ posts_views_idx: index(posts.views) }) });
   */
  readonly indexes?: (
    scope: {
      readonly [TableName in keyof Rows]: Columns<
        Rows[TableName],
        false,
        TableName & string
      >;
    },
  ) => Indexes;
};

/** The unique indexes of the schema options that are keys of one table, by index name. */
export type SchemaKeys<Indexes, TableName extends string> = {
  [Name in keyof Indexes as Indexes[Name] extends IndexDefinition<
    infer Names,
    true,
    true,
    TableName
  >
    ? [Names] extends [never]
      ? never
      : Name
    : never]: Indexes[Name] extends IndexDefinition<
    infer Names,
    true,
    true,
    TableName
  >
    ? Names
    : never;
};

/**
 * Per-table predicates applied to every read, update and delete of a scoped
 * database; every row it inserts or updates must satisfy them. A predicate
 * that holds for every row is refused.
 */
export type ScopeDefinitions<Definition extends SchemaDefinitions> = {
  readonly [TableName in StringKeys<Definition>]?: (
    columns: Columns<QueryRows<Definition>[TableName]>,
  ) => Condition;
};

/**
 * A table of a database, as `db.posts` is. Its name is what TypeScript writes
 * for a table exported by itself (`export const posts = db.posts`) when a
 * project emits declaration files: the same type without a name is written
 * out member by member, which no declaration file can hold. The table comes
 * first among the type parameters, as a query's does in `Query`.
 */
export type DatabaseTable<
  TableName extends StringKeys<Definition> & StringKeys<Relations>,
  Definition extends SchemaDefinitions,
  Relations extends RelationMap = RelationGraph<Definition>,
  Indexes = {},
> = QueryTable<
  QueryRows<Definition>,
  Relations,
  TableName,
  Insert<Definition, TableName>,
  PrimaryKeyNames<Definition[TableName]>[number] &
    keyof QueryRows<Definition>[TableName] &
    string,
  UniqueKeys<Definition[TableName]> & SchemaKeys<Indexes, TableName>
> & {
  readonly insert: {
    /** Several rows, each with its related rows. */
    (
      values: readonly NestedInsert<Definition, Relations, TableName>[],
    ): NestedInsertQuery<QueryRows<Definition>[TableName], TableName, false>;
    /**
     * One row with its related rows, in one transaction. A relation takes
     * `{ connect }` (an existing row, by key), `{ create }` (a new row) or
     * `{ connectOrCreate }`; a to-many relation takes lists of them. Give the
     * relation or its key column (`author` or `authorId`), never both.
     *
     * @example
     * const post = await db.posts
     *   .insert({ title: "Nested", author: { connect: 1 }, tags: { connectOrCreate: [{ label: "sql" }] } })
     *   .returning("id");
     */
    (
      values: NestedInsert<Definition, Relations, TableName>,
    ): NestedInsertQuery<QueryRows<Definition>[TableName], TableName, true>;
    // Never the signature of a valid call: those match one above. It is
    // there for the error of an array of rows with a wrong or missing
    // field. TypeScript reports a mistake against the last signature it
    // could call, which without this one is the single row, and "the array
    // is not a row" names no field. For anything but such an array this
    // signature asks for more arguments than a call has, so it is left
    // out. (A plain comment: as JSDoc it would be what a hover shows.)
    <Source>(
      values: Source &
        readonly NestedInsert<Definition, Relations, TableName>[],
      ...invalid: InvalidRows<
        Source,
        NestedInsert<Definition, Relations, TableName>
      >
    ): NestedInsertQuery<QueryRows<Definition>[TableName], TableName, false>;
  };
  /** The table's SQL name. */
  readonly $name: string;
} & (Definition[TableName] extends { readonly [TABLE_SEARCH]: infer Searches }
    ? {
        readonly search: TableSearch<
          QueryRows<Definition>,
          Relations,
          TableName,
          Searches
        >;
      }
    : unknown) & {
    /** Type-only row and insert shapes. */
    readonly $row: Row<Definition, TableName>;
    readonly $insert: Insert<Definition, TableName>;
  };

export type Database<
  Definition extends SchemaDefinitions,
  Relations extends RelationMap = RelationGraph<Definition>,
  /** The indexes declared in the schema options: the unique ones are keys too. */
  Indexes = {},
> = {
  readonly [TableName in StringKeys<Definition> &
    StringKeys<Relations>]: DatabaseTable<
    TableName,
    Definition,
    Relations,
    Indexes
  >;
} & {
  readonly [SCHEMA_BIND]: (
    driver: Driver,
  ) => Database<Definition, Relations, Indexes>;
  /**
   * Tenant or visibility filters that follow the tables into joins, paths, collections and writes.
   *
   * @example
   * const mine = db.$scope({ posts: ({ authorId }) => authorId.is(7) });
   * mine.posts({ where: { state: "draft" } }); // => "author_id" = $1 AND "posts"."state" = $2
   */
  $scope: (
    scopes: ScopeDefinitions<Definition>,
  ) => Database<Definition, Relations, Indexes>;
  /**
   * Several reads as one statement: one round trip, one snapshot of the data.
   * The callback returns them at once, as an array or an object:
   * `db.$batch((db) => [db.users.get(1), db.posts({ limit: 10 }), db.posts.count()])`.
   *
   * Not `$transaction([...])`.
   *
   * @example
   * const { items, total } = await db.$batch((db) => ({
   *   items: db.posts({ orderBy: { id: "desc" }, limit: 20 }),
   *   total: db.posts.count(),
   * }));
   */
  $batch: <
    const Reads extends readonly unknown[] | Readonly<Record<string, unknown>>,
  >(
    callback: (
      database: BatchDatabase<Definition, Relations, Indexes>,
    ) => Reads,
  ) => Promise<{ -readonly [Key in keyof Reads]: Awaited<Reads[Key]> }>;
  /**
   * The schema as plain data (tables, columns, relations, indexes), as
   * migrations and other tools read it.
   */
  $snapshot: () => SchemaSnapshot;
  /**
   * Closes the driver's connection pool. Call it once, when the process is
   * done with the database.
   *
   * @example
   * await db.$close();
   */
  $close: () => Promise<void>;
  /**
   * The `CREATE INDEX` statements of the declared indexes, to print with
   * `toSQL()` or run with `execute()`: for a database kept without migrations.
   *
   * @example
   * await db.$createIndexes({ ifNotExists: true }).execute();
   */
  $createIndexes: (options?: CreateIndexesOptions) => IndexQuery;
  /**
   * Runs the callback in a transaction: its result is returned after COMMIT,
   * and a throw rolls back. Use `tx` for every statement inside; `db` there
   * runs outside the transaction. It takes a callback, not a list. Options:
   * `isolationLevel`, `readOnly`, `deferrable`, `retries`, `retryDelayMs`.
   *
   * @example
   * const post = await db.$transaction(
   *   async (tx) => {
   *     const ada = await tx.users.insert({ email: "ada@x.io", name: "Ada" }).returning("id");
   *     return tx.posts.insert({ title: "First", authorId: ada.id }).returning();
   *   },
   *   { retries: 3, isolationLevel: "serializable" },
   * );
   */
  $transaction: <Result>(
    callback: (
      transaction: TransactionDatabase<Definition, Relations, Indexes>,
    ) => PromiseLike<Result>,
    options?: TransactionOptions,
  ) => Promise<Result>;
};

/**
 * A table on the `$batch()` handle: its reads; writes and search are not part
 * of a batch. A lookup's `update()` and `delete()` are refused when the batch
 * runs: typing them as well would cost every schema's types.
 */
type BatchTable<Table> = Table & {
  readonly insert: never;
  readonly upsert: never;
  readonly update: never;
  readonly delete: never;
  readonly search: never;
};

/**
 * The `$batch()` callback's handle: the tables' reads, `$scope()`,
 * `$snapshot()` and `$batch()`. Writes, transactions and the pool's methods
 * are not reads and are typed `never`, which keeps the handle assignable to
 * the database for helpers that take one; row locks and streams are refused
 * when the batch runs.
 */
export type BatchDatabase<
  Definition extends SchemaDefinitions,
  Relations extends RelationMap = RelationGraph<Definition>,
  Indexes = {},
> = {
  readonly [TableName in StringKeys<Definition> &
    StringKeys<Relations>]: BatchTable<
    Database<Definition, Relations, Indexes>[TableName]
  >;
} & Pick<Database<Definition, Relations, Indexes>, "$snapshot" | "$batch"> & {
    readonly [SCHEMA_BIND]: never;
    readonly $close: never;
    readonly $createIndexes: never;
    readonly $transaction: never;
    readonly $scope: (
      scopes: ScopeDefinitions<Definition>,
    ) => BatchDatabase<Definition, Relations, Indexes>;
  };

export declare const TRANSACTION_SCOPE: unique symbol;

export type TransactionDatabase<
  Definition extends SchemaDefinitions,
  Relations extends RelationMap = RelationGraph<Definition>,
  Indexes = {},
> = Omit<
  Database<Definition, Relations, Indexes>,
  "$close" | "$transaction" | "$createIndexes" | "$scope" | typeof SCHEMA_BIND
> & {
  /** Type-only distinction between a reserved transaction and a pool-bound database. */
  readonly [TRANSACTION_SCOPE]: true;
  readonly $scope: (
    scopes: ScopeDefinitions<Definition>,
  ) => TransactionDatabase<Definition, Relations, Indexes>;
  /**
   * A savepoint inside the transaction: a throw in its callback rolls back to
   * it, and the outer transaction goes on if the error is caught.
   *
   * @example
   * await db.$transaction(async (tx) => {
   *   await tx.$transaction((inner) => inner.posts.byId(1).delete()).catch(() => {});
   * });
   */
  readonly $transaction: <Result>(
    callback: (
      transaction: TransactionDatabase<Definition, Relations, Indexes>,
    ) => PromiseLike<Result>,
  ) => Promise<Result>;
  readonly $createIndexes: (
    options?: Omit<CreateIndexesOptions, "concurrently"> & {
      readonly concurrently?: false;
    },
  ) => IndexQuery;
};

/**
 * Infer the transaction or savepoint context from a schema or connected database.
 *
 * @example
 * import type { Transaction } from "symmetria";
 * const publish = (tx: Transaction<typeof db>, id: number) => tx.posts.byId(id).update({ state: "published" });
 * await db.$transaction((tx) => publish(tx, 1));
 */
export type Transaction<
  DatabaseInstance extends {
    readonly $transaction: (...argumentsList: never[]) => Promise<unknown>;
  },
> = Parameters<DatabaseInstance["$transaction"]>[0] extends (
  transaction: infer TransactionScope,
) => PromiseLike<unknown>
  ? TransactionScope
  : never;

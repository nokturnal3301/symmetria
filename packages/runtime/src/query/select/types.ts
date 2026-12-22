/** Type-level API of queries: scopes, projections, relations, options and the query handle. */
import type {
  COLUMN_EXPRESSION,
  Condition,
  ExpressionValue,
  Ordering,
  Decimal,
  SkippedPredicate,
  Predicate,
  QueryColumn,
  RowColumnTraits,
  ScalarQuery,
  SelectedColumn,
  Summable,
  SummableValue,
  TraitedRow,
  TraitsOf,
  Parameter,
} from "../expressions";
import type {
  Awaitable,
  CompiledQuery,
  QueryReference,
  RowLockOptions,
  TableBinding,
  TableSource,
} from "../plan/types";
import type { TableMutations } from "../write/types";
import type { PreparedQuery, Preparable } from "./prepared";
import type { Page, PageCursor, PageOptions } from "./pagination";
import type {
  InspectQueryOptions,
  QueryInspection,
} from "../../observability/inspection";
import type { ReusableShape } from "./projections";
import type { PartialSearch } from "../search";
import type { Inherited, WriteValue } from "../../schema/infer";
import type { StringKeys } from "../../schema/graph";
import type { shapeExpressions } from "./projections";

type SchemaRows = Record<string, Record<string, unknown>>;
type SchemaRelations = Record<
  string,
  Record<string, { target: string; many?: boolean }>
>;
type ScopeEntry = {
  row: Record<string, unknown>;
  table: string;
  nullable: boolean;
};
type QueryScope = Record<string, ScopeEntry>;
declare const COLUMN_ORIGIN: unique symbol;
export type ScopedColumn = SelectedColumn & {
  readonly [COLUMN_ORIGIN]: { readonly alias: string; readonly name: string };
};
/** The table a scoped column belongs to, when its type says which. */
export type ColumnTable<Column> = Column extends {
  readonly [COLUMN_ORIGIN]: { readonly alias: infer Alias extends string };
}
  ? Alias
  : string;
export type RootScope<Rows extends SchemaRows, RootTable extends string> = {
  [TableName in RootTable]: {
    row: Rows[RootTable];
    table: RootTable;
    nullable: false;
    root: true;
  };
};
/**
 * Query columns of a row: values a read returns, computed and compared as the
 * row's traits say. Declared as QueryColumns and exported as Columns too:
 * the bundled declarations rename a type whose name a type parameter of any
 * module also has, and `Columns` is such a name.
 */
export type QueryColumns<
  Row extends Record<string, unknown>,
  Nullable extends boolean = false,
  Alias extends string = string,
> = {
  readonly [ColumnName in StringKeys<Row>]: SourceColumn<
    Row[ColumnName] | (Nullable extends true ? null : never),
    ColumnName,
    RowColumnTraits<Row, ColumnName>,
    Alias
  >;
};
/**
 * A column of a query's source: a query column that knows the table (or
 * alias) it belongs to. An interface, so that TypeScript writes it by name in
 * errors and in the declarations of an exported shape or query, where the
 * same column as an anonymous type cannot be written at all.
 */
export interface SourceColumn<
  Value,
  Name extends string,
  Traits,
  Alias extends string,
> extends QueryColumn<Value, Name, Traits> {
  readonly [COLUMN_ORIGIN]: {
    readonly alias: Alias;
    readonly name: Name;
  };
  // The ordering of a column remembers it: a unique index on a descending
  // column is a key of the table all the same.
  /**
   * Sorts by the column, smallest first (`ASC`); `.nullsFirst` or `.nullsLast`
   * after it places the NULLs. Not `asc(column)`.
   *
   * @example
   * db.posts({ orderBy: ({ title }) => title.ascending }); // => ORDER BY "posts"."title" ASC
   */
  readonly ascending: Ordering<Name>;
  /**
   * Sorts by the column, largest first (`DESC`); `.nullsLast` after it keeps
   * the NULLs at the end. Not `desc(column)`.
   *
   * @example
   * db.posts({ orderBy: ({ price }) => price.descending.nullsLast }); // => "price" DESC NULLS LAST
   */
  readonly descending: Ordering<Name>;
  /** Short for `ascending`. */
  readonly asc: Ordering<Name>;
  /** Short for `descending`. */
  readonly desc: Ordering<Name>;
}
export type { QueryColumns as Columns };
export const RELATION_SOURCE = Symbol("symmetria.query.relation");
declare const FOREIGN_KEY_SOURCE: unique symbol;
/** What a foreign-key column adds to its query column: the relation it stands for, as a JOIN takes it. */
export interface ForeignKeyReference<
  Target extends string = string,
  Alias extends string = string,
  Nullable extends boolean = boolean,
> extends SelectedColumn {
  readonly [FOREIGN_KEY_SOURCE]: {
    readonly target: Target;
    readonly alias: Alias;
    readonly nullable: Nullable;
  };
}
export type JoinReference<
  Target extends string = string,
  Alias extends string = string,
  Nullable extends boolean = boolean,
> =
  | RelationReference<Target, Alias, Nullable>
  | ForeignKeyReference<Target, Alias, Nullable>;
/**
 * What a relation adds to its columns: the JOIN it stands for. An interface,
 * as `ForeignKeyReference` is: TypeScript writes an interface by its name
 * and never member by member. Written out, `owner` leads into the plan's own
 * types, which refer to each other without end; TypeScript 7 did not return
 * from an exported value whose declaration reached them.
 */
export interface RelationReference<
  Target extends string = string,
  Alias extends string = string,
  Nullable extends boolean = boolean,
> {
  readonly [RELATION_SOURCE]: {
    readonly target: Target;
    readonly alias: Alias;
    readonly from: string;
    readonly relation: string;
    readonly owner: TableBinding;
    readonly nullable: Nullable;
    readonly explicitAlias?: boolean;
  };
}
type SmartNullable<Entry, Relation> = Entry extends { optionalSource: true }
  ? true
  : Relation extends { origin: `forward:${string}`; nullable: false }
    ? false
    : true;
type AggregateFields<
  Row,
  Name extends "sum" | "average" | "minimum" | "maximum",
> = {
  readonly [Key in keyof Row & string as Name extends "sum" | "average"
    ? false extends SummableValue<Row[Key]>
      ? never
      : Key
    : Key]: Name extends "sum" | "average"
    ? QueryColumn<Decimal | null, Name>
    : QueryColumn<Row[Key] | null, Name, RowColumnTraits<Row, Key>>;
};
type FilteredPath<Options, Path extends string> = (
  Options extends unknown
    ? keyof Options
    : never
) extends "where"
  ? Path
  : never;
type RelationQuery<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  Target extends string,
  Alias extends string,
  Many extends boolean,
  Path extends string,
  Paginated extends boolean = false,
> = {
  /**
   * A relation called like a table. With a shape it is a nested list (an
   * object or `null` for a to-one relation), read in the same statement; with
   * options alone it is the relation filtered, sorted or limited, to call
   * again or to count. A limit applies per parent row. Not `include`.
   *
   * @example
   * db.users(({ name, posts }) => ({
   *   name,
   *   latest: posts(({ title }) => ({ title }), { orderBy: { id: "desc" }, limit: 3 }),
   * }));
   */
  <
    const Options extends QueryOptions<
      RelatedColumns<Rows, Relations, Target>,
      ShapeTools<Rows, Relations>
    >,
  >(
    options: QueryOptions<
      RelatedColumns<Rows, Relations, Target>,
      ShapeTools<Rows, Relations>
    > &
      Options &
      ValidQueryOptions<Options> & { readonly call?: never },
  ): RelationQuery<
    Rows,
    Relations,
    Target,
    Alias,
    Many,
    FilteredPath<Options, Path>,
    Paginated extends true
      ? true
      : Options extends { limit: unknown } | { offset: unknown }
        ? true
        : false
  > &
    RelationPath<
      Rows,
      Relations,
      Target,
      true,
      Many,
      FilteredPath<Options, Path>
    >;
  // A reusable shape; see AfterShape for why it is written over `Source`.
  <Source>(
    shape: Source & ShapeOfTable<Source, Target>,
    ...options: AfterShape<
      Source,
      [
        options?: QueryOptions<
          RelatedColumns<Rows, Relations, Target>,
          ShapeTools<Rows, Relations>,
          SelectedFields<ShapeSelection<ReusableFields<Source, Target>>>
        >,
      ]
    >
  ): NestedColumn<
    Many extends true
      ? ProjectionRow<ShapeSelection<ReusableFields<Source, Target>>>[]
      : ProjectionRow<ShapeSelection<ReusableFields<Source, Target>>> | null,
    Alias,
    ProjectionTraits<ShapeSelection<ReusableFields<Source, Target>>>
  >;
  <
    const Shape extends Record<string, unknown>,
    const Options extends QueryOptions<
      RelatedColumns<Rows, Relations, Target>,
      ShapeTools<Rows, Relations>,
      SelectedFields<ShapeSelection<Shape>>
    > = {},
  >(
    shape: (
      columns: NoInfer<RelatedColumns<Rows, Relations, Target>>,
      tools: NoInfer<
        ProjectionTools<
          Rows,
          Relations,
          RelatedColumns<Rows, Relations, Target>
        >
      >,
    ) => Shape & ValidShape<Shape>,
  ): keyof ShapeSelection<Shape> extends never
    ? RelationQuery<
        Rows,
        Relations,
        Target,
        Alias,
        Many,
        never,
        Paginated extends true
          ? true
          : Options extends { limit: unknown } | { offset: unknown }
            ? true
            : false
      >
    : NestedColumn<
        Many extends true
          ? ProjectionRow<ShapeSelection<Shape>>[]
          : ProjectionRow<ShapeSelection<Shape>> | null,
        Alias,
        ProjectionTraits<ShapeSelection<Shape>>
      >;
  // For the compiler's message only, as on a table's call: the last signature
  // that takes one argument takes both forms, so a mistake inside the options
  // is reported as itself. A valid call is taken by a signature above.
  <
    const Shape extends Record<string, unknown>,
    const Options extends QueryOptions<
      RelatedColumns<Rows, Relations, Target>,
      ShapeTools<Rows, Relations>,
      SelectedFields<ShapeSelection<Shape>>
    > = {},
  >(
    shape:
      | ((
          columns: NoInfer<RelatedColumns<Rows, Relations, Target>>,
          tools: NoInfer<
            ProjectionTools<
              Rows,
              Relations,
              RelatedColumns<Rows, Relations, Target>
            >
          >,
        ) => Shape & ValidShape<Shape>)
      | QueryOptions<
          RelatedColumns<Rows, Relations, Target>,
          ShapeTools<Rows, Relations>
        >,
  ): keyof ShapeSelection<Shape> extends never
    ? RelationQuery<
        Rows,
        Relations,
        Target,
        Alias,
        Many,
        never,
        Paginated extends true
          ? true
          : Options extends { limit: unknown } | { offset: unknown }
            ? true
            : false
      >
    : NestedColumn<
        Many extends true
          ? ProjectionRow<ShapeSelection<Shape>>[]
          : ProjectionRow<ShapeSelection<Shape>> | null,
        Alias,
        ProjectionTraits<ShapeSelection<Shape>>
      >;
  // Last, with both arguments: see the table's call signatures.
  <
    const Shape extends Record<string, unknown>,
    const Options extends QueryOptions<
      RelatedColumns<Rows, Relations, Target>,
      ShapeTools<Rows, Relations>,
      SelectedFields<ShapeSelection<Shape>>
    > = {},
  >(
    shape: (
      columns: NoInfer<RelatedColumns<Rows, Relations, Target>>,
      tools: NoInfer<
        ProjectionTools<
          Rows,
          Relations,
          RelatedColumns<Rows, Relations, Target>
        >
      >,
    ) => Shape & ValidShape<Shape>,
    options: QueryOptions<
      RelatedColumns<Rows, Relations, Target>,
      ShapeTools<Rows, Relations>,
      SelectedFields<ShapeSelection<Shape>>
    > &
      Options &
      ValidQueryOptions<Options>,
  ): keyof ShapeSelection<Shape> extends never
    ? RelationQuery<
        Rows,
        Relations,
        Target,
        Alias,
        Many,
        never,
        Paginated extends true
          ? true
          : Options extends { limit: unknown } | { offset: unknown }
            ? true
            : false
      >
    : NestedColumn<
        Many extends true
          ? ProjectionRow<ShapeSelection<Shape>>[]
          : ProjectionRow<ShapeSelection<Shape>> | null,
        Alias,
        ProjectionTraits<ShapeSelection<Shape>>
      >;
  /**
   * How many related rows each parent has, as a field of its row (0 for
   * none); the parent rows are not multiplied. It is a call, not `_count`.
   *
   * @example
   * db.users(({ name, posts }) => ({ name, written: posts.count() }));
   */
  readonly count: () => QueryColumn<number, "count">;
  /**
   * The sum over the related rows as decimal text, `null` for none: a
   * property per numeric column, or a callback for an expression.
   *
   * @example
   * db.users(({ name, posts }) => ({ name, views: posts.sum.views }));
   */
  readonly sum: (<
    Expression extends SelectedColumn<number | bigint | Decimal | null>,
  >(
    selector: (
      columns: NoInfer<RelatedColumns<Rows, Relations, Target>>,
    ) => Expression & Summable<Expression>,
  ) => QueryColumn<Decimal | null, "sum">) &
    AggregateFields<Rows[Target], "sum">;
  /**
   * The average over the related rows as decimal text, `null` for none: a
   * property per numeric column, or a callback for an expression.
   *
   * @example
   * db.users(({ name, posts }) => ({ name, typical: posts.average.views }));
   */
  readonly average: (<
    Expression extends SelectedColumn<number | bigint | Decimal | null>,
  >(
    selector: (
      columns: NoInfer<RelatedColumns<Rows, Relations, Target>>,
    ) => Expression & Summable<Expression>,
  ) => QueryColumn<Decimal | null, "average">) &
    AggregateFields<Rows[Target], "average">;
  /**
   * The smallest value among the related rows, in the column's own type,
   * `null` for none: a property per column, or a callback.
   *
   * @example
   * db.users(({ name, posts }) => ({ name, first: posts.minimum.createdAt }));
   */
  readonly minimum: (<Expression extends SelectedColumn>(
    selector: (
      columns: NoInfer<RelatedColumns<Rows, Relations, Target>>,
    ) => Expression,
  ) => QueryColumn<
    ExpressionValue<Expression> | null,
    "minimum",
    TraitsOf<Expression>
  >) &
    AggregateFields<Rows[Target], "minimum">;
  /**
   * The largest value among the related rows, in the column's own type,
   * `null` for none: a property per column, or a callback.
   *
   * @example
   * db.users(({ name, posts }) => ({ name, latest: posts.maximum.createdAt }));
   */
  readonly maximum: (<Expression extends SelectedColumn>(
    selector: (
      columns: NoInfer<RelatedColumns<Rows, Relations, Target>>,
    ) => Expression,
  ) => QueryColumn<
    ExpressionValue<Expression> | null,
    "maximum",
    TraitsOf<Expression>
  >) &
    AggregateFields<Rows[Target], "maximum">;
  /**
   * Whether the parent has a related row, as a boolean field. To filter by
   * it, use `some()` in `where`.
   *
   * @example
   * db.users(({ name, posts }) => ({ name, hasPosts: posts.exists() }));
   */
  readonly exists: () => QueryColumn<boolean, "exists">;
} & NamedRelation<
  NestedColumn<
    Many extends true
      ? ProjectionRow<QueryColumns<Rows[Target]>>[]
      : ProjectionRow<QueryColumns<Rows[Target]>> | null,
    Alias,
    ProjectionTraits<QueryColumns<Rows[Target]>>
  >
> &
  (Paginated extends true
    ? {}
    : {
        /**
         * Parents with at least one related row that matches (`EXISTS`); without
         * a condition, with any related row. Not `{ posts: { some: {} } }`.
         *
         * @example
         * db.users({ where: ({ posts }) => posts.some(({ views }) => views.above(0)) });
         */
        readonly some: (
          predicate?: (
            columns: NoInfer<RelatedColumns<Rows, Relations, Target>>,
          ) => Condition | PredicateList,
        ) => Predicate;
        /**
         * Parents with no related row that matches (`NOT EXISTS`); without a
         * condition, with no related row at all.
         *
         * @example
         * db.users({ where: ({ posts }) => posts.none(({ state }) => state.is("draft")) });
         */
        readonly none: (
          predicate?: (
            columns: NoInfer<RelatedColumns<Rows, Relations, Target>>,
          ) => Condition | PredicateList,
        ) => Predicate;
        /**
         * Parents whose related rows all match; a parent without related rows
         * qualifies too.
         *
         * @example
         * db.users({ where: ({ posts }) => posts.every(({ state }) => state.is("published")) });
         */
        readonly every: (
          predicate: (
            columns: NoInfer<RelatedColumns<Rows, Relations, Target>>,
          ) => Condition | PredicateList,
        ) => Predicate;
      });
type RelationMethods =
  | "as"
  | "count"
  | "sum"
  | "average"
  | "minimum"
  | "maximum"
  | "exists"
  | "some"
  | "none"
  | "every";
/** A filter can hide even a required target. Its fields and deeper paths become nullable. */
type RelationPath<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  Target extends string,
  Nullable extends boolean,
  Many extends boolean,
  Path extends string,
> = Many extends true
  ? {}
  : [Path] extends [never]
    ? {}
    : Omit<QueryColumns<Rows[Target], Nullable, Path>, RelationMethods> &
        RelationFields<
          Rows,
          Relations,
          Target,
          Nullable,
          Path,
          RelationMethods
        >;
type RelationExpressions<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  Target extends string,
  Alias extends string,
  Nullable extends boolean,
  Many extends boolean,
  Path extends string,
> = RelationReference<Target, Alias, Nullable> &
  RelationQuery<Rows, Relations, Target, Alias, Many, Path> &
  RelationPath<Rows, Relations, Target, Nullable, Many, Path> & {
    /**
     * The relation under a name of its own, for a JOIN that must be told from
     * another JOIN of the same table.
     *
     * @example
     * db.posts(({ title, editor }, { leftJoin }) => ({ title, reviewer: leftJoin(editor.as("reviewer")).name }));
     */
    readonly as: <const Name extends string>(
      name: Name,
    ) => RelationExpressions<
      Rows,
      Relations,
      Target,
      Name,
      Nullable,
      Many,
      Path
    >;
  };
type ForeignKeyFields<
  Relations extends SchemaRelations,
  TableName extends string,
  Nullable extends boolean,
> = {
  readonly [Name in keyof Relations[TableName] &
    string as Relations[TableName][Name] extends {
    origin: `forward:${string}`;
  }
    ? `${Name}Id`
    : never]: ForeignKeyReference<
    Relations[TableName][Name]["target"],
    Name,
    SmartNullable<{ optionalSource: Nullable }, Relations[TableName][Name]>
  >;
};
type RelationFields<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  TableName extends string,
  Nullable extends boolean,
  Path extends string,
  Excluded extends string = never,
> = ForeignKeyFields<Relations, TableName, Nullable> & {
  readonly [Name in Exclude<
    keyof Relations[TableName],
    keyof Rows[TableName] | Excluded
  > &
    string]: RelationExpressions<
    Rows,
    Relations,
    Relations[TableName][Name]["target"],
    Name,
    SmartNullable<{ optionalSource: Nullable }, Relations[TableName][Name]>,
    Relations[TableName][Name] extends { many: true } ? true : false,
    `${Path}.${Name}`
  >;
} & WholeSource<
    Exclude<keyof Relations[TableName], keyof Rows[TableName] | Excluded> &
      string
  >;
declare const WHOLE_SOURCE: unique symbol;
/**
 * The mark of a source that has relations. A relation is a field when it is
 * named (`{ title, author }`), and a projection that returns its source or
 * spreads it would promise every relation, while JavaScript copies only the
 * columns. The mark is copied with them and is no field, so such a
 * projection is refused, with the way to spread the columns.
 */
type WholeSource<RelationNames> = [RelationNames] extends [never]
  ? {}
  : { readonly [WHOLE_SOURCE]: SourceRelations };
/** What the mark holds: an object type, so the refusal keeps its sentence. */
interface SourceRelations {
  readonly relations: true;
}
/** Why a projection that holds the mark of its source is refused. */
type WholeSourceRefused =
  "a source is not returned or spread whole: spread its columns with the row tool, as in (post, { row }) => ({ ...row })";
export type RelatedColumns<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  TableName extends string,
> = QueryColumns<Rows[TableName]> &
  RelationFields<Rows, Relations, TableName, false, TableName>;
export type CallbackScope<
  Scope extends QueryScope,
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
> = {
  readonly [AliasName in keyof Scope]: QueryColumns<
    Scope[AliasName]["row"],
    Scope[AliasName]["nullable"],
    AliasName & string
  > &
    RelationFields<
      Rows,
      Relations,
      Scope[AliasName]["table"],
      Scope[AliasName] extends {
        optionalSource: infer Optional extends boolean;
      }
        ? Optional
        : Scope[AliasName]["nullable"],
      AliasName & string
    >;
};
export type ColumnSelection = readonly [SelectedColumn, ...SelectedColumn[]];
type RootRow<Scope extends QueryScope> = {
  [Alias in keyof Scope]: Scope[Alias] extends { root: true }
    ? Scope[Alias]["row"]
    : never;
}[keyof Scope];
declare const QUERY_RESULT: unique symbol;
declare const QUERY_TRAITS: unique symbol;
type NestedQuery = QueryReference & {
  readonly [QUERY_RESULT]: Record<string, unknown>;
};
declare const RELATION_ROW: unique symbol;
/**
 * A relation as a projection field: returned by its name, it selects the
 * related row's own columns, as `relation((row) => row)` does. `Related` is
 * the field that call returns: an object or `null` for a to-one relation, a
 * list for a to-many one. (No type parameter is called `Column`: the bundled
 * declarations would rename the `Column` interface to make room for it.)
 */
export interface NamedRelation<Related> {
  readonly [RELATION_ROW]: Related;
}
export type ProjectionObject = {
  readonly [name: string]:
    | SelectedColumn
    | ProjectionObject
    | NestedQuery
    | NamedRelation<SelectedColumn>;
};
export type Projection = ColumnSelection | ProjectionObject;
/**
 * The traits of a projection field: a column's, or a nested result's fields.
 * A projection known only by its index signature has none, which also ends
 * the recursion through `ProjectionObject`.
 */
type FieldTraits<Field> = Field extends SelectedColumn
  ? TraitsOf<Field>
  : Field extends { readonly [QUERY_TRAITS]: infer Traits }
    ? Traits
    : Field extends NamedRelation<infer Related>
      ? TraitsOf<Related>
      : Field extends ProjectionObject
        ? string extends keyof Field
          ? {}
          : ProjectionTraits<Field>
        : {};
/**
 * The traits of a projection's fields that have any, so a derived table or CTE
 * built from it computes and compares its columns like their sources.
 */
type SelectionTraits<Selection extends Projection> =
  Selection extends readonly SelectedColumn[]
    ? {
        [Expression in Selection[number] as keyof TraitsOf<Expression> extends never
          ? never
          : Expression[typeof COLUMN_EXPRESSION]["outputName"]]: TraitsOf<Expression>;
      }
    : {
        [Name in keyof Selection as keyof FieldTraits<
          Selection[Name]
        > extends never
          ? never
          : Name]: FieldTraits<Selection[Name]>;
      };
/**
 * A nested result's traits (a relation, a selected query, a nested object in a
 * CTE): the JSON holds every field in its stored form, and a path reads each
 * field with its codec, so jsonb(schema) fields stay input-typed inside it.
 */
type ProjectionTraits<Selection extends Projection> =
  keyof SelectionTraits<Selection> extends never
    ? {}
    : { readonly fields: SelectionTraits<Selection> };
/** The row a derived table or CTE of a projection has. */
type DerivedRow<Selection extends Projection> = TraitedRow<
  ProjectionRow<Selection>,
  SelectionTraits<Selection>
>;
export type ProjectionRow<Selection extends Projection> =
  Selection extends readonly SelectedColumn[]
    ? {
        [Expression in Selection[number] as Expression[typeof COLUMN_EXPRESSION]["outputName"]]: ExpressionValue<Expression>;
      }
    : {
        -readonly [Name in keyof Selection]: Selection[Name] extends SelectedColumn
          ? ExpressionValue<Selection[Name]>
          : Selection[Name] extends NestedQuery
            ? Selection[Name][typeof QUERY_RESULT][]
            : Selection[Name] extends NamedRelation<infer Related>
              ? ExpressionValue<Related>
              : Selection[Name] extends ProjectionObject
                ? ProjectionRow<Selection[Name]>
                : never;
      };
/**
 * Predicates combined with AND. Falsy entries (`undefined`, `null`, `false`,
 * `""`, `0`, such as `q && …` with an empty `q`) are skipped, so optional
 * filters need no branching.
 */
export type PredicateList = readonly (Condition | SkippedPredicate)[];
/** Query options as values; `QueryOptions` also takes a callback for each. */
export type ShapeControls = {
  /**
   * Which rows: a callback that returns a condition or a list of conditions
   * (all must hold), or an object of equalities. Not `{ views: { gt: 10 } }`.
   * Conditions are not joined with `&&` or `||`, which are JavaScript's:
   * return a list, or use `and()` and `or()`.
   *
   * @example
   * db.posts({ where: ({ state, views }) => [state.is("published"), views.above(10)] });
   * db.posts({ where: { state: "draft", editorId: null } }); // => "state" = $1 AND "posts"."editor_id" IS NULL
   */
  readonly where?: Condition | PredicateList;
  /**
   * The order of the rows: a callback that returns `column.ascending` or
   * `.descending` (one or a list), or an object of directions over columns
   * and selected fields. Not `{ author: { name: "asc" } }`.
   *
   * @example
   * db.posts({ orderBy: ({ author, id }) => [author.name.ascending, id.descending] });
   * db.users(({ name, posts }) => ({ name, written: posts.count() }), { orderBy: { written: "desc" } });
   */
  readonly orderBy?: Ordering | readonly [Ordering, ...Ordering[]];
  /**
   * At most this many rows (`LIMIT`); on a relation, per parent row. Not
   * `take`. Without `orderBy` the rows are any rows.
   *
   * @example
   * db.posts({ orderBy: { id: "desc" }, limit: 20 }); // => ORDER BY "posts"."id" DESC LIMIT 20
   */
  readonly limit?: number | Parameter<number>;
  /**
   * Skips this many rows (`OFFSET`). Not `skip`. `page()` reads deep pages
   * without slowing down.
   *
   * @example
   * db.posts({ orderBy: { id: "asc" }, limit: 20, offset: 40 }); // => LIMIT 20 OFFSET 40
   */
  readonly offset?: number | Parameter<number>;
  /**
   * `GROUP BY`: every plain column selected beside an aggregate. A query
   * that leaves one out is refused when it is compiled.
   *
   * @example
   * db.posts(({ state }, { count }) => ({ state, total: count() }), {
   *   groupBy: ({ state }) => [state],
   * }); // => GROUP BY "posts"."state"
   */
  readonly groupBy?: ColumnSelection;
  /**
   * A condition on the groups, after aggregation (`HAVING`). Its tools hold
   * `selected`, the fields the projection returned.
   *
   * @example
   * db.posts(({ state }, { count }) => ({ state, total: count() }), {
   *   groupBy: ({ state }) => [state],
   *   having: (_, { selected }) => selected.total.above(1),
   * }); // => HAVING COUNT(*) > $1
   */
  readonly having?: Condition | PredicateList;
  /**
   * `SELECT DISTINCT`: each combination of the selected fields once.
   *
   * @example
   * db.posts(({ state }) => ({ state }), { distinct: true });
   */
  readonly distinct?: boolean;
  /**
   * Locks the rows it reads until the transaction ends (`FOR UPDATE`):
   * `true`, or `{ skipLocked, noWait, of }`. Read with `tx` inside
   * `$transaction`.
   *
   * @example
   * db.posts({ orderBy: { id: "asc" }, limit: 1, forUpdate: { skipLocked: true } }); // => FOR UPDATE SKIP LOCKED
   */
  readonly forUpdate?: boolean | RowLockOptions;
  /**
   * `FOR SHARE`: others can read the rows but not change them until the
   * transaction ends. Takes what `forUpdate` takes.
   *
   * @example
   * db.posts({ where: { id: 1 }, forShare: true }); // => FOR SHARE
   */
  readonly forShare?: boolean | RowLockOptions;
};
/**
 * `orderBy`, `groupBy` and `having` callbacks also receive the projection's
 * fields, so a computed field is not written twice. `where` does not: it runs
 * before aggregates and windows exist.
 */
export type QueryOptions<Columns, Tools, Selected = {}> = {
  readonly [Name in keyof ShapeControls]?:
    | undefined
    | OptionValue<Name, Columns>
    | (Name extends "orderBy" | "groupBy" | "having"
        ? (
            columns: NoInfer<Columns>,
            tools: NoInfer<Tools & { readonly selected: Selected }>,
            selected: NoInfer<Selected>,
          ) => OptionValue<Name, Columns>
        : (
            columns: NoInfer<Columns>,
            tools: NoInfer<Tools>,
          ) => OptionValue<Name, Columns>);
};
/** What an option accepts: `where` and `orderBy` also take an object keyed by field. */
type OptionValue<Name extends keyof ShapeControls, Columns> =
  | ShapeControls[Name]
  | (Name extends "where" ? EqualityFilter<Columns> : never)
  | (Name extends "orderBy"
      ?
          | FieldOrder<Columns>
          | readonly [
              Ordering | FieldOrder<Columns>,
              ...(Ordering | FieldOrder<Columns>)[],
            ]
      : never);
/** The source's own columns, without its relations. */
export type RowColumns<Source> = {
  readonly [Name in keyof Source as Source[Name] extends SelectedColumn
    ? Name
    : never]: Source[Name];
};
/**
 * `where: { state: "draft", editorId: null }`: every listed column equals its
 * value, `null` is IS NULL, and an `undefined` value leaves the column out.
 */
export type EqualityFilter<Columns> = {
  readonly [Name in keyof RowColumns<Columns>]?:
    | (Columns[Name] extends {
        readonly is: (value: infer Value) => unknown;
      }
        ? Value
        : never)
    | Inherited<Name>
    | undefined;
};
/**
 * `orderBy: { spent: "desc" }` over the source's columns and the selected
 * fields. Column names are offered and checked; a selected field is any other
 * name, checked when the query is built: typing those keys from the
 * projection would make TypeScript settle the projection's type too early.
 */
export type FieldOrder<Columns> = {
  readonly [Name in keyof RowColumns<Columns> & string]?:
    | OrderDirection
    | Inherited<Name>
    | undefined;
} & { readonly [field: string]: OrderDirection | undefined };
/** A direction of an `orderBy` object, short or spelled out like the column property. */
export type OrderDirection = "asc" | "desc" | "ascending" | "descending";
/** A projection callback's tools: the shared ones and the source's own columns as `row`. */
type ProjectionTools<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  Source,
> = ShapeTools<Rows, Relations> & {
  /**
   * Every column of the source, for `{ ...row, extra }`.
   *
   * @example
   * db.posts(({ author }, { row }) => ({ ...row, author: author.name }));
   */
  readonly row: RowColumns<Source>;
};
declare const NESTED_RESULT: unique symbol;
/** Marks a relation selected with a shape: rows or an object, not a value to sort or group by. */
export interface NestedResult {
  readonly [NESTED_RESULT]: true;
}
/** A relation selected with a shape, as a field: its rows (or its one object) as JSON. */
export interface NestedColumn<Value, Name extends string, Traits>
  extends QueryColumn<Value, Name, Traits>,
    NestedResult {}
/** The scalar fields of a projection, as its option callbacks receive them. */
export type SelectedFields<Selection> = Selection extends ProjectionObject
  ? {
      readonly [Name in keyof Selection as Selection[Name] extends SelectedColumn
        ? Selection[Name] extends NestedResult
          ? never
          : Name
        : never]: Selection[Name];
    }
  : {};
/**
 * The signature of a query that takes a reusable shape is written over the
 * type of its first argument, with these three helpers. When that argument is
 * not a reusable shape, the signature asks for more arguments than any call
 * has, so it does not fit by their number. TypeScript 5 and 6 then leave it
 * out of the signatures a failed call is compared with, and a mistake in the
 * options of a callback query is reported on the option itself, not as "no
 * overload matches this call" on the table's name.
 */
type AfterShape<Source, Rest extends readonly unknown[]> = [Source] extends [
  ReusableShape<string, unknown>,
]
  ? Rest
  : [never, never, never];
/** A reusable shape fits the table it was made for; the error names both tables. */
type ShapeOfTable<Source, TableName extends string> = [Source] extends [
  ReusableShape<string, unknown>,
]
  ? ReusableShape<TableName, unknown>
  : unknown;
/** The fields of a reusable shape of the table. */
type ReusableFields<Source, TableName extends string> = [Source] extends [
  ReusableShape<TableName, infer Shape extends Record<string, unknown>>,
]
  ? Shape
  : never;
type ValidQueryOptions<Options> = {
  [Name in Exclude<keyof Options, keyof QueryOptions<never, never>>]: never;
};
/** A projection holds fields only; controls belong to the options object. */
type ValidShape<Shape> = {
  [Name in keyof Shape]: Name extends typeof WHOLE_SOURCE
    ? WholeSourceRefused
    : Name extends `$${string}`
      ? never
      : ValidField<Shape[Name]>;
};
/**
 * What a field may be. A function left uncalled (`comments.count`, a tool
 * such as `count`, a column's method) is refused in a sentence on that
 * field; a relation and a query are callable and are fields.
 */
type ValidField<Field> = Field extends (...parameters: never[]) => unknown
  ? Field extends ProjectionObject[string]
    ? ProjectionObject[string]
    : "a function is not a field: call it, as in comments.count()"
  : ProjectionObject[string];
/**
 * The row type of a reusable shape, a built query or a prepared query result.
 *
 * @example
 * import type { InferShape } from "symmetria";
 * const card = db.users.shape(({ id, name }) => ({ id, name }));
 * type Card = InferShape<typeof card>; // { id: number; name: string }
 */
export type InferShape<Source> =
  Source extends ReusableShape<string, infer Selection>
    ? ProjectionRow<ShapeSelection<Selection>>
    : Source extends { readonly execute: () => Promise<infer Result> }
      ? Result extends readonly (infer Row)[]
        ? Row
        : Result
      : never;
/** A table's or a query's projection callback, `(source, tools) => fields`, read from its call signature. */
type ShapeCallback<Source> = Source extends (
  shape: infer Shape,
  options?: never,
) => unknown
  ? Extract<Shape, (...parameters: never[]) => unknown>
  : never;
/**
 * What a query callback of a table receives first: its columns and relations.
 * Names the parameter of a helper that builds fields or conditions:
 * `const isRecent = (post: InferSource<typeof db.posts>) => post.createdAt.above(since)`.
 *
 * @example
 * import type { InferSource } from "symmetria";
 * const isPopular = (post: InferSource<typeof db.posts>) => post.views.above(1000n);
 * db.posts({ where: isPopular });
 */
export type InferSource<Source> =
  ShapeCallback<Source> extends (
    source: infer Columns,
    ...rest: never[]
  ) => unknown
    ? Columns
    : never;
/**
 * The options a table's query takes (`where`, `orderBy`, `limit`, …):
 * `const page: InferOptions<typeof db.posts> = { orderBy: { id: "desc" }, limit: 20 }`.
 *
 * @example
 * import type { InferOptions } from "symmetria";
 * const newest: InferOptions<typeof db.posts> = { orderBy: { id: "desc" }, limit: 20 };
 * db.posts(({ title }) => ({ title }), newest);
 */
export type InferOptions<Source> = Source extends (
  shape: never,
  options?: infer Options,
) => unknown
  ? NonNullable<Options>
  : never;

type ShapeSelection<Shape> = {
  [Name in keyof Shape as Name extends `$${string}`
    ? never
    : Name]: SelectedField<Shape[Name]>;
};
/**
 * A field as a query holds it. A relation returned by its name becomes the
 * nested result its row shape returns, so a query or a reusable shape that
 * holds one is written by that result's name, not by the relation's whole
 * type, in an error and in a declaration file.
 */
type SelectedField<Field> =
  Field extends NamedRelation<infer Related extends SelectedColumn>
    ? Related
    : Extract<Field, ProjectionObject[string]>;
type ShapeJoin<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  Nullable extends boolean,
> = {
  /**
   * A JOIN of a relation or of a foreign-key column, inside this query; it
   * returns the joined columns. `innerJoin` keeps the rows that have a match,
   * `leftJoin` keeps every row and makes the joined columns nullable.
   *
   * @example
   * db.posts(({ title, editor }, { innerJoin }) => ({ title, editor: innerJoin(editor).name }));
   */
  <Target extends keyof Rows & string, Alias extends string>(
    relation: JoinReference<Target, Alias>,
  ): QueryColumns<Rows[Target], Nullable, Alias> &
    RelationFields<Rows, Relations, Target, Nullable, Alias>;
  /**
   * A JOIN of a table, an alias, a CTE or a derived table, with its ON
   * condition.
   *
   * @example
   * db.posts(({ id, title, authorId }, { leftJoin }) => {
   *   const earlier = leftJoin(db.posts, (other) => [other.authorId.is(authorId), other.id.below(id)]);
   *   return { title, earlierId: earlier.id };
   * });
   */
  <
    Row extends Record<string, unknown>,
    Alias extends string,
    TableName extends string,
  >(
    source: TableSource<Row, Alias, TableName>,
    /** Required for a new JOIN; omitted to refer to an existing JOIN with the same explicit alias. */
    condition?: (
      columns: QueryColumns<Row, false, Alias>,
    ) => Condition | PredicateList,
  ): QueryColumns<Row, Nullable, Alias> &
    RelationFields<Rows, Relations, TableName, Nullable, Alias>;
};
export type ShapeJoins<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
> = {
  /**
   * The JOIN the relation calls for: INNER for a required key, LEFT for an
   * optional one or a to-many relation. Returns the joined columns.
   *
   * @example
   * db.posts(({ title, author }, { join }) => ({ title, name: join(author).name }));
   */
  readonly join: <
    Target extends keyof Rows & string,
    Alias extends string,
    Nullable extends boolean,
  >(
    relation: JoinReference<Target, Alias, Nullable>,
  ) => QueryColumns<Rows[Target], Nullable, Alias> &
    RelationFields<Rows, Relations, Target, Nullable, Alias>;
  /** INNER JOIN inside this query: rows without a match are left out. */
  readonly innerJoin: ShapeJoin<Rows, Relations, false>;
  /**
   * LEFT JOIN inside this query: every row stays, the joined columns are nullable.
   */
  readonly leftJoin: ShapeJoin<Rows, Relations, true>;
  /** CROSS JOIN: every row with every row of the source, without ON. */
  readonly crossJoin: {
    /**
     * Every row with every row of the source, without ON: a table, an alias,
     * a CTE or a derived table, or a relation for its table.
     *
     * @example
     * db.users(({ name }, { crossJoin }) => ({ name, label: crossJoin(db.tags).label }));
     */
    <Target extends keyof Rows & string, Alias extends string>(
      source: JoinReference<Target, Alias>,
    ): QueryColumns<Rows[Target], false, Alias> &
      RelationFields<Rows, Relations, Target, false, Alias>;
    <
      Row extends Record<string, unknown>,
      Alias extends string,
      TableName extends string,
    >(
      source: TableSource<Row, Alias, TableName>,
    ): QueryColumns<Row, false, Alias> &
      RelationFields<Rows, Relations, TableName, false, Alias>;
  };
};
export type ShapeTools<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
> = ShapeJoins<Rows, Relations> &
  typeof shapeExpressions & {
    /**
     * Adds `IS NOT NULL` (for JSON, not JSON null either) and returns the column typed non-null.
     *
     * @example
     * db.posts(({ editorId }, { whereNotNull }) => ({ editorId: whereNotNull(editorId) }));
     */
    readonly whereNotNull: <Expression extends SelectedColumn>(
      column: Expression,
    ) => QueryColumn<
      NonNullable<ExpressionValue<Expression>>,
      Expression[typeof COLUMN_EXPRESSION]["outputName"],
      TraitsOf<Expression>
    >;
  };
type SingleSelectedColumn<Selection> = Selection extends readonly [
  SelectedColumn,
]
  ? Selection[0]
  : Selection extends ProjectionObject
    ? {
        [Name in keyof Selection]: Exclude<keyof Selection, Name> extends never
          ? Selection[Name] extends SelectedColumn
            ? Selection[Name]
            : never
          : never;
      }[keyof Selection]
    : never;
type RootColumns<
  Scope extends QueryScope,
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
> = {
  [Alias in keyof Scope]: Scope[Alias] extends { root: true }
    ? QueryColumns<
        Scope[Alias]["row"],
        Scope[Alias]["nullable"],
        Alias & string
      > &
        RelationFields<
          Rows,
          Relations,
          Scope[Alias]["table"],
          Scope[Alias]["nullable"],
          Alias & string
        >
    : never;
}[keyof Scope];
/** What runs a query that has fields: `await`, `execute()`, the row-count terminals, pages and streams. */
type Terminals<Selection extends Projection> = Preparable<
  ProjectionRow<Selection>[]
> & {
  /**
   * The query compiled once, to run many times. For values that change
   * between runs use the `prepare()` function, which takes parameters.
   *
   * @example
   * const drafts = db.posts({ where: { state: "draft" } }).prepare();
   * await drafts();
   */
  readonly prepare: () => PreparedQuery<ProjectionRow<Selection>[]>;
  /**
   * The statement and its parameters, without running it; needs no
   * connection.
   *
   * @example
   * const { sql, parameters } = db.posts({ where: { state: "draft" } }).toSQL();
   */
  readonly toSQL: () => CompiledQuery;
  /**
   * Runs the query; `await query` does the same.
   *
   * @example
   * const rows = await db.posts({ orderBy: { id: "asc" }, limit: 10 }).execute();
   */
  readonly execute: () => Promise<ProjectionRow<Selection>[]>;
  /** Queries are thenable: `await query` executes it like `execute()`. */
  readonly then: Awaitable<ProjectionRow<Selection>[]>["then"];
  readonly catch: Awaitable<ProjectionRow<Selection>[]>["catch"];
  readonly finally: Awaitable<ProjectionRow<Selection>[]>["finally"];
  readonly [Symbol.toStringTag]: string;
  /**
   * The query's `{ sql, parameters, compileMs }`; with `execute` or `explain`
   * it also runs it or asks PostgreSQL for its plan. In a terminal, without
   * options, it opens a browser of them.
   *
   * @example
   * const report = await db.posts({ limit: 5 }).inspect({ interactive: false, explain: true });
   */
  readonly inspect: (
    options?: InspectQueryOptions,
  ) => Promise<QueryInspection<ProjectionRow<Selection>>>;
  /**
   * The first row, or `null`; reads one row. Sort the query, or which row is
   * first is not defined.
   *
   * @example
   * const newest = await db.posts({ orderBy: { id: "desc" } }).first();
   */
  readonly first: () => Promise<ProjectionRow<Selection> | null>;
  /**
   * Exactly one row: rejects with `NotFoundError` for none and with
   * `TooManyRowsError` for more than one.
   *
   * @example
   * const { title } = await db.posts.byId(1)(({ title }) => ({ title })).one();
   */
  readonly one: () => Promise<ProjectionRow<Selection>>;
  /**
   * One row or `null`; rejects with `TooManyRowsError` for more than one.
   *
   * @example
   * const user = await db.users({ where: ({ email }) => email.toLowerCase().is("ada@x.io") }).maybeOne();
   */
  readonly maybeOne: () => Promise<ProjectionRow<Selection> | null>;
  /**
   * `SELECT COUNT(*)` with the same filters; LIMIT, OFFSET, GROUP BY and
   * DISTINCT count result rows. With `forUpdate`/`forShare` it locks the rows
   * it counts (with `skipLocked`, it counts the rows it could lock).
   *
   * @example
   * const published = await db.posts(({ id }) => ({ id }), { where: { state: "published" } }).count();
   */
  readonly count: () => Promise<number>;
  /**
   * `SELECT 1 … LIMIT 1`: whether at least one row matches. With
   * `forUpdate`/`forShare` it locks every row the query selects.
   *
   * @example
   * const any = await db.posts(({ id }) => ({ id }), { where: { state: "draft" } }).exists();
   */
  readonly exists: () => Promise<boolean>;
  /**
   * One keyset page; `after` moves forward, `before` backward (never both).
   *
   * The `orderBy` must end in a unique key. Not `skip` and `cursor`.
   *
   * @example
   * const list = db.posts(({ id, title }) => ({ id, title }), { orderBy: ({ id }) => id.descending });
   * const page = await list.page({ size: 20 }); // { items, nextCursor, previousCursor }
   * if (page.nextCursor) await list.page({ size: 20, after: page.nextCursor });
   */
  readonly page: (
    options: PageOptions<ProjectionRow<Selection>>,
  ) => Promise<Page<ProjectionRow<Selection>>>;
  /**
   * Iterate keyset pages: `for await (const page of query.pages({ size: 100 }))`.
   *
   * @example
   * const list = db.posts(({ id, title }) => ({ id, title }), { orderBy: ({ id }) => id.ascending });
   * for await (const page of list.pages({ size: 500 })) void page.items;
   */
  readonly pages: (options: {
    size: number;
    after?: PageCursor<ProjectionRow<Selection>> | null | undefined;
  }) => AsyncIterable<Page<ProjectionRow<Selection>>>;
  /**
   * Rows through a server-side cursor: `for await (const row of query.stream({ size: 1000 }))`.
   * Works for any SELECT; a connection stays reserved until iteration ends.
   *
   * @example
   * for await (const row of db.posts(({ id, title }) => ({ id, title })).stream()) void row.id;
   */
  readonly stream: (options?: {
    size?: number;
    /**
     * Outside a transaction: once the reader has asked for no row this long
     * while other queries wait for a connection, the stream ends and gives
     * its connection back (default 60000; `Infinity` never).
     */
    idleTimeoutMs?: number;
  }) => AsyncIterable<ProjectionRow<Selection>>;
};
/**
 * A query. Its fields and its table come first among the type parameters and
 * the schema last: an editor shows the beginning of a long type, and the
 * beginning should say what the query reads.
 */
export type Query<
  Selection extends Projection | undefined,
  RootTable extends string,
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  Scope extends QueryScope = RootScope<Rows, RootTable>,
> = {
  /**
   * Aggregates over the query's rows as one object, not an array of one row.
   *
   * @example
   * const { total, views } = await db
   *   .posts({ where: { state: "published" } })
   *   .aggregate((post, { count, sum }) => ({ total: count(), views: sum(post.views) }));
   */
  readonly aggregate: <const Shape extends Record<string, unknown>>(
    shape: (
      columns: NoInfer<RootColumns<Scope, Rows, Relations>>,
      tools: NoInfer<
        ProjectionTools<Rows, Relations, RootColumns<Scope, Rows, Relations>>
      >,
    ) => Shape & ValidShape<Shape>,
  ) => Promise<ProjectionRow<ShapeSelection<Shape>>>;
  /**
   * A read. Call the table with the shape you want back, then the options;
   * with options alone it reads whole rows. Nothing runs until it is awaited.
   * Not `findMany({ where, select, include })`, not `select().from()`.
   *
   * @example
   * const feed = db.posts(({ id, title, author }) => ({ id, title, author: author.name }), {
   *   where: ({ views }) => views.above(10),
   *   orderBy: ({ createdAt }) => createdAt.descending,
   *   limit: 20,
   * });
   * const rows = await feed; // { id: number; title: string; author: string }[]
   */
  (
    options: QueryOptions<
      RootColumns<Scope, Rows, Relations>,
      ShapeTools<Rows, Relations>,
      SelectedFields<Selection>
    >,
  ): OptionsQuery<Selection, RootTable, Rows, Relations, Scope>;
  // A reusable shape; see AfterShape for why it is written over `Source`.
  /**
   * The fields of a reusable shape, made with `table.shape()`.
   *
   * @example
   * const card = db.posts.shape(({ id, title }) => ({ id, title }));
   * db.posts(card, { orderBy: { id: "desc" }, limit: 10 });
   */
  <Source>(
    shape: Source & ShapeOfTable<Source, RootTable>,
    ...options: AfterShape<
      Source,
      [
        options?: QueryOptions<
          RootColumns<Scope, Rows, Relations>,
          ShapeTools<Rows, Relations>,
          SelectedFields<ShapeSelection<ReusableFields<Source, RootTable>>>
        >,
      ]
    >
  ): Query<
    ShapeSelection<ReusableFields<Source, RootTable>>,
    RootTable,
    Rows,
    Relations,
    Scope
  >;
  <const Shape extends Record<string, unknown>>(
    shape: (
      columns: NoInfer<RootColumns<Scope, Rows, Relations>>,
      tools: NoInfer<
        ProjectionTools<Rows, Relations, RootColumns<Scope, Rows, Relations>>
      >,
    ) => Shape & ValidShape<Shape>,
  ): Query<
    keyof ShapeSelection<Shape> extends never
      ? Selection
      : ShapeSelection<Shape>,
    RootTable,
    Rows,
    Relations,
    Scope
  >;
  // Never chosen for a valid call: the signatures above take every valid single
  // argument. It is here for the compiler's message. TypeScript 7 explains a
  // call that no signature takes by the last one that takes that many
  // arguments, so for one argument that signature takes both forms: a mistake
  // inside `where` is then reported as itself, not as "'where' does not exist"
  // in the type of the fields callback.
  <const Shape extends Record<string, unknown>>(
    shape:
      | ((
          columns: NoInfer<RootColumns<Scope, Rows, Relations>>,
          tools: NoInfer<
            ProjectionTools<
              Rows,
              Relations,
              RootColumns<Scope, Rows, Relations>
            >
          >,
        ) => Shape & ValidShape<Shape>)
      | QueryOptions<
          RootColumns<Scope, Rows, Relations>,
          ShapeTools<Rows, Relations>,
          SelectedFields<Selection>
        >,
  ): Query<
    keyof ShapeSelection<Shape> extends never
      ? Selection
      : ShapeSelection<Shape>,
    RootTable,
    Rows,
    Relations,
    Scope
  >;
  // Last, with both arguments required, so that `Parameters<>`, `InferSource`
  // and `InferOptions` read the (shape, options) pair, as they always did.
  <const Shape extends Record<string, unknown>>(
    shape: (
      columns: NoInfer<RootColumns<Scope, Rows, Relations>>,
      tools: NoInfer<
        ProjectionTools<Rows, Relations, RootColumns<Scope, Rows, Relations>>
      >,
    ) => Shape & ValidShape<Shape>,
    options:
      | QueryOptions<
          RootColumns<Scope, Rows, Relations>,
          ShapeTools<Rows, Relations>,
          SelectedFields<
            keyof ShapeSelection<Shape> extends never
              ? Selection
              : ShapeSelection<Shape>
          >
        >
      | undefined,
  ): Query<
    keyof ShapeSelection<Shape> extends never
      ? Selection
      : ShapeSelection<Shape>,
    RootTable,
    Rows,
    Relations,
    Scope
  >;
} & (Selection extends Projection
  ? QueryReference &
      Terminals<Selection> & {
        readonly [QUERY_RESULT]: ProjectionRow<Selection>;
        readonly [QUERY_TRAITS]: ProjectionTraits<Selection>;
        /**
         * The query as a derived table under a name: read from it or join it.
         *
         * @example
         * const recent = db
         *   .posts(({ authorId }) => ({ authorId }), { orderBy: { id: "desc" }, limit: 100 })
         *   .as("recent");
         * recent(({ authorId }, { count }) => ({ authorId, n: count() }), { groupBy: ({ authorId }) => [authorId] });
         */
        readonly as: <const AliasName extends string>(
          name: AliasName,
        ) => DerivedQuery<Rows, Relations, DerivedRow<Selection>, AliasName>;
        /**
         * The query as a named `WITH` query, read or joined like a table. A window
         * function's result is filtered this way.
         *
         * @example
         * const ranked = db
         *   .posts(({ id, authorId }, { rowNumber }) => ({ id, place: rowNumber().over({ partitionBy: [authorId] }) }))
         *   .cte("ranked");
         * ranked({ where: ({ place }) => place.atMost(3) });
         */
        readonly cte: <const Name extends string>(
          name: Name,
          options?: { materialized?: boolean },
        ) => DerivedQuery<Rows, Relations, DerivedRow<Selection>, Name>;
        /**
         * `WITH RECURSIVE`: this query is the start, and the callback's query,
         * which reads the rows found so far, is the step; both select the same
         * fields.
         *
         * @example
         * const { nodes } = schema({ nodes: table({ id: int.auto, parent: maybe(self.children), children: many }) });
         * const root = nodes(({ id }) => ({ id }), { where: { id: 1 } });
         * const tree = root.recursive("tree", (found) =>
         *   nodes(({ id, parentId }, { innerJoin }) => (innerJoin(found, (above) => parentId.is(above.id)), { id })),
         * );
         */
        readonly recursive: <const Name extends string>(
          name: Name,
          step: (
            self: DerivedQuery<Rows, Relations, DerivedRow<Selection>, Name>,
          ) => QueryReference & {
            execute: () => Promise<ProjectionRow<Selection>[]>;
          },
          options?: { unionAll?: boolean },
        ) => DerivedQuery<Rows, Relations, DerivedRow<Selection>, Name>;
      } & ([SingleSelectedColumn<Selection>] extends [never]
        ? {}
        : ScalarQuery<ExpressionValue<SingleSelectedColumn<Selection>>> & {
            /**
             * The query as one value inside another query: it selects one field and
             * at most one row, and is `null` when it finds none.
             *
             * @example
             * const most = db.posts(({ views }) => ({ views }), { orderBy: { views: "desc" }, limit: 1 }).scalar();
             * db.posts({ where: ({ views }) => views.is(most) });
             */
            readonly scalar: () => QueryColumn<
              ExpressionValue<SingleSelectedColumn<Selection>> | null,
              "scalar",
              TraitsOf<SingleSelectedColumn<Selection>>
            >;
          })
  : {
      /**
       * `SELECT COUNT(*)` over the source and its filters.
       *
       * @example
       * const drafts = await db.posts({ where: { state: "draft" } }).count();
       */
      readonly count: () => Promise<number>;
      /**
       * Whether at least one row matches the source and its filters.
       *
       * @example
       * const taken = await db.users({ where: { email: "ada@x.io" } }).exists();
       */
      readonly exists: () => Promise<boolean>;
      /**
       * The table under another name, as a query and as a source to join: how a
       * table is joined with itself.
       *
       * @example
       * const other = db.posts.as("other");
       * db.posts(({ title, authorId }, { leftJoin }) => ({
       *   title,
       *   also: leftJoin(other, ({ authorId: writer }) => writer.is(authorId)).title,
       * }));
       */
      readonly as: <const AliasName extends string>(
        name: AliasName,
      ) => AliasedSource<AliasName, RootRow<Scope>, RootTable, Rows, Relations>;
    });

/**
 * The results of a query's calls have names of their own. TypeScript writes a
 * named type by its name, in an error and in the declaration of an exported
 * query; the same type as an anonymous intersection is written out member by
 * member, which for a query never ends.
 */
/** A query called with options alone: without fields of its own it reads the root's columns. */
export type OptionsQuery<
  Selection extends Projection | undefined,
  RootTable extends string,
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  Scope extends QueryScope,
> = Query<Selection, RootTable, Rows, Relations, Scope> &
  ([Selection] extends [undefined]
    ? Terminals<RowColumns<RootColumns<Scope, Rows, Relations>>>
    : unknown);
/** `table.as("name")`: the table under another name, as a query and as a source to join. */
export type AliasedSource<
  AliasName extends string,
  Row extends Record<string, unknown>,
  RootTable extends string,
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
> = Query<
  undefined,
  RootTable,
  Rows,
  Relations,
  {
    [Alias in AliasName]: {
      row: Row;
      table: RootTable;
      nullable: false;
      root: true;
    };
  }
> &
  TableSource<Row, AliasName, RootTable>;

export type DerivedQuery<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  Row extends Record<string, unknown>,
  AliasName extends string,
> = Query<
  undefined,
  // A projected source has no base-table identity, even if its alias matches one.
  string,
  Rows,
  Relations,
  {
    [Alias in AliasName]: {
      row: Row;
      table: string;
      nullable: false;
      root: true;
    };
  }
> &
  TableSource<Row, AliasName>;
/** What one declared search accepts: a question, and an embedding where it matches meaning. */
type SearchInput<Declared> = Declared extends { readonly meaning: true }
  ?
      | string
      | readonly number[]
      | { readonly text?: string; readonly vector?: readonly number[] }
  : string | { readonly text: string };

/** Rows of a search, best first. `partial` is set when a search asked for could not be used. */
export type SearchRows<Row> = Row[] & { readonly partial?: PartialSearch };

export type TableSearchQuery<Row> = Awaitable<SearchRows<Row>> & {
  readonly execute: () => Promise<SearchRows<Row>>;
  /** The statement, once the question's embedding is known. */
  readonly toSQL: () => Promise<{ sql: string; parameters: unknown[] }>;
};

type TableSearchOptions<Columns, Tools, Searches> = {
  readonly where?: QueryOptions<Columns, Tools>["where"];
  /** How many rows to return; 10 unless given. */
  readonly limit?: number;
  /**
   * How many rows each way of searching contributes before they are merged;
   * `max(40, 4 × limit)` unless given.
   */
  readonly candidates?: number;
} & {
  readonly [Name in keyof Searches]?:
    | SearchInput<Searches[Name]>
    | Inherited<Name>;
};

/**
 * `table.search()`: rows ranked by the searches the table declares, by words
 * and meaning at once where both are declared, in one statement.
 */
export type TableSearch<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  RootTable extends string,
  Searches,
> = {
  /**
   * @example
   * import { bm25 } from "symmetria/search";
   * const notes = table({ id: int.auto, body: text }).search(({ body }) => ({ about: { words: bm25(body) } }));
   * const library = createDatabase({ schema: schema({ notes }), driver: postgres(process.env.DATABASE_URL!) });
   * const hits = await library.notes.search({ about: "undo a migration", limit: 5 }); // rows, best first
   */
  (
    options: TableSearchOptions<
      RootColumns<RootScope<Rows, RootTable>, Rows, Relations>,
      ShapeTools<Rows, Relations>,
      Searches
    >,
  ): TableSearchQuery<
    ProjectionRow<
      RowColumns<RootColumns<RootScope<Rows, RootTable>, Rows, Relations>>
    >
  >;
  <Source>(
    shape: Source & ShapeOfTable<Source, RootTable>,
    ...options: AfterShape<
      Source,
      [
        options: TableSearchOptions<
          RootColumns<RootScope<Rows, RootTable>, Rows, Relations>,
          ShapeTools<Rows, Relations>,
          Searches
        >,
      ]
    >
  ): TableSearchQuery<
    ProjectionRow<ShapeSelection<ReusableFields<Source, RootTable>>>
  >;
  <const Shape extends Record<string, unknown>>(
    shape: (
      columns: NoInfer<
        RootColumns<RootScope<Rows, RootTable>, Rows, Relations>
      >,
      tools: NoInfer<
        ProjectionTools<
          Rows,
          Relations,
          RootColumns<RootScope<Rows, RootTable>, Rows, Relations>
        >
      >,
    ) => Shape & ValidShape<Shape>,
    options: TableSearchOptions<
      RootColumns<RootScope<Rows, RootTable>, Rows, Relations>,
      ShapeTools<Rows, Relations>,
      Searches
    >,
  ): TableSearchQuery<ProjectionRow<ShapeSelection<Shape>>>;
  /**
   * Computes the embeddings that are missing, such as those of rows written
   * before the search was declared or whose text an UPDATE changed. Resolves
   * to the number of rows it embedded.
   *
   * @example
   * import { voyage4 } from "symmetria/voyage";
   * const notes = table({ id: int.auto, body: text }).search(({ body }) => ({ by: { meaning: voyage4(body) } }));
   * const library = createDatabase({ schema: schema({ notes }), driver: postgres(process.env.DATABASE_URL!) });
   * const embedded = await library.notes.search.reindex({ batch: 50 }); // how many rows it embedded
   */
  readonly reindex: (options?: {
    readonly where?: QueryOptions<
      RootColumns<RootScope<Rows, RootTable>, Rows, Relations>,
      ShapeTools<Rows, Relations>
    >["where"];
    /** Rows embedded per call to the model and written per statement; 100 unless given. */
    readonly batch?: number;
    /** By primary key, lowest first (`"asc"`, the default) or highest first. */
    readonly order?: "asc" | "desc";
  }) => Promise<number>;
  /** How many embeddings `reindex()` would compute now: rows with text and no embedding. */
  readonly missing: (options?: {
    readonly where?: QueryOptions<
      RootColumns<RootScope<Rows, RootTable>, Rows, Relations>,
      ShapeTools<Rows, Relations>
    >["where"];
  }) => Promise<number>;
};

export type QueryTable<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  RootTable extends string,
  Insert extends Record<string, unknown>,
  KeyNames extends StringKeys<Rows[RootTable]> = "id" &
    StringKeys<Rows[RootTable]>,
  UniqueKeys = {},
> = Query<undefined, RootTable, Rows, Relations> &
  TableSource<Rows[RootTable], RootTable, RootTable> &
  TableMutations<
    Rows[RootTable],
    Insert,
    RootTable,
    keyof Relations[RootTable] & string,
    RelatedColumns<Rows, Relations, RootTable>,
    keyof UniqueKeys & string,
    KeyNames | (UniqueKeys[keyof UniqueKeys] & string)
  > & {
    /**
     * A projection to reuse: pass it to the table, to a relation of that
     * table or to `returning()`. `InferShape<typeof card>` is its row type.
     *
     * @example
     * const card = db.users.shape(({ id, name, posts }) => ({ id, name, written: posts.count() }));
     * db.users(card, { limit: 10 });
     * db.posts(({ title, author }) => ({ title, author: author(card) }));
     */
    readonly shape: <const Shape extends ProjectionObject>(
      callback: (
        columns: NoInfer<RelatedColumns<Rows, Relations, RootTable>>,
        tools: NoInfer<
          ProjectionTools<
            Rows,
            Relations,
            RelatedColumns<Rows, Relations, RootTable>
          >
        >,
      ) => Shape &
        (keyof Shape extends never ? never : unknown) & {
          [Name in keyof Shape]: Name extends typeof WHOLE_SOURCE
            ? WholeSourceRefused
            : Name extends `$${string}`
              ? never
              : Shape[Name];
        },
    ) => ReusableShape<RootTable, ShapeSelection<Shape>>;
    /**
     * A query for the row with a unique key, one function per key: a unique
     * column (`by.email`) or a unique index by its name (`by.slug`). Like
     * `byId()`, it is read, updated or deleted.
     *
     * @example
     * db.users.by.email("ada@x.io").update({ active: false }); // => WHERE "users"."email" = $2
     * db.posts.by.slug({ authorId: 1, title: "Hi" }); // => "author_id" = $1 AND "posts"."title" = $2
     */
    readonly by: {
      readonly [Name in keyof UniqueKeys & string]: (
        value: LookupKey<
          Rows[RootTable],
          UniqueKeys[Name] & keyof Rows[RootTable]
        >,
      ) => KeyLookup<Rows, Relations, RootTable, Insert>;
    };
  } & ([KeyNames] extends [never]
    ? {}
    : {
        /**
         * A query for the row with this primary key, to update, delete, lock or
         * read with a shape. Awaited, it is an array like every query: `get(id)`
         * is the row. Not `update({ where: { id }, data })`.
         *
         * @example
         * db.posts.byId(1).update({ title: "Hi" }); // => SET "title" = $1 WHERE "posts"."id" = $2
         * db.posts.byId(1)(({ title, author }) => ({ title, author: author.name })); // => "posts"."id" = $1
         */
        readonly byId: (
          value: LookupKey<Rows[RootTable], KeyNames>,
        ) => KeyLookup<Rows, Relations, RootTable, Insert>;
      }) &
  ([KeyNames] extends [never]
    ? [keyof UniqueKeys] extends [never]
      ? {}
      : KeyReads<Rows, Relations, RootTable, never, UniqueKeys>
    : KeyReads<Rows, Relations, RootTable, KeyNames, UniqueKeys>);
type KeyReads<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  RootTable extends string,
  KeyNames extends StringKeys<Rows[RootTable]>,
  UniqueKeys,
> = {
  /**
   * The row with this primary key, or with a unique key given by its columns
   * (`get({ email })`); rejects with `NotFoundError` when there is none.
   */
  readonly get: KeyRead<
    Rows,
    Relations,
    RootTable,
    KeyNames,
    UniqueKeys,
    never
  >;
  /** The row with this primary key or unique key (`find({ email })`), or `null`. */
  readonly find: KeyRead<
    Rows,
    Relations,
    RootTable,
    KeyNames,
    UniqueKeys,
    null
  >;
};
/** A key as an object of its columns: the primary key or any unique key. */
type KeyObject<Row, KeyNames extends keyof Row, UniqueKeys> =
  | ([KeyNames] extends [never] ? never : KeyColumns<Row, KeyNames>)
  | {
      [Name in keyof UniqueKeys]: KeyColumns<Row, UniqueKeys[Name] & keyof Row>;
    }[keyof UniqueKeys];
/**
 * The columns of one key and no others: a key is tried as a whole, so a column
 * beside it would name no key at all. `get()` and `find()` read the row
 * rather than build a query, so this form takes no `prepare()` parameter;
 * `byId()` and `by` do.
 */
type KeyColumns<Row, Names extends keyof Row> = {
  readonly [Name in Names]: WriteValue<NonNullable<Row[Name]>>;
} & { readonly [Other in Exclude<keyof Row, Names>]?: Inherited<Other> };
/** `get()` / `find()`: the whole row, or the fields a shape selects. */
type KeyRead<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  RootTable extends string,
  KeyNames extends StringKeys<Rows[RootTable]>,
  UniqueKeys,
  Missing,
> = {
  /**
   * One row by its key: the primary key's value, or an object of the columns
   * of the primary key or of one unique key. `get()` rejects with
   * `NotFoundError` when there is none, `find()` resolves to `null`. A shape
   * as the second argument selects fields. Not `findUnique({ where })`.
   *
   * @example
   * const post = await db.posts.get(1);
   * const user = await db.users.find({ email: "ada@x.io" }, ({ id, name }) => ({ id, name }));
   */
  (
    value:
      | LookupKey<Rows[RootTable], KeyNames>
      | KeyObject<Rows[RootTable], KeyNames, UniqueKeys>,
  ): Promise<ProjectionRow<QueryColumns<Rows[RootTable]>> | Missing>;
  <const Shape extends Record<string, unknown>>(
    value:
      | LookupKey<Rows[RootTable], KeyNames>
      | KeyObject<Rows[RootTable], KeyNames, UniqueKeys>,
    shape: (
      columns: NoInfer<RelatedColumns<Rows, Relations, RootTable>>,
      tools: NoInfer<
        ProjectionTools<
          Rows,
          Relations,
          RelatedColumns<Rows, Relations, RootTable>
        >
      >,
    ) => Shape & ValidShape<Shape>,
  ): Promise<ProjectionRow<ShapeSelection<Shape>> | Missing>;
};
export type KeyLookup<
  Rows extends SchemaRows,
  Relations extends SchemaRelations,
  TableName extends string,
  Insert extends Record<string, unknown>,
> = Query<
  QueryColumns<Rows[TableName]>,
  TableName,
  Rows,
  Relations,
  RootScope<Rows, TableName>
> &
  Pick<
    TableMutations<
      Rows[TableName],
      Insert,
      TableName,
      keyof Relations[TableName] & string,
      RelatedColumns<Rows, Relations, TableName>
    >,
    "update" | "delete"
  >;
/** A prepared parameter for a key: a `bigint` key also takes an `int` one. */
type KeyParameter<Value> =
  | Parameter<Value>
  | (bigint extends Value ? Parameter<number> : never);
/** A key's value as a filter takes it: a `bigint` key also accepts a safe integer. */
type LookupKey<Row, KeyNames extends keyof Row> = {
  [Name in KeyNames]: [Exclude<KeyNames, Name>] extends [never]
    ? WriteValue<NonNullable<Row[Name]>> | KeyParameter<NonNullable<Row[Name]>>
    : {
        [Key in KeyNames]:
          | WriteValue<NonNullable<Row[Key]>>
          | KeyParameter<NonNullable<Row[Key]>>;
      };
}[KeyNames];

export type RuntimeScope = Record<
  string,
  Record<string, QueryColumn<unknown, string>>
>;

import type { QueryReference } from "../plan/types";
import type { IsDecimalText, TsVector, Vector } from "../../schema/column";
import type { Inherited } from "../../schema/infer";
import type {
  COLUMN_TRAITS,
  SCALAR_VALUE,
  FloatTraits,
  TraitsOf,
  StoredValue,
  SelectedColumn,
  ExpressionValue,
  Predicate,
  Ordering,
} from "./nodes";

/**
 * A `numeric` value: decimal text such as `"202.10"`, kept exact, or one of
 * the three values a numeric holds that are not finite numbers. Plain strings
 * are accepted wherever a decimal is written or compared.
 */
export type Decimal = `${number}` | "NaN" | "Infinity" | "-Infinity";

/**
 * A value to compare with: the stored form, safe integers for bigint and any
 * string for decimals (as their codecs accept), or a column of either type;
 * a bigint also compares with a number column or prepared parameter.
 */
export type Comparable<Stored, Value = Stored> =
  | Literal<Stored>
  | SelectedColumn<Stored | null>
  | SelectedColumn<Value | null>
  | (bigint extends NonNullable<Stored>
      ? SelectedColumn<number | null>
      : never);
/**
 * A literal a column's codec encodes: its stored form, safe integers for
 * bigint, any string for decimals (not for enum labels that look numeric),
 * a plain number array for a vector.
 */
export type Literal<Stored> =
  | NonNullable<Stored>
  | (bigint extends NonNullable<Stored> ? number : never)
  | (IsDecimalText<NonNullable<Stored>> extends true ? string : never)
  | ([NonNullable<Stored>] extends [Vector] ? readonly number[] : never);
/** The stored form of an expression's value. */
export type StoredOf<Expression> = StoredValue<
  ExpressionValue<Expression>,
  TraitsOf<Expression>
>;

/** Values arithmetic works on: integers and floats, bigints and decimals. */
export type ArithmeticValue = number | bigint | Decimal;
/** Whether arithmetic works on a value: numbers, bigints and decimal text, not text that looks numeric. */
export type Computable<Value> =
  NonNullable<Value> extends number | bigint
    ? true
    : IsDecimalText<NonNullable<Value>>;
/**
 * Whether each member of a value is summable: null, numbers, bigints and
 * decimal text. A decimal is tested whole: its members alone (`"NaN"`) are
 * ordinary labels.
 */
export type SummableValue<Value> = [
  Exclude<Value, null | number | bigint>,
] extends [never]
  ? true
  : IsDecimalText<Exclude<Value, null | number | bigint>>;
/** sum() and average() add numbers, bigints and decimals; enum labels such as "1" are text. */
export type Summable<Expression> =
  Expression extends SelectedColumn<infer Value>
    ? false extends SummableValue<Value>
      ? "sum() and average() need a number, bigint or numeric expression"
      : unknown
    : unknown;
/** A number, bigint, decimal text or numeric column on the right of an operator. */
export type ArithmeticOperand =
  | number
  | bigint
  | string
  | SelectedColumn<ArithmeticValue | null>;
/**
 * How a value computes in arithmetic: an exact decimal, a 64-bit integer, a
 * 32-bit integer or a double. JSON values and float columns compute as doubles.
 */
export type NumericKind<Value, Traits> = Traits extends {
  readonly numeric: "json";
}
  ? "float"
  : IsDecimalText<NonNullable<Value>> extends true
    ? "decimal"
    : NonNullable<Value> extends bigint
      ? "bigint"
      : Traits extends FloatTraits
        ? "float"
        : "integer";
/** A JavaScript number takes the other side's kind; decimal text is a decimal. */
export type OperandKind<Operand, Left> =
  Operand extends SelectedColumn<infer Value>
    ? NumericKind<Value, TraitsOf<Operand>>
    : Operand extends string
      ? "decimal"
      : Operand extends bigint
        ? "bigint"
        : Left;
/** PostgreSQL's promotion: a decimal makes a decimal, then floats, then bigint. */
export type Promoted<Kinds> = "decimal" extends Kinds
  ? "decimal"
  : "float" extends Kinds
    ? "float"
    : "bigint" extends Kinds
      ? "bigint"
      : "integer";
export type Operation = "plus" | "minus" | "multiply" | "divide" | "quotient";
/** divide() never truncates: integers and bigints divide as exact decimals. */
export type ResultKind<Kind, Name extends Operation> = Name extends "divide"
  ? Kind extends "float"
    ? "float"
    : "decimal"
  : Kind;
export type KindValue<Kind> = Kind extends "decimal"
  ? Decimal
  : Kind extends "bigint"
    ? bigint
    : number;
export type ArithmeticColumn<
  Stored,
  Traits,
  Operand,
  OutputName extends string,
  Name extends Operation,
> =
  ResultKind<
    Promoted<
      | NumericKind<Stored, Traits>
      | OperandKind<Operand, NumericKind<Stored, Traits>>
    >,
    Name
  > extends infer Kind
    ? QueryColumn<
        KindValue<Kind> | NullWhen<Stored> | NullWhen<OperandOf<Operand>>,
        OutputName,
        Kind extends "float" ? FloatTraits : {}
      >
    : never;
/**
 * A `sql<Value>` template's SQL type is unknown, so arithmetic cannot type it;
 * a text column (an enum labelled "1") is no number.
 */
export type TypedOperand<Operand> = Operand extends {
  readonly [COLUMN_TRAITS]: { readonly numeric: "raw" };
}
  ? "a raw sql template needs a SQL type: write it as sql.of(column)"
  : Operand extends SelectedColumn<infer Value>
    ? Computable<Value> extends true
      ? unknown
      : "an operand needs a number, bigint or numeric column"
    : unknown;
/**
 * Marks a `date` column or expression, such as `today()`: a calendar date,
 * read as text (its value type is `string`), which an interval moves.
 */
export type DateTraits = { readonly date: true };
/**
 * What moves a date or a timestamp: PostgreSQL interval text (`"7 days"`,
 * `"1 month"`, `"1 day 02:00:00"`), or an interval column, expression or
 * prepared parameter.
 */
export type IntervalOperand = string | SelectedColumn<string | null>;
/** Whether an interval moves a value: a timestamp (read as a Date) or a date expression. */
export type Movable<Stored, Traits> = [NonNullable<Stored>] extends [never]
  ? false
  : [NonNullable<Stored>] extends [Date]
    ? true
    : Traits extends DateTraits
      ? true
      : false;
export type Arithmetic<
  Stored,
  Traits,
  OutputName extends string,
  Name extends Operation,
> = Traits extends { readonly numeric: "raw" }
  ? (
      requires: `${Name}() needs a SQL type: write raw SQL as sql.of(column)`,
    ) => never
  : Computable<Stored> extends true
    ? <const Operand extends ArithmeticOperand>(
        value: Operand & TypedOperand<Operand>,
      ) => ArithmeticColumn<Stored, Traits, Operand, OutputName, Name>
    : Name extends "plus" | "minus"
      ? Movable<Stored, Traits> extends true
        ? <const Interval extends IntervalOperand>(
            interval: Interval,
          ) => QueryColumn<
            Stored | NullWhen<OperandOf<Interval>>,
            OutputName,
            Traits
          >
        : (
            requires: `${Name}() needs a number, bigint or numeric column`,
          ) => never
      : (
          requires: `${Name}() needs a number, bigint or numeric column`,
        ) => never;

/**
 * Whether a stored value is text, which the String methods work on: a string
 * that is not a set of labels (an enum), a decimal or a tsvector. A uuid, a
 * date, an interval and an inet are typed `string` like text, so the types
 * cannot tell them apart; they are refused when the query is built.
 */
export type IsText<Stored> =
  IsAny<Stored> extends false
    ? [NonNullable<Stored>] extends [never]
      ? false
      : [NonNullable<Stored>] extends [string]
        ? [NonNullable<Stored>] extends [TsVector]
          ? false
          : IsDecimalText<NonNullable<Stored>> extends true
            ? false
            : {} extends { [Label in NonNullable<Stored> & string]: 1 }
              ? true
              : false
        : false
    : true;
/**
 * Whether a type is `any`, written with the type on the checked side: two
 * uses of it then compare as one type inside a generic function.
 */
type IsAny<Value> = (Value extends never ? true : false) extends false
  ? false
  : true;
/**
 * What a String method takes where JavaScript takes a string: a string, or a
 * text column, expression or prepared parameter.
 */
export type TextOperand = string | SelectedColumn<string | null>;
/** `{ ignoreCase: true }` matches letters in either case (ILIKE). */
export type TextMatchOptions = { readonly ignoreCase?: boolean };
/** `startsWith()`, `endsWith()` and `includes()` of a text column or expression. */
export type TextMatch<Stored, Name extends string> =
  IsText<Stored> extends true
    ? (text: TextOperand, options?: TextMatchOptions) => Predicate
    : (requires: `${Name}() needs a text column or expression`) => never;
/**
 * A String method that returns the text changed: NULL text stays NULL. It
 * takes no argument to hold the reason it is refused, so the reason is the
 * `this` a call of it would need.
 */
export type TextChange<Stored, OutputName extends string, Name extends string> =
  IsText<Stored> extends true
    ? () => QueryColumn<string | NullWhen<Stored>, OutputName>
    : (this: `${Name}() needs a text column or expression`) => never;

/** How the query text is parsed: PostgreSQL's web search syntax, plain words, a phrase, or raw tsquery syntax. */
export type SearchMode = "websearch" | "plain" | "phrase" | "raw";
export type SearchWeight = "A" | "B" | "C" | "D";

export type SearchOptions = {
  /** Text search configuration (default: simple). */
  readonly language?: string;
  readonly mode?: SearchMode;
};

export type SearchRankOptions = SearchOptions & {
  /** PostgreSQL normalization bitmask (0-63): document length and unique-word corrections. */
  readonly normalization?: number;
  /** Weight multipliers in PostgreSQL's order: D, C, B, A. */
  readonly weights?: readonly [number, number, number, number];
  /** Use ts_rank_cd(), which rewards close matches. */
  readonly coverDensity?: boolean;
};

export type SearchHeadlineOptions = SearchOptions & {
  readonly startSel?: string;
  readonly stopSel?: string;
  readonly maxWords?: number;
  readonly minWords?: number;
  readonly shortWord?: number;
  readonly highlightAll?: boolean;
  readonly maxFragments?: number;
  readonly fragmentDelimiter?: string;
};

export type SearchHeadlineText = Readonly<
  Omit<SearchHeadlineOptions, "language" | "mode">
>;

export type SearchDocumentOptions = {
  readonly language?: string;
};

export type SearchPart = SelectedColumn<string | null>;

/** One expression, several, or expressions grouped by weight. */
export type SearchDocumentParts =
  | SearchPart
  | readonly SearchPart[]
  | { readonly [Weight in SearchWeight]?: SearchPart | readonly SearchPart[] };

export type EnumerationPredicates<Value> =
  string extends NonNullable<Value>
    ? {}
    : { readonly [Name in Extract<NonNullable<Value>, string>]: Predicate };

export type Equality<Stored, Value> = ((
  value: Comparable<Stored, Value> | null,
) => Predicate) &
  EnumerationPredicates<Stored>;

export type MatchBranch =
  | string
  | number
  | bigint
  | boolean
  | Date
  | null
  | SelectedColumn;

/**
 * Literal branches take the SQL type of the column branches and decode as
 * those columns do (`0` next to a bigint column reads `0n`); literals alone
 * keep their own type.
 */
export type MatchValue<Branch> = [Extract<Branch, SelectedColumn>] extends [
  never,
]
  ? Branch
  : ExpressionValue<Extract<Branch, SelectedColumn>> | Extract<Branch, null>;
/**
 * The values match() needs a branch for: every label of an enum. A decimal
 * has no list of values: any number text may be a branch, and so may `"NaN"`
 * and the infinities, none of them required.
 */
export type MatchLabels<Stored> =
  IsDecimalText<NonNullable<Stored>> extends true
    ? `${number}`
    : Extract<NonNullable<Stored>, string>;
export type LiteralKind<Branch> = Branch extends string
  ? "string"
  : Branch extends number
    ? "number"
    : Branch extends bigint
      ? "bigint"
      : Branch extends boolean
        ? "boolean"
        : Branch extends Date
          ? "Date"
          : never;
export type IsUnion<Member, All = Member> = Member extends All
  ? [All] extends [Member]
    ? false
    : true
  : never;
/** Without a column branch, the literals must share one JavaScript type (null aside). */
export type MatchLiterals<Branch> = [Extract<Branch, SelectedColumn>] extends [
  never,
]
  ? true extends IsUnion<LiteralKind<Branch>>
    ? { readonly "match() literal branches need one type": never }
    : unknown
  : unknown;

/**
 * A CASE takes the SQL type of its column branches; number literals alone are
 * double precision.
 */
export type MatchTraits<Branch> = [Extract<Branch, SelectedColumn>] extends [
  never,
]
  ? [Extract<Branch, number>] extends [never]
    ? {}
    : FloatTraits
  : TraitsOf<Extract<Branch, SelectedColumn>>;

export type JsonKey<Value> =
  NonNullable<Value> extends readonly unknown[]
    ? number
    : NonNullable<Value> extends object
      ? keyof NonNullable<Value> & string
      : never;

export type JsonSubset<Value> = Value extends readonly (infer Item)[]
  ? readonly JsonSubset<Item>[]
  : Value extends object
    ? { [Name in keyof Value]?: JsonSubset<Value[Name]> | Inherited<Name> }
    : Value;

export type PathValue<
  Value,
  Path extends readonly (string | number)[],
> = Path extends readonly [
  infer Key,
  ...infer Rest extends readonly (string | number)[],
]
  ? Key extends keyof NonNullable<Value>
    ? PathValue<NonNullable<Value>[Key], Rest>
    : never
  : Value;

export type ValidPath<
  Value,
  Path extends readonly (string | number)[],
> = Path extends readonly [
  infer Key,
  ...infer Rest extends readonly (string | number)[],
]
  ? Key extends JsonKey<Value> & keyof NonNullable<Value>
    ? readonly [Key, ...ValidPath<NonNullable<Value>[Key], Rest>]
    : never
  : readonly [];

/** What `set()` writes at a path: the JSON value there, or a column or expression of it. */
export type JsonSetValue<Value> =
  | Exclude<Value, undefined>
  | SelectedColumn<Exclude<Value, undefined>>;

/** A path into JSON: the stored JSON value at the path. */
export type JsonPathColumn<
  Stored,
  Traits,
  Path extends readonly (string | number)[],
  OutputName extends string,
> = QueryColumn<
  Exclude<PathValue<Stored, Path>, undefined> | null,
  OutputName,
  PathTraits<Traits, PathValue<Stored, Path>>
>;
/** One step into a nested result: a row of a collection, or a field. */
export type StepValue<Value, Key> =
  NonNullable<Value> extends readonly (infer Row)[]
    ? Key extends number
      ? Row
      : never
    : Key extends keyof NonNullable<Value>
      ? NonNullable<Value>[Key]
      : never;
export type StepTraits<Value, Traits, Fields, Key> =
  NonNullable<Value> extends readonly unknown[]
    ? Traits
    : Key extends keyof Fields
      ? Fields[Key]
      : {};
/**
 * A path into a nested result reads each field with its codec and traits: a
 * jsonb(schema) field reads its output and compares its input, like the
 * column; inside the field, the path reads the stored JSON. An index into an
 * array of a jsonb(schema) reaches a whole element, which is read through
 * the schema as the column's elements are; a longer path goes inside the
 * element and reads the stored JSON there.
 */
export type PathColumn<
  Value,
  Traits,
  Path extends readonly (string | number)[],
  OutputName extends string,
> = Path extends readonly [
  infer Key,
  ...infer Rest extends readonly (string | number)[],
]
  ? Traits extends { readonly fields: infer Fields }
    ? PathColumn<
        StepValue<Value, Key>,
        StepTraits<Value, Traits, Fields, Key>,
        Rest,
        OutputName
      >
    : Traits extends { readonly element: infer Element }
      ? PathColumn<StepValue<Value, Key>, Element, Rest, OutputName>
      : JsonPathColumn<StoredValue<Value, Traits>, Traits, Path, OutputName>
  : QueryColumn<
      Exclude<Value, undefined> | null,
      OutputName,
      NonNullable<Value> extends number
        ? Traits extends { readonly numeric: "json" }
          ? Traits
          : FloatTraits
        : Traits
    >;

/**
 * A number reached with a path computes as double precision. Inside JSON (a
 * jsonb column or raw SQL) every number does, and deeper paths stay JSON; a
 * nested result's bigint and decimal fields keep their SQL types.
 */
export type PathTraits<Traits, Value> =
  NonNullable<Value> extends number
    ? FloatTraits
    : Traits extends { readonly numeric: "json" | "raw" }
      ? NonNullable<Value> extends object | bigint
        ? { readonly numeric: "json" }
        : IsDecimalText<NonNullable<Value>> extends true
          ? { readonly numeric: "json" }
          : {}
      : {};

/** pgvector distance operators: Euclidean, cosine, negative inner product and taxicab. */
export type VectorOperator = "<->" | "<=>" | "<#>" | "<+>";

/** A vector operand: a plain embedding, a vector column or expression, or a prepared parameter. */
export type VectorQuery<Value> =
  | readonly number[]
  | Vector
  | SelectedColumn<Vector | null>
  | SelectedColumn<Value | null>;

/** `null` when a value can be null: strict SQL functions and operators return NULL then. */
export type NullWhen<Value> = null extends Value ? null : never;
/** The value a column, expression or literal operand stands for. */
export type OperandOf<Operand> =
  Operand extends SelectedColumn<infer Value> ? Value : Operand;

export type Distance<Value, Name extends string> =
  NonNullable<Value> extends Vector
    ? <const Query extends VectorQuery<Value>>(
        query: Query,
      ) => QueryColumn<
        number | NullWhen<Value> | NullWhen<OperandOf<Query>>,
        Name,
        FloatTraits
      >
    : never;

/** A full-text query: text, or a text column or expression. */
export type SearchQuery = string | SelectedColumn<string | null>;

/**
 * A column or SQL expression: selected for a `Value`, compared, filtered and
 * computed in its stored SQL form (see `ColumnTraits`).
 */
export type QueryColumn<
  Value,
  OutputName extends string,
  Traits = {},
> = SelectedColumn<Value, OutputName> & {
  readonly [COLUMN_TRAITS]: Traits;
} & ColumnMethods<Value, OutputName, Traits, StoredValue<Value, Traits>>;

declare const BOOLEAN_VALUE: unique symbol;
/**
 * A boolean column or expression, which is a condition by itself: `where:
 * archived` holds where it is true, as `archived.is(true)` does. The mark is
 * computed from the value rather than read off it, so a `sql` template
 * without a type does not take `boolean` from the place it stands in: only
 * `sql<boolean>` is a condition for the compiler.
 */
export interface BooleanColumn {
  readonly [BOOLEAN_VALUE]: true;
}
/** Whether a value is boolean (and nothing else, NULL aside). */
export type IsBoolean<Value> = [NonNullable<Value>] extends [never]
  ? false
  : [NonNullable<Value>] extends [boolean]
    ? true
    : false;

export type ColumnMethods<Value, OutputName extends string, Traits, Stored> = {
  /** In the types only: whether the column is a condition by itself. */
  readonly [BOOLEAN_VALUE]: IsBoolean<Stored>;
  /**
   * A value inside a JSON column, by its keys and array positions, checked
   * against the column's type; compare or select it like a column.
   *
   * @example
   * db.posts({ where: ({ meta }) => meta.path("theme").is("dark") });
   */
  readonly path: NonNullable<Stored> extends Vector
    ? never
    : <const Path extends readonly [string | number, ...(string | number)[]]>(
        ...path: Path & ValidPath<Stored, Path>
      ) => PathColumn<Value, Traits, Path, OutputName>;
  /**
   * `jsonb_set(column, path, value)`: the JSON with one key replaced, or added
   * when its parent exists; the other keys stay. A NULL column stays NULL
   * and a JSON null stays JSON null.
   */
  readonly set: NonNullable<Stored> extends Vector
    ? never
    : NonNullable<Stored> extends object
      ? {
          /**
           * The JSON with one key set and the others kept; assign it in `update()`.
           * An array as the first argument is a path: `set(["a", "b"], value)`.
           *
           * @example
           * db.posts.byId(1).update(({ meta }) => ({ meta: meta.set("theme", "dark") }));
           */
          <const Key extends JsonKey<Stored> & keyof NonNullable<Stored>>(
            key: Key,
            value: JsonSetValue<NonNullable<Stored>[Key]>,
          ): QueryColumn<Value, OutputName, Traits>;
          <
            const Path extends readonly [
              string | number,
              ...(string | number)[],
            ],
          >(
            path: Path & ValidPath<Stored, Path>,
            value: JsonSetValue<PathValue<Stored, Path>>,
          ): QueryColumn<Value, OutputName, Traits>;
        }
      : never;
  /**
   * `column @> value` of an array or a JSON value; text has `includes()`.
   *
   * @example
   * db.posts({ where: ({ meta }) => meta.contains({ theme: "dark" }) });
   */
  readonly contains: NonNullable<Stored> extends Vector
    ? never
    : NonNullable<Stored> extends object
      ? (
          value:
            | JsonSubset<NonNullable<Stored>>
            | SelectedColumn<Stored>
            | SelectedColumn<Value>,
        ) => Predicate
      : IsText<Stored> extends true
        ? // An untyped value (`any`) keeps the contains() above.
          IsAny<Stored> extends false
          ? (
              requires: "contains() compares arrays and JSON: to find text inside text write includes()",
            ) => never
          : never
        : never;
  /**
   * `$1 = ANY(column)` for array columns.
   *
   * @example
   * const { files } = schema({ files: table({ id: int.auto, labels: text.array }) });
   * files({ where: ({ labels }) => labels.has("sql") });
   */
  readonly has: NonNullable<Stored> extends Vector
    ? never
    : NonNullable<Stored> extends readonly (infer Element)[]
      ? (value: Literal<Element> | SelectedColumn<Element | null>) => Predicate
      : never;
  /**
   * `column && $1`: the arrays share at least one element.
   *
   * @example
   * const { files } = schema({ files: table({ id: int.auto, labels: text.array }) });
   * files({ where: ({ labels }) => labels.overlaps(["bun", "deno"]) });
   */
  readonly overlaps: NonNullable<Stored> extends Vector
    ? never
    : NonNullable<Stored> extends readonly unknown[]
      ? (
          values:
            | NonNullable<Stored>
            | SelectedColumn<Stored>
            | SelectedColumn<Value>,
        ) => Predicate
      : never;
  /**
   * `cardinality(column)` of an array column.
   *
   * @example
   * const { files } = schema({ files: table({ id: int.auto, labels: text.array }) });
   * files({ where: ({ labels }) => labels.length().above(2) });
   */
  readonly length: NonNullable<Stored> extends Vector
    ? never
    : NonNullable<Stored> extends readonly unknown[]
      ? () => QueryColumn<
          number | (null extends Stored ? null : never),
          OutputName
        >
      : never;
  /** `column <-> query`: Euclidean (L2) distance; pgvector. */
  readonly l2Distance: Distance<Value, "l2Distance">;
  /**
   * `column <=> query`: cosine distance (0 = same direction, 2 = opposite); pgvector.
   *
   * @example
   * import { vector } from "symmetria/vector";
   * const { notes } = schema({ notes: table({ id: int.auto, embedding: vector(3) }) });
   * notes({ orderBy: ({ embedding }) => embedding.cosineDistance([0, 1, 0]).ascending, limit: 5 });
   */
  readonly cosineDistance: Distance<Value, "cosineDistance">;
  /** `column <#> query`: PostgreSQL's NEGATIVE inner product, so smaller is more similar; pgvector. */
  readonly innerProduct: Distance<Value, "innerProduct">;
  /** `column <+> query`: taxicab (L1) distance; pgvector 0.7+. */
  readonly l1Distance: Distance<Value, "l1Distance">;
  /**
   * Full-text match: `to_tsvector(language, column) @@ websearch_to_tsquery(language, query)`; a tsvector is matched directly.
   *
   * @example
   * db.posts({ where: ({ title }) => title.search("typed sql") });
   */
  readonly search: NonNullable<Stored> extends string
    ? (query: SearchQuery, options?: SearchOptions) => Predicate
    : never;
  /**
   * `ts_rank(...)` (or `ts_rank_cd`) for ordering full-text matches; NULL text or query ranks NULL.
   *
   * @example
   * db.posts({ orderBy: ({ title }) => title.searchRank("typed sql").descending, limit: 10 });
   */
  readonly searchRank: NonNullable<Stored> extends string
    ? <const Query extends SearchQuery>(
        query: Query,
        options?: SearchRankOptions,
      ) => QueryColumn<
        number | NullWhen<Stored> | NullWhen<OperandOf<Query>>,
        "searchRank",
        FloatTraits
      >
    : never;
  /**
   * `ts_headline(...)`: the text with matches highlighted; text columns only.
   *
   * @example
   * db.posts(({ title }) => ({ hit: title.searchHeadline("sql") }));
   */
  readonly searchHeadline: NonNullable<Stored> extends string
    ? NonNullable<Stored> extends TsVector
      ? never
      : <const Query extends SearchQuery>(
          query: Query,
          options?: SearchHeadlineOptions,
        ) => QueryColumn<
          string | NullWhen<Stored> | NullWhen<OperandOf<Query>>,
          "searchHeadline"
        >
    : never;
  /**
   * Equal to the value (`=`); `is(null)` is `IS NULL`. An enum's members are
   * also properties: `state.is.published`. Not `=== value`, not `eq()`.
   *
   * @example
   * db.posts({ where: ({ editorId }) => editorId.is(null) }); // => "editor_id" IS NULL
   */
  readonly is: Equality<Stored, Value>;
  /**
   * Not equal to the value (`<>`); `isNot(null)` is `IS NOT NULL`.
   *
   * @example
   * db.posts({ where: ({ state }) => state.isNot("draft") }); // => "state" <> $1
   */
  readonly isNot: Equality<Stored, Value>;
  /**
   * Exhaustive enum mapping to a SQL CASE; a NULL input produces NULL.
   *
   * @example
   * db.posts(({ state }) => ({ label: state.match({ draft: "Draft", published: "Live" }) }));
   */
  readonly match: NonNullable<Stored> extends string
    ? string extends NonNullable<Stored>
      ? never
      : <const Branches extends Record<MatchLabels<Stored>, MatchBranch>>(
          branches: Branches &
            Record<Exclude<keyof Branches, NonNullable<Stored>>, never> &
            MatchLiterals<Branches[keyof Branches]>,
        ) => QueryColumn<
          MatchValue<Branches[keyof Branches]> | NullWhen<Stored>,
          OutputName,
          MatchTraits<Branches[keyof Branches]>
        >
    : never;
  /**
   * The column or expression under another output name, where a list of
   * columns is taken. In an object projection the key is the name.
   *
   * @example
   * db.users.insert({ email: "ada@x.io", name: "Ada" }).returning((row) => [row.id.as("key")]);
   */
  readonly as: <const AliasName extends string>(
    name: AliasName,
  ) => QueryColumn<Value, AliasName, Traits>;
  /**
   * Greater than the value (`>`). A comparison is a method: not
   * `{ gt: 10 }`, not `gt(views, 10)`, not `views > 10`.
   *
   * @example
   * db.posts({ where: ({ views }) => views.above(10) }); // => "views" > $1
   */
  readonly above: (value: Comparable<Stored, Value>) => Predicate;
  /**
   * Greater than or equal to the value (`>=`). Not `{ gte: 10 }`.
   *
   * @example
   * db.posts({ where: ({ views }) => views.atLeast(10) }); // => "views" >= $1
   */
  readonly atLeast: (value: Comparable<Stored, Value>) => Predicate;
  /**
   * Less than the value (`<`). Not `{ lt: 10 }`, not `views < 10`.
   *
   * @example
   * db.posts({ where: ({ views }) => views.below(10) }); // => "views" < $1
   */
  readonly below: (value: Comparable<Stored, Value>) => Predicate;
  /**
   * Less than or equal to the value (`<=`). Not `{ lte: 10 }`.
   *
   * @example
   * db.posts({ where: ({ views }) => views.atMost(10) }); // => "views" <= $1
   */
  readonly atMost: (value: Comparable<Stored, Value>) => Predicate;
  /**
   * Differs from the value, with NULL counted as a value
   * (`IS DISTINCT FROM`); `isNot()` never matches a NULL.
   *
   * @example
   * db.posts({ where: ({ editorId }) => editorId.isDistinctFrom(7) }); // => IS DISTINCT FROM $1
   */
  readonly isDistinctFrom: (
    value: Comparable<Stored, Value> | null,
  ) => Predicate;
  /**
   * Equal to one of the values (`IN`), or to a row of a query that selects
   * one column; that query's NULLs never match. Not `{ in: [...] }`.
   *
   * @example
   * db.posts({ where: ({ state }) => state.in(["draft", "published"]) }); // => "state" IN ($1, $2)
   */
  readonly in: (
    values:
      | readonly Comparable<Stored, Value>[]
      | ScalarQuery<Stored | null>
      | ScalarQuery<Value | null>,
  ) => Predicate;
  /**
   * Equal to none of the values (`NOT IN`). As in SQL, a query that returns
   * a NULL matches no row; a `null` in a list is refused.
   *
   * @example
   * db.posts({ where: ({ id }) => id.notIn([1, 2]) }); // => "id" NOT IN ($1, $2)
   */
  readonly notIn: (
    values:
      | readonly Comparable<Stored, Value>[]
      | ScalarQuery<Stored | null>
      | ScalarQuery<Value | null>,
  ) => Predicate;
  /**
   * From `lower` to `upper`, both included (`BETWEEN`).
   *
   * @example
   * db.posts({ where: ({ views }) => views.between(10, 100) }); // => "views" BETWEEN $1 AND $2
   */
  readonly between: (
    lower: Comparable<Stored, Value>,
    upper: Comparable<Stored, Value>,
  ) => Predicate;
  /**
   * `LIKE` with a pattern of your own (`%` any text, `_` one character),
   * case-sensitive. For literal text use `startsWith()`, `endsWith()` or
   * `includes()`, which escape both.
   *
   * @example
   * db.posts({ where: ({ title }) => title.like("Re:%") }); // => "title" LIKE $1
   */
  readonly like: NonNullable<Stored> extends string
    ? (pattern: string | SelectedColumn<string | null>) => Predicate
    : (requires: "like() needs a text column") => never;
  /**
   * `ILIKE`: `like()` that matches letters in either case.
   *
   * @example
   * db.posts({ where: ({ title }) => title.ilike("%sql%") }); // => "title" ILIKE $1
   */
  readonly ilike: NonNullable<Stored> extends string
    ? (pattern: string | SelectedColumn<string | null>) => Predicate
    : (requires: "ilike() needs a text column") => never;
  /**
   * The text begins with the argument, read literally (`%` and `_` are
   * ordinary characters): `title.startsWith("re:")`. Case-sensitive like its
   * JavaScript namesake; `{ ignoreCase: true }` matches either case.
   *
   * @example
   * db.posts({ where: ({ title }) => title.startsWith("re:") }); // => "title" LIKE $1
   */
  readonly startsWith: TextMatch<Stored, "startsWith">;
  /**
   * The text ends with the argument, read literally.
   *
   * @example
   * db.posts({ where: ({ title }) => title.endsWith("?") }); // => "title" LIKE $1
   */
  readonly endsWith: TextMatch<Stored, "endsWith">;
  /**
   * The text holds the argument somewhere, read literally.
   *
   * @example
   * db.posts({ where: ({ title }) => title.includes("sql", { ignoreCase: true }) }); // => "title" ILIKE $1
   */
  readonly includes: TextMatch<Stored, "includes">;
  /**
   * `lower(text)`, in the database's collation.
   *
   * @example
   * db.users({ where: ({ email }) => email.toLowerCase().is("ada@x.io") }); // => lower("users"."email") = $1
   */
  readonly toLowerCase: TextChange<Stored, OutputName, "toLowerCase">;
  /** `upper(text)`, in the database's collation. */
  readonly toUpperCase: TextChange<Stored, OutputName, "toUpperCase">;
  /** `btrim(text)`: without the spaces at both ends (spaces only, not tabs or line breaks). */
  readonly trim: TextChange<Stored, OutputName, "trim">;
  /** `ltrim(text)`: without the spaces at the start. */
  readonly trimStart: TextChange<Stored, OutputName, "trimStart">;
  /** `rtrim(text)`: without the spaces at the end. */
  readonly trimEnd: TextChange<Stored, OutputName, "trimEnd">;
  /**
   * `text || part || …`: NULL when the text or any part is NULL, as SQL
   * concatenates; `coalesce(part, "")` keeps the rest.
   *
   * @example
   * db.users(({ name, email }) => ({ label: name.concat(" <", email, ">") }));
   */
  readonly concat: IsText<Stored> extends true
    ? <const Parts extends readonly TextOperand[]>(
        ...parts: Parts
      ) => QueryColumn<
        string | NullWhen<Stored> | NullWhen<OperandOf<Parts[number]>>,
        OutputName
      >
    : (requires: "concat() needs a text column or expression") => never;
  /**
   * `replace(text, from, to)`: every occurrence of `from`, both read literally.
   *
   * @example
   * db.posts(({ title }) => ({ slug: title.replaceAll(" ", "-") }));
   */
  readonly replaceAll: IsText<Stored> extends true
    ? <const From extends TextOperand, const To extends TextOperand>(
        from: From,
        to: To,
      ) => QueryColumn<
        | string
        | NullWhen<Stored>
        | NullWhen<OperandOf<From>>
        | NullWhen<OperandOf<To>>,
        OutputName
      >
    : (requires: "replaceAll() needs a text column or expression") => never;
  /**
   * `a + b`. A decimal operand makes a decimal, then a float, then a bigint.
   * A timestamp moves forward by an interval: `createdAt.plus("7 days")`.
   *
   * Not `{ increment: 1 }` and not `views + 1`.
   *
   * @example
   * db.posts.byId(1).update(({ views }) => ({ views: views.plus(1) }));
   */
  readonly plus: Arithmetic<Stored, Traits, OutputName, "plus">;
  /**
   * `a - b`, with the same promotion as plus(). A timestamp moves back by an
   * interval: `now().minus("7 days")`.
   *
   * @example
   * db.posts({ where: ({ createdAt }, { now }) => createdAt.above(now().minus("7 days")) });
   */
  readonly minus: Arithmetic<Stored, Traits, OutputName, "minus">;
  /**
   * `a * b`, such as `price.multiply(quantity)` for a decimal line total.
   *
   * @example
   * db.posts(({ price }) => ({ gross: price.multiply("1.2") }));
   */
  readonly multiply: Arithmetic<Stored, Traits, OutputName, "multiply">;
  /**
   * `a / b`, never truncated: integers, bigints and decimals divide as exact
   * decimals (`7 / 2` is `"3.5000000000000000"`), floats as floats. Dividing by
   * zero fails the query.
   *
   * @example
   * db.posts(({ views }) => ({ thousands: views.divide(1000) }));
   */
  readonly divide: Arithmetic<Stored, Traits, OutputName, "divide">;
  /**
   * Integer division, truncated toward zero: `7 / 2` is `3` in the integer
   * type (number, bigint, or `div()` for a decimal), and a float's quotient is
   * truncated too. Dividing by zero fails the query.
   */
  readonly quotient: Arithmetic<Stored, Traits, OutputName, "quotient">;
  /**
   * Sorts by the expression, smallest first (`ASC`); `.nullsFirst` or
   * `.nullsLast` after it places the NULLs. Not `asc(column)`.
   *
   * @example
   * db.posts({ orderBy: ({ title }) => title.ascending }); // => ORDER BY "posts"."title" ASC
   */
  readonly ascending: Ordering;
  /**
   * Sorts by the expression, largest first (`DESC`); `.nullsLast` after it
   * keeps the NULLs at the end. Not `desc(column)`.
   *
   * @example
   * db.posts({ orderBy: ({ price }) => price.descending.nullsLast }); // => "price" DESC NULLS LAST
   */
  readonly descending: Ordering;
  /** Short for `ascending`. */
  readonly asc: Ordering;
  /** Short for `descending`. */
  readonly desc: Ordering;
};

export interface ScalarQuery<Value> extends QueryReference {
  readonly [SCALAR_VALUE]: Value;
}

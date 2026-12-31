/**
 * Functions over expressions: boolean combinators, aggregates, `coalesce`, `dateTrunc` and search documents.
 */
import { freeze } from "../plan/freeze";
import { countCodec, codecFor, numericCodec } from "../codecs";
import type { QueryReference } from "../plan/types";
import { expressionSqlType, valueSqlType } from "../plan/metadata";
import type { TsVector } from "../../schema/column";
import {
  COLUMN_EXPRESSION,
  type TraitsOf,
  type ValueNode,
  type ExpressionDescription,
  type SelectedColumn,
  type ExpressionValue,
  type PredicateDescription,
  type Predicate,
} from "./nodes";
import type {
  BooleanColumn,
  Decimal,
  Literal,
  StoredOf,
  Summable,
  SearchWeight,
  SearchDocumentOptions,
  SearchDocumentParts,
  NullWhen,
  QueryColumn,
} from "./column-types";
import {
  predicate,
  readPredicate,
  readColumn,
  valueNode,
  readQuery,
  createExpression,
} from "./core";
import {
  castNode,
  isJsonValue,
  isTextType,
  jsonScalar,
  readsAsString,
} from "./arithmetic";
import { searchLanguage } from "./search";
import { truncation, zonedTruncation } from "./time";
import { windowExpression, type WindowExpression } from "./windows";

/**
 * Entries a predicate list skips: every value `cond && predicate` can produce
 * when `cond` is falsy, so `[q && title.ilike(q)]` compiles for
 * `q: string | undefined` and an empty string adds no filter.
 */
export type SkippedPredicate = undefined | null | false | "" | 0 | 0n;
/**
 * What stands where a condition is expected: a predicate, or a boolean
 * column or expression, which holds where it is true (`where: archived` is
 * `archived.is(true)`; NULL is left out, also under `not()`).
 *
 * @example
 * db.posts({ where: ({ author }) => author.active }); // => "active" = $1
 */
export type Condition = Predicate | BooleanColumn;
export type OptionalPredicate = Condition | SkippedPredicate;

/** Falsy entries are skipped; anything else must be a condition. */
export const presentPredicates = (
  conditions: readonly unknown[],
): readonly PredicateDescription[] =>
  freeze(
    conditions
      .filter((condition) => !!condition)
      .map((condition) => readPredicate(condition as Condition)),
  );

/**
 * AND of the given predicates; falsy entries (`undefined`, `null`, `false`, `""`, `0`, `0n`) are skipped. Empty is TRUE.
 *
 * A list in `where` is already AND; `and()` groups conditions inside
 * `or()`. Not `&&`, which is JavaScript's and not SQL's.
 *
 * @example
 * db.posts({ where: ({ state, views }, { and }) => and(state.is("published"), views.above(10)) });
 */
export const and = (...conditions: OptionalPredicate[]): Predicate =>
  predicate({
    kind: "group",
    operator: "AND",
    predicates: presentPredicates(conditions),
  });

/**
 * OR of the given predicates; falsy entries are skipped like in and(). Empty is FALSE.
 *
 * Not `||`, which is JavaScript's and sends one condition only, and not
 * `{ OR: [...] }`.
 *
 * @example
 * db.posts({
 *   where: ({ views, editorId }, { or }) => or(views.atLeast(100), editorId.isNot(null)),
 * }); // => ("posts"."views" >= $1 OR "posts"."editor_id" IS NOT NULL)
 */
export const or = (...conditions: OptionalPredicate[]): Predicate =>
  predicate({
    kind: "group",
    operator: "OR",
    predicates: presentPredicates(conditions),
  });

/**
 * A condition made from a value only when the value is given: `null` and
 * `undefined` skip it, `0` and `""` do not. For optional filters.
 *
 * @example
 * const least: number | undefined = 0;
 * db.posts({ where: ({ views }, { when }) => [when(least, (n) => views.atLeast(n))] }); // => "views" >= $1
 */
export const when = <Value, Result extends Condition = Predicate>(
  value: Value,
  callback: (value: NonNullable<Value>) => Result,
): Result | undefined =>
  value === null || value === undefined
    ? undefined
    : callback(value as NonNullable<Value>);

/**
 * NOT of a condition; of a boolean column, the rows where it is false (NULL stays out).
 *
 * Not `!condition`.
 *
 * @example
 * db.posts({ where: ({ author }, { not }) => not(author.active) });
 */
export const not = (value: Condition): Predicate =>
  predicate({ kind: "not", predicate: readPredicate(value) });

/**
 * `EXISTS (subquery)`: the rows for which a query finds anything. The
 * query selects a field and usually compares with the outer row. For a
 * declared relation, `relation.some()` says it shorter.
 *
 * @example
 * db.users({
 *   where: ({ id: user }, { exists }) =>
 *     exists(db.posts(({ id }) => ({ id }), { where: ({ authorId }) => authorId.is(user) })),
 * });
 */
export const exists = (query: QueryReference): Predicate =>
  predicate({ kind: "exists", query: readQuery(query), negated: false });

/**
 * `NOT EXISTS (subquery)`: the rows for which the query finds nothing. For
 * a declared relation, `relation.none()` says it shorter.
 */
export const notExists = (query: QueryReference): Predicate =>
  predicate({ kind: "exists", query: readQuery(query), negated: true });

/**
 * `COUNT(*)`, or with an expression the rows where it is not NULL; a
 * number. Beside plain columns it needs `groupBy`. A relation's rows are
 * counted with `relation.count()`, a query's rows with `query.count()`.
 *
 * @example
 * db.posts(({ state }, { count }) => ({ state, total: count() }), { groupBy: ({ state }) => [state] });
 */
export const count = (
  expression?: SelectedColumn,
): WindowExpression<number, "count"> =>
  windowExpression({
    node: freeze({
      kind: "aggregate",
      name: "COUNT",
      ...(expression ? { value: readColumn(expression).node } : {}),
    }),
    outputName: "count",
    codec: countCodec,
  });

/** `real` and `double precision`, in the spelling of `valueSqlType()`. */
export const isFloatType = (sqlType: string): boolean =>
  sqlType === "real" || sqlType === "double precision";

/**
 * What SUM and AVG read. A JSON number is added exactly, as numeric. The SQL
 * renders a float's result through its text (see `aggregateSql`), and decides
 * by the type the value's node has, a column's by its codec. A float that
 * only the expression's codec tells (a `customType()` with a float `base`
 * behind `coalesce()`, a path or a subquery) is cast to that base, which
 * changes no value and states the type.
 */
const summed = (expression: SelectedColumn): ValueNode => {
  const description = jsonScalar(readColumn(expression), "numeric");
  const { node, outputName } = description;
  const sqlType = valueSqlType(description);

  return isFloatType(sqlType) &&
    node.kind !== "column" &&
    !isFloatType(valueSqlType({ node, outputName }))
    ? castNode(node, sqlType)
    : node;
};

/**
 * The sum as decimal text: exact for integers, bigints and decimals, and for
 * a `real` or `double precision` the float PostgreSQL's own `sum()` gives.
 *
 * @example
 * db.posts(({ authorId, views }, { sum }) => ({ authorId, views: sum(views) }), {
 *   groupBy: ({ authorId }) => [authorId],
 * });
 */
export const sum = <
  Expression extends SelectedColumn<number | bigint | Decimal | null>,
>(
  expression: Expression & Summable<Expression>,
): WindowExpression<Decimal | null, "sum"> =>
  windowExpression({
    node: freeze({
      kind: "aggregate",
      name: "SUM",
      value: summed(expression),
      numeric: true,
    }),
    outputName: "sum",
    codec: numericCodec,
  });

/**
 * The average as decimal text, exact for integers, bigints and decimals;
 * `null` for no rows.
 *
 * @example
 * const { typical } = await db.posts.aggregate(({ views }, { average }) => ({ typical: average(views) }));
 */
export const average = <
  Expression extends SelectedColumn<number | bigint | Decimal | null>,
>(
  expression: Expression & Summable<Expression>,
): WindowExpression<Decimal | null, "average"> =>
  windowExpression({
    node: freeze({
      kind: "aggregate",
      name: "AVG",
      value: summed(expression),
      numeric: true,
    }),
    outputName: "average",
    codec: numericCodec,
  });

/** Types PostgreSQL orders without a MIN or MAX of their own, besides JSON and boolean. */
export const ELEMENT_ORDERED =
  /^(uuid|bytea|tsvector|vector|halfvec|(?:int4|int8|num|ts|tstz|date)(?:multi)?range)(\(|$)/;

/** A JSON value as jsonb: `json` has no equality or ordering. */
export const jsonbNode = (description: ExpressionDescription): ValueNode =>
  valueSqlType(description) === "json"
    ? castNode(description.node, "jsonb")
    : description.node;

/**
 * MIN or MAX in PostgreSQL's ordering of the value's type. Booleans use
 * bool_and / bool_or. JSON and the types of `ELEMENT_ORDERED` (uuid, bytea,
 * tsvector, vectors, ranges) have no MIN or MAX, so the first element of the
 * aggregated one-element arrays stands in, ordered by
 * the type's comparison: JSON orders objects above arrays above booleans above
 * numbers (numerically) above strings (textually), and skips JSON null like
 * SQL NULL.
 */
export const ordered = <Name extends "minimum" | "maximum">(
  expression: SelectedColumn,
  name: Name,
): WindowExpression<unknown, Name> => {
  const description = readColumn(expression);
  const sqlType = valueSqlType(description);
  const json = isJsonValue(description);

  return windowExpression({
    ...description,
    node: freeze({
      kind: "aggregate",
      name:
        sqlType === "boolean"
          ? name === "minimum"
            ? "BOOL_AND"
            : "BOOL_OR"
          : name === "minimum"
            ? "MIN"
            : "MAX",
      value: json ? jsonbNode(description) : description.node,
      ...(json
        ? { element: "json" as const }
        : ELEMENT_ORDERED.test(sqlType)
          ? { element: "value" as const }
          : {}),
    }),
    outputName: name,
  });
};

/** The smallest value, ignoring NULL (and JSON null); `null` for no rows. */
export const minimum = <Expression extends SelectedColumn>(
  expression: Expression,
): WindowExpression<
  ExpressionValue<Expression> | null,
  "minimum",
  TraitsOf<Expression>
> => ordered(expression, "minimum") as never;

/**
 * The largest value, ignoring NULL (and JSON null); `null` for no rows.
 *
 * @example
 * const { newest } = await db.posts.aggregate(({ createdAt }, { maximum }) => ({ newest: maximum(createdAt) }));
 */
export const maximum = <Expression extends SelectedColumn>(
  expression: Expression,
): WindowExpression<
  ExpressionValue<Expression> | null,
  "maximum",
  TraitsOf<Expression>
> => ordered(expression, "maximum") as never;

/** A JSON value with JSON null turned into SQL NULL, since both decode to null. */
export const withoutJsonNull = (
  description: ExpressionDescription,
): ValueNode => {
  const value: ValueNode = freeze({
    kind: "raw",
    parts: freeze(["NULLIF(", jsonbNode(description), ", 'null'::jsonb)"]),
    sqlType: "jsonb",
  });

  return valueSqlType(description) === "json" ? castNode(value, "json") : value;
};

/**
 * `IS NOT NULL`; a JSON value must also not be JSON null, which reads as null
 * as well. `whereNotNull()` narrows with it.
 */
export const notNullPredicate = (
  description: ExpressionDescription,
): PredicateDescription =>
  isJsonValue(description)
    ? {
        kind: "nullCheck",
        value: withoutJsonNull(description),
        negated: true,
      }
    : { kind: "nullCheck", value: description.node, negated: true };

/**
 * The value, or `fallback` where it is NULL (or JSON null): never null.
 *
 * @example
 * db.posts(({ title, editor }, { coalesce }) => ({ title, editor: coalesce(editor.name, "nobody") }));
 */
export const coalesce = function coalesce<Expression extends SelectedColumn>(
  expression: Expression,
  fallback:
    | Literal<StoredOf<Expression>>
    | SelectedColumn<NonNullable<ExpressionValue<Expression>>>,
): QueryColumn<
  NonNullable<ExpressionValue<Expression>>,
  "coalesce",
  TraitsOf<Expression>
> {
  // The types take two; from plain JavaScript a third was dropped without a
  // word, and the rows came back with NULL where the last fallback belonged.
  if (arguments.length !== 2) {
    throw new Error(
      `symmetria: coalesce() takes a value and one fallback, coalesce(value, fallback), not ${arguments.length} arguments${arguments.length > 2 ? "; for more, nest them: coalesce(a, coalesce(b, 0))" : ""}`,
    );
  }

  const description = readColumn(expression);
  const fallbackNode = valueNode(fallback, description.codec);
  // Text with an enum, uuid or date fallback: COALESCE needs one type.
  const textFallback =
    fallback !== null &&
    typeof fallback === "object" &&
    COLUMN_EXPRESSION in fallback &&
    isTextType(valueSqlType(description)) &&
    readsAsString(readColumn(fallback as SelectedColumn));

  return createExpression({
    ...description,
    node: freeze({
      kind: "coalesce",
      values: freeze([
        isJsonValue(description)
          ? withoutJsonNull(description)
          : description.node,
        textFallback ? castNode(fallbackNode, "text") : fallbackNode,
      ]),
    }),
    outputName: "coalesce",
  });
};

export const DATE_TRUNC_UNITS = [
  "microseconds",
  "milliseconds",
  "second",
  "minute",
  "hour",
  "day",
  "week",
  "month",
  "quarter",
  "year",
  "decade",
  "century",
  "millennium",
] as const;

/** A precision `date_trunc` cuts a timestamp down to. */
export type DateTruncUnit = (typeof DATE_TRUNC_UNITS)[number];

export type DateTruncOptions = {
  /**
   * The zone whose calendar decides where a day, week or month begins,
   * `"Europe/Berlin"`; the session's time zone without it. `timestamptz` only.
   */
  readonly timeZone?: string | SelectedColumn<string>;
};

/**
 * `date_trunc(unit, value)`: the start of the value's hour, day, month, …. A
 * `timestamptz` or `timestamp` keeps its type; a `date` becomes the
 * `timestamptz` of that start in the session's time zone, as in PostgreSQL.
 *
 * @example
 * db.posts(({ createdAt }, { dateTrunc, count }) => ({ month: dateTrunc("month", createdAt), n: count() }), {
 *   groupBy: (_, { selected }) => [selected.month],
 * });
 */
export const dateTrunc = <
  Expression extends SelectedColumn<Date | string | null>,
>(
  unit: DateTruncUnit,
  value: Expression,
  options: DateTruncOptions = {},
): QueryColumn<Date | NullWhen<ExpressionValue<Expression>>, "dateTrunc"> => {
  // The unit is written into the SQL text, so only the known names pass.
  if (!DATE_TRUNC_UNITS.includes(unit)) {
    throw new Error(
      `symmetria: dateTrunc() units are ${DATE_TRUNC_UNITS.join(", ")}`,
    );
  }

  const description = readColumn(value);
  const sqlType = expressionSqlType(description);
  const input = /^(timestamptz|timestamp|date)(\(\d\))?$/.exec(
    valueSqlType(description),
  )?.[1];

  if (!input) {
    throw new Error(
      `symmetria: dateTrunc() needs a timestamptz, timestamp or date value, not ${sqlType === "derived" ? "raw SQL of an unknown type; write it as sql.of(timestamptz)\`…\`" : sqlType}`,
    );
  }

  const { timeZone } = options;

  if (timeZone !== undefined && input !== "timestamptz") {
    throw new Error(
      `symmetria: dateTrunc() takes a timeZone for timestamptz values, not ${input}`,
    );
  }

  if (timeZone === "") {
    throw new Error("symmetria: dateTrunc() timeZone must be a zone name");
  }

  const result = input === "timestamp" ? "timestamp" : "timestamptz";
  const node: ValueNode = freeze({
    kind: "raw",
    parts: freeze([
      `date_trunc('${unit}', `,
      description.node,
      ...(timeZone === undefined
        ? []
        : [", ", valueNode(timeZone, codecFor("text")), "::text"]),
      ")",
    ]),
    sqlType: result,
  });

  return createExpression({
    // Without a zone of its own it cuts a timestamp of either type, so
    // now() inside it can be the time in UTC beside a timestamp column.
    // With a zone of its own it is one moment in any session.
    node:
      timeZone !== undefined
        ? zonedTruncation(node)
        : input !== "date"
          ? truncation(node)
          : node,
    outputName: "dateTrunc",
    codec: codecFor(result)!,
  });
};

export const SEARCH_WEIGHTS: ReadonlySet<string> = new Set([
  "A",
  "B",
  "C",
  "D",
]);

/**
 * A full-text document built from one or more expressions, optionally grouped by
 * weight: `searchDocument({ A: post.title, B: [post.body] }, { language: "english" })`.
 * Compiles to `setweight(to_tsvector(language, coalesce(expr, '')), 'A') || ...`; a
 * JSON part is `coalesce(expr, '{}')`, and a part of a type known not to be text (an
 * enum, uuid, date, …) is read as its text. The same expression declares a GIN index
 * in `.indexes()`, so the planner can use it; such an index refuses an enum, date,
 * timestamp, interval, money, range or array part.
 */
export const searchDocument = (
  parts: SearchDocumentParts,
  options: SearchDocumentOptions = {},
): QueryColumn<TsVector, "searchDocument"> => {
  const collected: {
    readonly value: ValueNode;
    readonly weight?: SearchWeight;
  }[] = [];
  const add = (part: unknown, weight?: SearchWeight) => {
    for (const entry of Array.isArray(part) ? part : [part]) {
      collected.push(
        freeze({
          value: readColumn(entry as SelectedColumn).node,
          ...(weight ? { weight } : {}),
        }),
      );
    }
  };

  if (parts && typeof parts === "object" && COLUMN_EXPRESSION in parts) {
    add(parts);
  } else if (Array.isArray(parts)) {
    add(parts);
  } else if (parts && typeof parts === "object") {
    for (const [weight, part] of Object.entries(parts)) {
      if (!SEARCH_WEIGHTS.has(weight)) {
        throw new Error(
          `symmetria: search weights are A, B, C or D, not "${weight}"`,
        );
      }

      if (part !== undefined) {
        add(part, weight as SearchWeight);
      }
    }
  }

  if (!collected.length) {
    throw new Error(
      "symmetria: searchDocument() requires at least one text expression",
    );
  }

  return createExpression<TsVector, "searchDocument">({
    outputName: "searchDocument",
    node: freeze({
      kind: "tsvector",
      parts: freeze(collected),
      language: searchLanguage(options.language),
    }),
  });
};

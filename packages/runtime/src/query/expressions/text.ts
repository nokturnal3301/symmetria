/**
 * Text columns speak String: `startsWith()`, `endsWith()` and `includes()`
 * match their argument literally, and `toLowerCase()`, `toUpperCase()`, the
 * trims, `concat()` and `replaceAll()` return text expressions. The names
 * are JavaScript's; the work is PostgreSQL's (LIKE, lower(), btrim(), `||`,
 * replace()), in its collation and with its NULLs.
 */
import { freeze } from "../plan/freeze";
import type { RuntimeCodec } from "../codecs";
import { valueSqlType } from "../plan/metadata";
import {
  COLUMN_EXPRESSION,
  type ExpressionDescription,
  type Predicate,
  type SelectedColumn,
  type ValueNode,
} from "./nodes";
import type { QueryColumn } from "./column-types";
import {
  asText,
  castNode,
  isJsonValue,
  isTextType,
  jsonScalar,
} from "./arithmetic";
import { createExpression, predicate, readColumn } from "./core";

/** The String methods that are conditions, each a LIKE pattern around its argument. */
export type TextMatch = "startsWith" | "endsWith" | "includes";

/** What an error calls the value a method was called on: a column by its table, not by an alias a path was given. */
export const describedValue = (description: ExpressionDescription): string => {
  const { node } = description;

  return node.kind === "column"
    ? `"${node.description.binding.table.name}.${node.description.column.name}"`
    : node.kind === "placeholder"
      ? `parameter "${node.name}"`
      : "this expression";
};

/** A SQL type as an error names it. */
const typeName = (sqlType: string): string =>
  sqlType === "enum" ? "an enum" : sqlType;

/**
 * The value a String method reads, which must be text: a `text`, `varchar`,
 * `char` or `citext` column (also behind a `customType()`), a text expression,
 * a JSON string (as its text, the way `like()` reads it) or raw SQL, whose
 * type only its author knows. An enum, a uuid, a date and the other types
 * that merely read as strings are not text: PostgreSQL has no `lower()` of a
 * uuid, and an enum compares whole labels.
 */
const textSubject = (
  description: ExpressionDescription,
  method: string,
): ValueNode => {
  if (isJsonValue(description)) {
    return jsonScalar(description).node;
  }

  const sqlType = valueSqlType(description);

  if (isTextType(sqlType) || sqlType === "derived") {
    return description.node;
  }

  throw new Error(
    `symmetria: ${method}() is a text method, and ${describedValue(description)} is ${typeName(sqlType)}; for its text write sql.of(text)\`\${value}::text\`.${method}(…)`,
  );
};

/**
 * LIKE reads `%` and `_` as wildcards and the backslash as its escape
 * character, so each stands for itself after a backslash.
 */
const literalPattern = (text: string): string =>
  text.replace(/[\\%_]/g, "\\$&");

const around = (method: TextMatch, pattern: string): string =>
  method === "startsWith"
    ? `${pattern}%`
    : method === "endsWith"
      ? `%${pattern}`
      : `%${pattern}%`;

/**
 * How a prepared parameter binds as the argument of a String condition: the
 * pattern of the text it is given, escaped like a literal's. The statement
 * keeps `LIKE $1`, and the check that refuses a write whose filter holds for
 * every row reads the bound pattern, `%` for an empty text.
 */
const patternCodec = (method: TextMatch): RuntimeCodec =>
  Object.freeze({
    encode: (value: unknown) => {
      if (typeof value !== "string") {
        throw new Error(
          `symmetria: ${method}() takes a string, received ${typeof value}`,
        );
      }

      return around(method, literalPattern(value));
    },
    decode: (value: unknown) => value,
  });

const PATTERN_CODECS: Readonly<Record<TextMatch, RuntimeCodec>> = Object.freeze(
  {
    startsWith: patternCodec("startsWith"),
    endsWith: patternCodec("endsWith"),
    includes: patternCodec("includes"),
  },
);

/**
 * The same escaping in SQL, for a pattern read from a column or an
 * expression. Escape strings mean the same with `standard_conforming_strings`
 * on or off.
 */
const ESCAPE_OPEN = "replace(replace(replace(";
const ESCAPE_CLOSE = String.raw`, E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_')`;

const isExpression = (value: unknown): value is SelectedColumn =>
  !!value && typeof value === "object" && COLUMN_EXPRESSION in value;

/**
 * The types PostgreSQL has neither `replace()` nor LIKE for and does not read
 * as text on its own: with one as the argument the statement failed.
 */
const NOT_TEXT =
  /^(?:numeric|integer|smallint|bigint|real|double precision|boolean)(?:\(|$)/;

/**
 * A column or an expression given to `startsWith()`, `endsWith()`,
 * `includes()` or `replaceAll()`, as the text it reads: an enum, a uuid or a
 * date like a compared column, a JSON value as its text, and a number or a
 * boolean cast to text as well. A `numeric` is a string in JavaScript, so
 * the types offer it; the others they refuse. `concat()` does not come here:
 * PostgreSQL's `||` takes a number as it is, and a CHECK or an index built
 * with it keeps the SQL it has.
 */
const textOf = (argument: ExpressionDescription): ValueNode => {
  const { node } = asText(jsonScalar(argument));

  return NOT_TEXT.test(valueSqlType(argument)) ? castNode(node, "text") : node;
};

/** The LIKE pattern that matches `value` literally at the method's place. */
const patternNode = (method: TextMatch, value: unknown): ValueNode => {
  if (typeof value === "string") {
    return freeze({
      kind: "parameter",
      value: around(method, literalPattern(value)),
    });
  }

  if (!isExpression(value)) {
    throw new Error(
      `symmetria: ${method}() takes a string, a text column or expression, or a prepared text parameter${value instanceof RegExp ? "; a RegExp is not supported" : ""}`,
    );
  }

  const argument = readColumn(value);
  const { node } = argument;

  if (node.kind === "placeholder") {
    if (!isTextType(valueSqlType(argument))) {
      throw new Error(
        `symmetria: ${method}() takes a text parameter, and ${describedValue(argument)} is ${typeName(valueSqlType(argument))}; declare it as text in prepare()`,
      );
    }

    return freeze({ ...node, codec: PATTERN_CODECS[method] });
  }

  const text = textOf(argument);
  const open = method === "startsWith" ? ESCAPE_OPEN : `'%' || ${ESCAPE_OPEN}`;
  const close = method === "endsWith" ? ESCAPE_CLOSE : `${ESCAPE_CLOSE} || '%'`;

  return freeze({
    kind: "raw",
    parts: freeze([open, text, close]),
    sqlType: "text",
    composed: true,
  });
};

/** Letters match in either case with `{ ignoreCase: true }` (ILIKE). */
const ignoresCase = (method: TextMatch, options: unknown): boolean => {
  if (options === undefined) {
    return false;
  }

  if (
    !options ||
    typeof options !== "object" ||
    Array.isArray(options) ||
    Object.keys(options).some((name) => name !== "ignoreCase") ||
    !["boolean", "undefined"].includes(
      typeof (options as { ignoreCase?: unknown }).ignoreCase,
    )
  ) {
    throw new Error(
      `symmetria: ${method}() takes { ignoreCase: true } as its second argument${typeof options === "number" ? "; a start position, as in JavaScript, is not supported" : ""}`,
    );
  }

  return (options as { ignoreCase?: boolean }).ignoreCase === true;
};

/**
 * `startsWith()`, `endsWith()` and `includes()`: `text LIKE pattern` (ILIKE
 * with `ignoreCase`), where the pattern is the argument with its `%`, `_`
 * and backslashes escaped. A string and a prepared parameter are escaped
 * before they are bound; a column or an expression is escaped in SQL.
 */
export const matchText = (
  description: ExpressionDescription,
  method: TextMatch,
  value: unknown,
  options?: unknown,
): Predicate => {
  const left = textSubject(description, method);
  const operator = ignoresCase(method, options) ? "ILIKE" : "LIKE";

  return predicate({
    kind: "comparison",
    left,
    operator,
    right: patternNode(method, value),
  });
};

const textExpression = (
  description: ExpressionDescription,
  parts: readonly (string | ValueNode)[],
): QueryColumn<string | null, string> =>
  createExpression<string | null, string>({
    outputName: description.outputName,
    node: freeze({
      kind: "raw",
      parts: freeze(parts),
      sqlType: "text",
      composed: true,
      delimited: true,
    }),
  });

/** A String method that is one SQL function of the text: `lower()`, `upper()`, `btrim()`, `ltrim()`, `rtrim()`. */
export const textFunction = (
  description: ExpressionDescription,
  method: string,
  name: "lower" | "upper" | "btrim" | "ltrim" | "rtrim",
): QueryColumn<string | null, string> =>
  textExpression(description, [
    `${name}(`,
    textSubject(description, method),
    ")",
  ]);

/** A string, or a text column, expression or prepared parameter, as an argument of `concat()` or `replaceAll()`. */
const textArgument = (method: string, value: unknown): ValueNode => {
  if (typeof value === "string") {
    return freeze({ kind: "parameter", value });
  }

  if (!isExpression(value)) {
    throw new Error(
      `symmetria: ${method}() takes strings and text columns or expressions${value === null || value === undefined ? `, not ${String(value)}` : value instanceof RegExp ? "; a RegExp is not supported" : typeof value === "object" ? ", not an object" : `, not a ${typeof value}`}`,
    );
  }

  const argument = readColumn(value);

  return argument.node.kind === "placeholder"
    ? argument.node
    : method === "concat"
      ? asText(jsonScalar(argument)).node
      : textOf(argument);
};

/**
 * `text || part || …`: NULL when the text or any part is NULL, as SQL
 * concatenates (`coalesce(part, "")` keeps the rest). `||` is immutable, so
 * the expression can be indexed; PostgreSQL's `concat()`, which skips NULLs,
 * is not.
 */
export const concatText = (
  description: ExpressionDescription,
  parts: readonly unknown[],
): QueryColumn<string | null, string> => {
  const subject = textSubject(description, "concat");

  return textExpression(description, [
    "(",
    subject,
    ...parts.flatMap((part) => [" || ", textArgument("concat", part)]),
    ")",
  ]);
};

/** `replace(text, from, to)`: every occurrence, both arguments read literally. */
export const replaceText = (
  description: ExpressionDescription,
  from: unknown,
  to: unknown,
): QueryColumn<string | null, string> =>
  textExpression(description, [
    "replace(",
    textSubject(description, "replaceAll"),
    ", ",
    textArgument("replaceAll", from),
    ", ",
    textArgument("replaceAll", to),
    ")",
  ]);

/** Whether `contains()` was called on text, where JavaScript's name for the question is `includes()`. */
export const refuseTextContains = (
  description: ExpressionDescription,
): void => {
  if (isTextType(valueSqlType(description))) {
    throw new Error(
      `symmetria: contains() compares arrays and JSON values (@>), and ${describedValue(description)} is text; to find text inside it write includes(), as in ${description.outputName}.includes("…")`,
    );
  }
};

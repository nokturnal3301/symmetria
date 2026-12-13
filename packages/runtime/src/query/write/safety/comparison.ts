import { NUMBER_TEXT, orderedNumber } from "./ranges";
import { type Truth, type Known } from "./values";
import { type ValueNode } from "../../expressions";
import { expressionSqlType } from "../../plan/metadata";
import { boundValuesType } from "../../compile/predicates";
import { isBuiltInType, canonicalType } from "../../codecs/type-names";

const numberOf = (value: unknown): number | undefined =>
  typeof value === "number" && !Number.isNaN(value)
    ? value
    : typeof value === "bigint"
      ? Number(value)
      : typeof value === "string" && NUMBER_TEXT.test(value)
        ? Number(value)
        : undefined;

/** The operator with its sides swapped: `a < b` is `b > a`. */
const MIRRORED: Readonly<Record<string, string>> = {
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
};

/**
 * How PostgreSQL compares two values of a type: as exact numbers, as floats
 * of eight or four bytes, as texts, as texts that differ only when they
 * still do without their case and trailing spaces (citext, char(n)), as the
 * labels of an enum (the same or another, in an order not known here), as
 * the texts they are sent as because the statement gives them no type
 * ("untyped"), in a way not known here where the same text is still the same
 * value ("other"), or in one of which nothing is known ("unknown").
 */
type Compared =
  | "number"
  | "double"
  | "real"
  | "text"
  | "folded"
  | "label"
  | "untyped"
  | "unknown"
  | "other";

const DECIMAL_TEXT = /^(-?)(\d+)(?:\.(\d+))?$/;

/** A plain decimal as a whole number of 10^-scale, so that no digit is lost. */
const decimalOf = (
  value: unknown,
): { readonly digits: bigint; readonly scale: number } | undefined => {
  const text =
    typeof value === "bigint"
      ? value.toString()
      : typeof value === "number" && Number.isFinite(value)
        ? String(value)
        : typeof value === "string"
          ? value
          : undefined;
  const match = text === undefined ? null : DECIMAL_TEXT.exec(text);

  if (!match) {
    return undefined;
  }

  const fraction = match[3] ?? "";

  return {
    digits: BigInt(`${match[1]}${match[2]}${fraction}`),
    scale: fraction.length,
  };
};

/** The order of two numbers: negative, zero or positive; undefined when one is no plain number. */
const numberOrder = (left: unknown, right: unknown): number | undefined => {
  const first = decimalOf(left);
  const second = decimalOf(right);

  if (first && second) {
    const scale = Math.max(first.scale, second.scale);
    const a = first.digits * 10n ** BigInt(scale - first.scale);
    const b = second.digits * 10n ** BigInt(scale - second.scale);

    return a < b ? -1 : a > b ? 1 : 0;
  }

  // An exponent, NaN or an infinity: as a double.
  return floatOrder(left, right, false);
};

/**
 * Whether a double lies exactly halfway between two reals. PostgreSQL rounds
 * the decimal text it is sent, which is then a little above or below the
 * half, and may go the other way than `Math.fround()` does.
 */
const betweenReals = (value: number): boolean => {
  const near = Math.fround(value);
  // The real on the other side, when the value is halfway to it.
  const far = near + 2 * (value - near);

  return near !== value && Math.fround(far) === far;
};

/**
 * Whether a value is sent as the text of the double it is read as here: a
 * number, or a text that is that number's own text (`"6"`, not `"6.0"` or
 * one with more digits than a double holds).
 */
const printsItself = (value: unknown, read: number): boolean =>
  typeof value === "number" ||
  (typeof value === "string" && String(read) === value);

/**
 * The order of two floats as PostgreSQL holds them: a double, or for a real
 * the nearest float of four bytes, so that `0.1` and `0.10000000001` are one
 * real. Of two reals only numbers (and texts that are a number's own text)
 * are ordered, and none that lies halfway between two reals; the same value
 * is the same real in any case.
 */
const floatOrder = (
  left: unknown,
  right: unknown,
  single: boolean,
): number | undefined => {
  const first = numberOf(left);
  const second = numberOf(right);

  if (first === undefined || second === undefined) {
    return undefined;
  }

  if (!single) {
    return first < second ? -1 : first > second ? 1 : 0;
  }

  if (
    !printsItself(left, first) ||
    !printsItself(right, second) ||
    betweenReals(first) ||
    betweenReals(second)
  ) {
    return left === right ? 0 : undefined;
  }

  const a = Math.fround(first);
  const b = Math.fround(second);

  return a < b ? -1 : a > b ? 1 : 0;
};

const ASCII = /^[\x20-\x7e]*$/;

const DIGITS = /^\d+$/;

/**
 * The order of two texts where it is the same under every collation: zero
 * for the same text; for digits of one length, their own order. Texts that
 * differ are known to differ ("other") for text and varchar; for citext and
 * char(n) only when they still differ without case and trailing spaces, and
 * only in ASCII, where lower() is the same in every locale. Otherwise the
 * collation decides (undefined).
 */
const textOrder = (
  left: string,
  right: string,
  kind: Compared,
): number | "other" | undefined => {
  if (left === right) {
    return 0;
  }

  // Half a surrogate pair is sent as a replacement character: two texts
  // that differ here may be one text there, so they are compared as sent.
  if (!left.isWellFormed() || !right.isWellFormed()) {
    return textOrder(left.toWellFormed(), right.toWellFormed(), kind);
  }

  if (kind === "other") {
    return undefined;
  }

  // Two labels of an enum are two values; their order is the type's.
  if (kind === "label") {
    return "other";
  }

  if (kind === "folded") {
    const fold = (text: string) => text.toLowerCase().replace(/ +$/, "");

    return ASCII.test(left) && ASCII.test(right) && fold(left) !== fold(right)
      ? "other"
      : undefined;
  }

  return left.length === right.length && DIGITS.test(left) && DIGITS.test(right)
    ? left < right
      ? -1
      : 1
    : "other";
};

/**
 * The order of two values the statement sends without a type, which
 * PostgreSQL then compares as texts: `'100' < '20'`, and `'1.0'` is not
 * `'1.00'`. Two texts, or two numbers of one kind as they are printed; a
 * driver that sends a number with a type compares those the same way where
 * this answers.
 */
const untypedOrder = (
  left: unknown,
  right: unknown,
): number | "other" | undefined => {
  if (
    typeof left !== typeof right ||
    (typeof left !== "string" &&
      typeof left !== "number" &&
      typeof left !== "bigint")
  ) {
    return undefined;
  }

  return textOrder(String(left), String(right), "text");
};

/**
 * A comparison of two known values. Numbers are compared with all their
 * digits; two texts as texts (`'01'` and `'1'` are one number and two
 * texts), and only as far as every collation agrees.
 */
const comparedValues = (
  left: unknown,
  operator: string,
  right: unknown,
  kind: Compared = "other",
): Truth => {
  if (left === null || right === null) {
    return operator === "IS DISTINCT FROM"
      ? left !== right
      : operator === "IS NOT DISTINCT FROM"
        ? left === right
        : null;
  }

  if (typeof left === "boolean" || typeof right === "boolean") {
    if (typeof left !== typeof right) {
      return undefined;
    }

    return operator === "=" || operator === "IS NOT DISTINCT FROM"
      ? left === right
      : operator === "<>" || operator === "IS DISTINCT FROM"
        ? left !== right
        : undefined;
  }

  // Nothing is known of the type; and a text, a folded text or a label is
  // compared with a text only: each driver sends a number bound beside one
  // in a way of its own.
  if (
    kind === "unknown" ||
    ((kind === "text" || kind === "folded" || kind === "label") &&
      (typeof left !== "string" || typeof right !== "string"))
  ) {
    return undefined;
  }

  const order =
    kind === "untyped"
      ? untypedOrder(left, right)
      : kind === "double" || kind === "real"
        ? floatOrder(left, right, kind === "real")
        : kind !== "number" &&
            typeof left === "string" &&
            typeof right === "string"
          ? textOrder(left, right, kind)
          : numberOrder(left, right);

  if (order === undefined) {
    return undefined;
  }

  switch (operator) {
    case "=":
    case "IS NOT DISTINCT FROM":
      return order === 0;
    case "<>":
    case "IS DISTINCT FROM":
      return order !== 0;
    case "<":
      return order === "other" ? undefined : order < 0;
    case "<=":
      return order === "other" ? undefined : order <= 0;
    case ">":
      return order === "other" ? undefined : order > 0;
    case ">=":
      return order === "other" ? undefined : order >= 0;
    default:
      return undefined;
  }
};

/** `left operator right`, where the left side is never NULL and may be a count. */
const comparedPresent = (
  left: Known,
  operator: string,
  right: unknown,
): Truth => {
  if (right === null) {
    return operator === "IS DISTINCT FROM"
      ? true
      : operator === "IS NOT DISTINCT FROM"
        ? false
        : null;
  }

  const bound = numberOf(right);

  if (!("count" in left) || bound === undefined) {
    return undefined;
  }

  // A count is a whole number of at least 0.
  const outside = bound < 0 || !Number.isInteger(bound);

  switch (operator) {
    case "=":
    case "IS NOT DISTINCT FROM":
      return outside ? false : undefined;
    case "<>":
    case "IS DISTINCT FROM":
      return outside ? true : undefined;
    case ">=":
      return bound <= 0 ? true : undefined;
    case ">":
      return bound < 0 ? true : undefined;
    case "<=":
      return bound < 0 ? false : undefined;
    case "<":
      return bound <= 0 ? false : undefined;
    default:
      return undefined;
  }
};

export const compared = (
  left: Known | undefined,
  operator: string,
  right: Known | undefined,
  kind: Compared = "other",
): Truth => {
  if (!left || !right) {
    return undefined;
  }

  if ("value" in left && "value" in right) {
    return comparedValues(left.value, operator, right.value, kind);
  }

  if ("value" in right) {
    return comparedPresent(left, operator, right.value);
  }

  return "value" in left
    ? comparedPresent(right, MIRRORED[operator] ?? operator, left.value)
    : undefined;
};

export const sqlTypeOf = (node: ValueNode): string =>
  expressionSqlType({ node, outputName: "value" });

export const isJson = (node: ValueNode): boolean => {
  const type = sqlTypeOf(node);

  return type === "jsonb" || type === "json";
};

// Not `name`: it keeps 63 bytes, so two longer texts may be one name.
const PLAIN_TEXT = /^(?:text|character varying|varchar)(?:\(\d+\))?$/;

const FOLDED_TEXT = /^(?:citext|character|char|bpchar)(?:\(\d+\))?$/;

/** A value bound by itself: a literal or a prepared parameter. */
const boundAlone = (node: ValueNode): boolean =>
  node.kind === "placeholder" || node.kind === "parameter";

/**
 * The type a bound value is written with by itself (`$1::text::real`, a
 * jsonb, an array), which is that of the codec it took: of the other side's
 * column or parameter, whatever type the value's own parameter declares.
 */
const ownCast = (node: ValueNode): string | undefined =>
  node.kind === "placeholder"
    ? node.codec?.parameterCast
    : node.kind === "parameter"
      ? node.cast
      : undefined;

/** How PostgreSQL compares two values of this type; see Compared. */
const comparedIn = (type: string): Compared =>
  type === "real" || type === "float4"
    ? "real"
    : type === "double precision" || type === "float8"
      ? "double"
      : orderedNumber(type)
        ? "number"
        : type === "enum"
          ? "label"
          : FOLDED_TEXT.test(type)
            ? "folded"
            : PLAIN_TEXT.test(type)
              ? "text"
              : "other";

/**
 * How PostgreSQL compares the values of all the operands of one comparison,
 * list or range; see Compared. The answer is read from what the statement
 * writes, and is "unknown" wherever that leaves two types.
 *
 * Bound values alone: when each is written with a cast of its own, their
 * one type; when some are and some are not, nothing is known (PostgreSQL
 * gives the bare one the other's type, and each driver sends it in its own
 * way). Without such a cast they have the one type the statement writes on
 * every operand (see `boundValuesType`), or none: then PostgreSQL compares
 * them as texts, whatever type the parameter declares (an enum, citext, a
 * customType()). `nullable` is the form of a comparison with a parameter
 * that may be null, whose null check names a built-in type first and so
 * gives it to the parameter.
 *
 * Beside a column or an expression: the one type of the expression and of
 * what each bound value is written with.
 */
export const comparedAs = (
  nodes: readonly ValueNode[],
  nullable = false,
): Compared => {
  if (nodes.every(boundAlone)) {
    const casts = nodes.map(ownCast);
    const cast = casts.find((type) => type !== undefined);

    if (cast !== undefined) {
      return casts.every((type) => type === cast)
        ? comparedIn(cast)
        : "unknown";
    }

    const written = boundValuesType(nodes);

    if (written !== undefined) {
      return comparedIn(written);
    }

    const first = sqlTypeOf(nodes[0]!);
    const right = nodes[1];
    const declared =
      first === "derived" && right?.kind === "placeholder"
        ? right.sqlType
        : first;

    return nullable &&
      declared !== undefined &&
      isBuiltInType(canonicalType(declared))
      ? comparedIn(declared)
      : "untyped";
  }

  const kinds = new Set<Compared>();

  for (const node of nodes) {
    const type = ownCast(node) ?? sqlTypeOf(node);

    if (type !== "derived") {
      kinds.add(comparedIn(type));
    }
  }

  const [kind] = kinds;

  return kind === undefined ? "other" : kinds.size === 1 ? kind : "unknown";
};

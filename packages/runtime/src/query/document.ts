import { shortestReal } from "./codecs";

/** Keep a source's model text alongside its encoded SQL parameter until
 * the whole document is known, including keys resolved by a nested insert. */
export const capturedTexts = new WeakMap<object, string>();

/** A JSON value's keys in one order, as the value is written and as it is read back. */
const sortedKeys = (_key: string, value: unknown): unknown => {
  if (typeof value === "bigint") {
    return String(value);
  }

  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    return value;
  }

  const record = value as Record<string, unknown>;

  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((name) => [name, record[name]]),
  );
};

/** Bytes as PostgreSQL writes them: `\x0102`. */
const bytesText = (value: Uint8Array): string =>
  `\\x${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("hex")}`;

/** A number as a `real` column stores and reads it: 1/3 is 0.33333334. */
const realNumber = (value: number): number => shortestReal(Math.fround(value));

/**
 * A value as JSON text, its object keys sorted: jsonb stores keys in an
 * order of its own. The elements of an array that is not JSON (`bytea[]`,
 * `real[]`) are written as a lone value of their type is: bytes as
 * `\x0102`, a real as stored.
 */
const jsonDocument = (
  value: unknown,
  elements?: { readonly real: boolean },
): string | undefined => {
  try {
    return JSON.stringify(
      value,
      elements
        ? function (this: Record<string, unknown>, key, item) {
            // A Buffer's toJSON() ran first: its bytes are the original.
            const original = this[key];

            return original instanceof Uint8Array
              ? bytesText(original)
              : elements.real && typeof item === "number"
                ? realNumber(item)
                : sortedKeys(key, item);
          }
        : sortedKeys,
    );
  } catch {
    // A value no JSON column holds, which its write refuses.
    return undefined;
  }
};

/**
 * The text a model reads for a source value, as the application writes it
 * and as a read returns it: a string as it is (uuid, numeric, a date, an
 * enum's label…), a number, a bigint or a boolean as JavaScript writes it,
 * a Date as its ISO 8601 text, bytes as PostgreSQL writes them (`\x0102`),
 * and an array or an object as JSON. A JSON column's value is read as it is
 * stored, as JSON: a JSON string is the string itself, anything else its
 * JSON text with object keys sorted, and JSON null no text.
 */
export const valueText = (
  value: unknown,
  { json, real }: { readonly json: boolean; readonly real: boolean },
): string | undefined => {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === "object" && capturedTexts.has(value)) {
    return capturedTexts.get(value);
  }

  if (json) {
    // A Date, or another value whose JSON is a string, is stored as that string.
    const text = jsonDocument(value);

    return text === undefined || text === "null"
      ? undefined
      : text.startsWith('"')
        ? (JSON.parse(text) as string)
        : text;
  }

  switch (typeof value) {
    case "string":
      return value;
    case "number":
      return String(real ? realNumber(value) : value);
    case "bigint":
    case "boolean":
      return String(value);
    case "object":
      break;
    default:
      return undefined;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }

  if (value instanceof Uint8Array) {
    return bytesText(value);
  }

  // An object of the application's own (a Decimal) as its text, when it has one.
  return !Array.isArray(value) &&
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null &&
    (value as object).toString !== Object.prototype.toString
    ? String(value)
    : jsonDocument(value, { real });
};

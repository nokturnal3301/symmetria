import { timestampText } from "../../codecs";

/**
 * The longest JSON path key a statement holds as text. A key is a field name
 * and may come from a request (`meta.path(field)`); a statement's text is
 * what a connection keeps for every statement it prepared, so the text must
 * not grow with what a caller sends. A longer key is bound, as every key was.
 */
const PATH_KEY_LIMIT = 255;

/**
 * A JSON path key as a text literal, written as schema DDL writes it
 * (`literalSQL` of `schema/ddl-expressions`), so the path a query reads is
 * the expression its index was declared with, also in a plan PostgreSQL made
 * before it saw any value (a prepared statement's generic plan), where a
 * bound key matches no index. An escape string means the same with
 * `standard_conforming_strings` on or off: only a backslash and a quote are
 * special in it, and both are doubled.
 *
 * Undefined for a key that stays a bound parameter and is answered as it
 * was: one longer than the limit above, and text PostgreSQL holds in no
 * value, a NUL character (the database refuses it) or half of a surrogate
 * pair (the driver sends U+FFFD for it).
 */
export const pathKeyLiteral = (key: string): string | undefined =>
  key.length > PATH_KEY_LIMIT || key.includes("\0") || !key.isWellFormed()
    ? undefined
    : `E'${key.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;

/** PostgreSQL array literal, retaining null elements and codec-encoded JSON. */
export const postgresArrayLiteral = (values: readonly unknown[]): string =>
  `{${values
    .map((value) => {
      if (value == null) {
        return "NULL";
      }

      const text =
        value instanceof Date
          ? timestampText(value)
          : value instanceof Uint8Array
            ? `\\x${Buffer.from(value).toString("hex")}`
            : typeof value === "object"
              ? JSON.stringify(value)
              : // `String(-0)` is "0"; a float element keeps the sign of zero.
                Object.is(value, -0)
                ? "-0"
                : String(value);

      return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
    })
    .join(",")}}`;

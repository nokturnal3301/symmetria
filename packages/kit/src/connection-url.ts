/**
 * Database URLs as Kit reads them before a driver is given one: the command
 * line, `testDatabase` and the verification server hold a URL to one rule.
 */

/**
 * Written as a PostgreSQL URL: the scheme and its two slashes. `host:5432/db`
 * and `user:password@host/db` are URLs to a parser as well, with `host:` or
 * `user:` for a scheme, and node-postgres, which ignores the scheme, would
 * take them to localhost.
 */
const POSTGRES_URL = /^postgres(?:ql)?:\/\//i;

/** node-postgres reads a URL without a host (`postgres://user:password@/db?host=…`) with this one in its place. */
const PLACEHOLDER_HOST = "___DUMMY___";

/** A URL parsed the way node-postgres parses it; `hostless` when the placeholder stands for its host. */
export type ParsedUrl = { readonly url: URL; readonly hostless: boolean };

/**
 * The text without the white space and control characters around it: a URL
 * parser and node-postgres skip them in front, and a line break after an
 * environment variable's value would end up in the database name.
 */
export const trimUrl = (text: string): string =>
  text.replace(/^[\0-\x20]+|[\0-\x20]+$/g, "");

/**
 * Text parsed as node-postgres parses it: spaces and stray `%` are encoded
 * first, and a URL whose credentials are followed by no host gets the
 * placeholder.
 */
export const parseAsDriver = (text: string): ParsedUrl | undefined => {
  const encoded = /[ ]|%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(text)
    ? encodeURI(text).replace(/%25(\d\d)/g, "%$1")
    : text;
  const direct = URL.parse(encoded);

  if (direct) {
    return { url: direct, hostless: false };
  }

  const placed = URL.parse(encoded.replace("@/", `@${PLACEHOLDER_HOST}/`));

  return placed ? { url: placed, hostless: true } : undefined;
};

/** A `postgres://` or `postgresql://` URL, parsed; undefined for any other text. */
export const parsePostgresUrl = (text: string): ParsedUrl | undefined =>
  POSTGRES_URL.test(text) ? parseAsDriver(text) : undefined;

/**
 * Whether an `@` follows the host. A password that holds `/`, `?` or `#`
 * unencoded ends the host early: the user name becomes the host, and the rest
 * of the password is read as the database or an option, where messages and
 * screens show it.
 */
export const credentialsSpilled = ({ url }: ParsedUrl): boolean =>
  `${url.pathname}${url.search}${url.hash}`.includes("@");

/** What to do about credentials that spilled, for messages. */
export const SPILLED_ADVICE =
  'an "@" follows the host, as when a user name or password holds "/", "?" or "#" unencoded; write them percent-encoded (%2F, %3F, %23, and %40 for "@")';

/** A parsed URL as text again, a hostless one without its placeholder. */
export const urlText = ({ url, hostless }: ParsedUrl): string =>
  hostless
    ? url.toString().replace(new RegExp(`@${PLACEHOLDER_HOST}/`, "i"), "@/")
    : url.toString();

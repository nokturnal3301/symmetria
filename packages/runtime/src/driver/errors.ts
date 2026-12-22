/**
 * PostgreSQL error inspection shared by the adapters: SQLSTATE lookup, the
 * conflict classes a transaction may retry and failed `$scope()` write checks.
 */

import {
  CheckViolation,
  ConnectionError,
  DeadlockDetected,
  ExclusionViolation,
  ForeignKeyViolation,
  NotNullViolation,
  OutOfScopeError,
  QueryError,
  SerializationFailure,
  UniqueViolation,
} from "../errors";

/** The five-character SQLSTATE of a server error (`code` on pg, `errno` on Bun). */
export const sqlState = (error: unknown): string | undefined => {
  if (!error || typeof error !== "object") {
    return undefined;
  }

  const value = error as { code?: unknown; errno?: unknown; syscall?: unknown };

  // A Node.js socket error (it names its `syscall`) has a code such as
  // EPIPE, five capitals like a SQLSTATE: the connection failed, not a statement.
  if (typeof value.syscall === "string") {
    return undefined;
  }

  return [value.code, value.errno].find(
    (code): code is string =>
      typeof code === "string" && /^[0-9A-Z]{5}$/.test(code),
  );
};

/**
 * The text a failed `$scope()` write check casts to boolean (see the
 * compiler's scope checks), so PostgreSQL aborts the statement with 22P02 and
 * an error that names the check: the statement's own rows (`insert`, `update`)
 * or the existing row of an upsert conflict (`conflict`), and the table.
 */
export const scopeViolationText = (
  check: "insert" | "update" | "conflict",
  table: string,
): string => `SYMMETRIA_OUT_OF_SCOPE:${check}:${encodeURIComponent(table)}:`;

/** The text in PostgreSQL's message, whose quotes depend on `lc_messages`. */
const SCOPE_VIOLATION =
  /SYMMETRIA_OUT_OF_SCOPE:(insert|update|conflict):([^:]*):\d+/;

/**
 * PostgreSQL's error for a failed scope check as `SYMMETRIA_OUT_OF_SCOPE`,
 * naming the table, with the driver error as its cause; other errors pass
 * through. Writes and transaction scopes both apply it, so a transaction that
 * a caught violation aborted reports the same error.
 */
export const scopeViolation = (error: unknown): unknown => {
  const failed =
    sqlState(error) === "22P02"
      ? SCOPE_VIOLATION.exec(String((error as { message?: unknown }).message))
      : null;

  if (!failed) {
    return error;
  }

  const table = decodeURIComponent(failed[2]!);

  return new OutOfScopeError(
    failed[1] === "conflict"
      ? `symmetria: upsert on "${table}" conflicted with a row outside the database scope`
      : `symmetria: ${failed[1]} on "${table}" would write a row outside the database scope`,
    table,
    error,
  );
};

/**
 * Whether a statement failed without the server's answer: the driver gave up
 * on its own (node-postgres's `query_timeout`, a value it could not send) or
 * lost the connection. The statement may not have run, may be running still
 * or may have run, so what the session holds now, an open transaction
 * included, is not known. Symmetria's own errors come before anything is sent.
 */
export const unanswered = (error: unknown): boolean =>
  !sqlState(error) &&
  !(error instanceof Error && error.message.startsWith("symmetria:"));

/** White space as PostgreSQL reads it, or a `--` comment. */
const SPACE = /[ \t\n\r\f\v]+|--[^\n\r]*/y;
/** A word, or the semicolons in a row. */
const WORD = /[A-Za-z_][\w$]*|;+/y;
/** COMMIT, or END, with the words that may follow it, lower-cased and one space apart. */
const COMMIT =
  /^(?:commit|end)(?: (?:work|transaction))?(?: and(?: no)? chain)?$/;

/** Where the white space and comments from `at` end; block comments nest. */
const afterSpace = (sql: string, at: number): number => {
  for (;;) {
    SPACE.lastIndex = at;

    if (SPACE.test(sql)) {
      at = SPACE.lastIndex;
    } else if (sql.startsWith("/*", at)) {
      let depth = 1;

      at += 2;

      while (depth && at < sql.length) {
        if (sql.startsWith("/*", at)) {
          depth += 1;
          at += 2;
        } else if (sql.startsWith("*/", at)) {
          depth -= 1;
          at += 2;
        } else {
          at += 1;
        }
      }
    } else {
      return at;
    }
  }
};

/**
 * Whether the text is one COMMIT statement and nothing else, however it is
 * written: any case, `END`, `WORK` or `TRANSACTION`, `AND [NO] CHAIN`, with
 * comments and semicolons. Empty statements before and after it are none
 * (`;COMMIT;;` is answered with one tag); a second statement makes the text
 * something else. Read once, from left to right.
 */
const isCommit = (sql: string): boolean => {
  const words: string[] = [];
  // Set by the semicolon that ends the statement.
  let ended = false;

  for (let at = afterSpace(sql, 0); at < sql.length; ) {
    WORD.lastIndex = at;

    const word = WORD.exec(sql)?.[0];

    if (word?.startsWith(";")) {
      ended = words.length > 0;
    } else if (!word || ended || words.length === 5) {
      // Not a word, a second statement, or more words than a COMMIT has.
      return false;
    } else {
      words.push(word.toLowerCase());
    }

    at = afterSpace(sql, WORD.lastIndex);
  }

  return COMMIT.test(words.join(" "));
};

/**
 * PostgreSQL answers the COMMIT of a transaction that a failed statement has
 * aborted with the tag ROLLBACK and no error: nothing was committed, which
 * the caller has to hear. A rollback, or several statements sent at once,
 * have that tag too and are no COMMIT.
 */
export const refuseRolledBackCommit = (sql: string, tag: unknown): void => {
  if (tag === "ROLLBACK" && isCommit(sql)) {
    throw new Error(
      "symmetria: the transaction was rolled back, not committed: a statement in it had failed, and PostgreSQL answers the COMMIT of such a transaction with ROLLBACK",
    );
  }
};

/** serialization_failure and deadlock_detected: the transaction can be re-run from the start. */
export const isRetryableTransactionError = (error: unknown): boolean => {
  const state = sqlState(error);

  return state === "40001" || state === "40P01";
};

/**
 * Connection exceptions (class 08), the shutdowns that end a session or
 * refuse one (57P01–57P05, 57P03 cannot_connect_now while the server starts
 * or stops), the timeouts that end it inside a transaction (25P03
 * idle_in_transaction_session_timeout, 25P04 transaction_timeout) and 53300
 * too_many_connections, which refuses a new connection while the server has
 * no slot left: a later attempt may get one.
 */
const connectionState = (state: string): boolean =>
  state.startsWith("08") || /^(?:57P0[1-5]|25P0[34]|53300)$/.test(state);

/** Socket and pool failures, which carry no SQLSTATE. */
const NODE_POSTGRES_CONNECTION =
  /^(Connection terminated|Client has encountered a connection error|Client was closed|timeout exceeded when trying to connect)/;
const SOCKET_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/**
 * Whether the connection itself failed, rather than a statement: the server
 * ended or refused the session (class 08, 57P01–57P05, 25P03–25P04, 53300),
 * a failed socket call (any error that names its `syscall`), or a client-side
 * connection loss (`Connection terminated unexpectedly` on node-postgres,
 * `ERR_POSTGRES_CONNECTION_CLOSED` and similar on Bun).
 */
export const isConnectionError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") {
    return false;
  }

  const state = sqlState(error);

  if (state) {
    return connectionState(state);
  }

  const { code, message, syscall } = error as {
    code?: unknown;
    message?: unknown;
    syscall?: unknown;
  };

  return (
    (typeof code === "string" &&
      (SOCKET_CODES.has(code) ||
        // Any other failed socket call (EBADF, EPERM, …) leaves the
        // connection as unusable as EPIPE does.
        (typeof syscall === "string" && /^E[A-Z0-9]+$/.test(code)) ||
        /^ERR_POSTGRES_(CONNECTION|IDLE|LIFETIME|TLS)_/.test(code))) ||
    (typeof message === "string" && NODE_POSTGRES_CONNECTION.test(message))
  );
};

/** What a failed statement violated, by SQLSTATE class, or `connection` when the connection was lost. */
export type DatabaseErrorKind =
  | "unique"
  | "foreign-key"
  | "not-null"
  | "check"
  | "exclusion"
  | "serialization"
  | "deadlock"
  | "connection"
  | "other";

/** A server error described the same way for node-postgres and Bun.SQL. */
export type DatabaseError = {
  readonly kind: DatabaseErrorKind;
  readonly sqlState: string;
  readonly message: string;
  readonly table?: string;
  readonly column?: string;
  readonly constraint?: string;
  /** PostgreSQL's DETAIL, such as `Key (email)=(ada@example.com) already exists.` */
  readonly detail?: string;
};

const KINDS: Record<string, DatabaseErrorKind> = {
  "23505": "unique",
  "23503": "foreign-key",
  // PostgreSQL 18 reports a RESTRICT foreign key as restrict_violation.
  "23001": "foreign-key",
  "23502": "not-null",
  "23514": "check",
  "23P01": "exclusion",
  "40001": "serialization",
  "40P01": "deadlock",
};

/** Failures to open a connection, as opposed to losing one. */
const UNREACHABLE =
  /^(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ERR_POSTGRES_CONNECTION_(REFUSED|TIMEOUT)|ERR_POSTGRES_TLS_.+)$/;

/** 08001 (unable to connect) or 08006 (connection_failure) for a connection error without a SQLSTATE. */
const connectionFailureState = (error: unknown): string | undefined => {
  if (!isConnectionError(error)) {
    return undefined;
  }

  const { code, message } = error as { code?: unknown; message?: unknown };

  return UNREACHABLE.test(String(code)) ||
    /^timeout exceeded when trying to connect/.test(String(message))
    ? "08001"
    : "08006";
};

/**
 * The server error behind a failed query, normalized across both drivers, or
 * undefined for anything else (symmetria errors, programming errors):
 * `if (databaseError(error)?.kind === "unique") …`. A lost or refused
 * connection is `kind: "connection"` on both drivers; without a server
 * SQLSTATE it reports 08006 (connection_failure) or 08001 (unable to connect).
 */
export const databaseError = (error: unknown): DatabaseError | undefined => {
  const state = sqlState(error) ?? connectionFailureState(error);

  if (!state) {
    return undefined;
  }

  const fields = error as Record<string, unknown>;
  const text = (name: string): string | undefined =>
    typeof fields[name] === "string" && fields[name] !== ""
      ? (fields[name] as string)
      : undefined;
  const message = error instanceof Error ? error.message : String(error);
  // node-postgres omits the column of a NOT NULL violation; its message names it.
  const column =
    text("column") ?? /null value in column "([^"]+)"/.exec(message)?.[1];
  const table = text("table");
  const constraint = text("constraint");
  const detail = text("detail");

  return Object.freeze({
    kind: KINDS[state] ?? (connectionState(state) ? "connection" : "other"),
    sqlState: state,
    message,
    ...(table ? { table } : {}),
    ...(column ? { column } : {}),
    ...(constraint ? { constraint } : {}),
    ...(detail ? { detail } : {}),
  });
};

const CLASSES: Partial<Record<DatabaseErrorKind, typeof QueryError>> = {
  unique: UniqueViolation,
  "foreign-key": ForeignKeyViolation,
  "not-null": NotNullViolation,
  check: CheckViolation,
  exclusion: ExclusionViolation,
  serialization: SerializationFailure,
  deadlock: DeadlockDetected,
  connection: ConnectionError,
};

/**
 * Records the statement a database error answers: its text as `sql` and its
 * values as `parameters`, which is not enumerable, so a logger that prints an
 * error's own properties prints no value. The first statement stays: an
 * error a transaction reports again for a later statement, which never ran,
 * still names the one that failed.
 */
export const withStatement = <Failure>(
  error: Failure,
  query: { readonly sql: string; readonly parameters: readonly unknown[] },
): Failure => {
  if (error instanceof QueryError && error.sql === undefined) {
    Object.defineProperty(error, "sql", {
      value: query.sql,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(error, "parameters", {
      value: query.parameters,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }

  return error;
};

/**
 * A driver's database error as its `QueryError` class, with the driver error
 * as the cause and, when given, the statement that failed; anything that did
 * not come from the database passes through unchanged, and so does an error
 * that is wrapped already.
 */
export const queryError = (
  error: unknown,
  query?: { readonly sql: string; readonly parameters: readonly unknown[] },
): unknown => {
  if (error instanceof QueryError) {
    return query ? withStatement(error, query) : error;
  }

  const described = databaseError(error);

  if (!described) {
    return error;
  }

  const { message, ...fields } = described;
  const wrapped = new (CLASSES[fields.kind] ?? QueryError)(
    message,
    fields,
    error,
  );

  return query ? withStatement(wrapped, query) : wrapped;
};

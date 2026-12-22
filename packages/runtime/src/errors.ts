/**
 * Error classes: Symmetria's own failures carry a `code`, and database
 * failures from the built-in adapters carry what PostgreSQL reported, so both
 * can be told apart with `instanceof`.
 */
import type { DatabaseErrorKind } from "./driver/errors";

/**
 * A failure Symmetria itself detected; `code` names it for `switch` and logs.
 *
 * @example
 * const post = await db.posts.get(1).catch((error) => {
 *   if (error instanceof SymmetriaError) console.log(error.code); // "SYMMETRIA_RECORD_NOT_FOUND"
 *   throw error;
 * });
 */
export class SymmetriaError extends Error {
  override name = "SymmetriaError";
  /**
   * A stable name of the failure: `SYMMETRIA_RECORD_NOT_FOUND`,
   * `SYMMETRIA_TOO_MANY_ROWS`, `SYMMETRIA_OUT_OF_SCOPE`,
   * `SYMMETRIA_DUPLICATE_CONFLICT_KEY`, `SYMMETRIA_INVALID_VALUE`, or
   * `SYMMETRIA_EXECUTOR_RESULT` for an executor (a driver of your own, a
   * test double) whose answer is not the statement's result.
   */
  readonly code: string;

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

/**
 * `one()`, `get()` or a nested `connect` found no row; its `code` is
 * `SYMMETRIA_RECORD_NOT_FOUND`. `find()`, `first()` and `maybeOne()`
 * resolve to `null` instead.
 *
 * @example
 * const post = await db.posts.get(1).catch((error) => {
 *   if (error instanceof NotFoundError) return null; // error.table: "posts"
 *   throw error;
 * });
 */
export class NotFoundError extends SymmetriaError {
  override name = "NotFoundError";
  /** The schema's key of the table that had no such row. */
  readonly table: string;

  constructor(message: string, table: string) {
    super(message, "SYMMETRIA_RECORD_NOT_FOUND");
    this.table = table;
  }
}

/**
 * `one()` or `maybeOne()` found more than one row; its `code` is
 * `SYMMETRIA_TOO_MANY_ROWS`.
 */
export class TooManyRowsError extends SymmetriaError {
  override name = "TooManyRowsError";
  /** The schema's key of the table that was read. */
  readonly table: string;

  constructor(message: string, table: string) {
    super(message, "SYMMETRIA_TOO_MANY_ROWS");
    this.table = table;
  }
}

/**
 * A write through a `$scope()` database would leave a row outside the
 * scope; its `code` is `SYMMETRIA_OUT_OF_SCOPE`.
 */
export class OutOfScopeError extends SymmetriaError {
  override name = "OutOfScopeError";
  /** The schema's key of the table that was written. */
  readonly table: string;

  constructor(message: string, table: string, cause: unknown) {
    super(message, "SYMMETRIA_OUT_OF_SCOPE", { cause });
    this.table = table;
  }
}

/**
 * Two rows of one upsert share a conflict key; its `code` is
 * `SYMMETRIA_DUPLICATE_CONFLICT_KEY`.
 */
export class DuplicateConflictKeyError extends SymmetriaError {
  override name = "DuplicateConflictKeyError";
  /** The schema's key of the table that was written. */
  readonly table: string;

  constructor(message: string, table: string, options?: ErrorOptions) {
    super(message, "SYMMETRIA_DUPLICATE_CONFLICT_KEY", options);
    this.table = table;
  }
}

/**
 * What is wrong with a value: `null` in a column that takes none, a required
 * column left out (`missing`), `defaultValue` for a column without a default
 * (`default`), a value for a column PostgreSQL generates (`generated`), a
 * value the column's type cannot hold (`invalid`: 1.5 for an integer, text
 * for a boolean, a document its JSON schema rejects), or an update that sets
 * nothing (`empty`).
 */
export type ValueProblem =
  | "null"
  | "missing"
  | "default"
  | "generated"
  | "invalid"
  | "empty";

/**
 * A value given to a write or a filter cannot be stored or compared: the
 * input is wrong, not the query. `table` and `column` are the schema's keys;
 * a value that belongs to no column (a filter on an expression, a prepared
 * parameter) has none.
 *
 * Its `code` is `SYMMETRIA_INVALID_VALUE`; it is raised before any SQL is
 * sent.
 *
 * @example
 * await db.posts.insert({ title: "Hi", authorId: 1.5 }).catch((error) => {
 *   if (!(error instanceof ValueError)) throw error;
 *   console.log(error.table, error.column, error.problem); // posts authorId invalid
 * });
 */
export class ValueError extends SymmetriaError {
  override name = "ValueError";
  /** The schema's key of the table, when the value belongs to a column. */
  readonly table: string | undefined;
  /** The schema's key of the column, when the value belongs to one. */
  readonly column: string | undefined;
  /** What is wrong with the value; see `ValueProblem`. */
  readonly problem: ValueProblem;

  constructor(
    message: string,
    problem: ValueProblem,
    table?: string,
    column?: string,
    options?: ErrorOptions,
  ) {
    super(message, "SYMMETRIA_INVALID_VALUE", options);
    this.problem = problem;
    this.table = table;
    this.column = column;
  }
}

/** What `QueryError` takes from the driver error it wraps. */
export type QueryErrorFields = {
  readonly kind: DatabaseErrorKind;
  readonly sqlState: string;
  readonly table?: string;
  readonly column?: string;
  readonly constraint?: string;
  readonly detail?: string;
};

const RESERVED = new Set(["name", "message", "stack", "cause"]);

/**
 * A statement PostgreSQL rejected, or a connection that failed, as the
 * built-in adapters throw it. The driver's own error is the `cause`, and its
 * fields (`code`, `errno`, `hint`, `severity`, …) are copied, so code that
 * read them from the driver error keeps working.
 *
 * Catch it by class: `UniqueViolation`, `ForeignKeyViolation`,
 * `NotNullViolation`, `CheckViolation`, `SerializationFailure`,
 * `DeadlockDetected`, `ConnectionError`.
 *
 * @example
 * await db.users.insert({ email: "ada@x.io", name: "Ada" }).catch((error) => {
 *   if (!(error instanceof QueryError)) throw error;
 *   console.log(error.kind, error.sqlState, error.constraint, error.sql);
 * });
 */
export class QueryError extends Error {
  /** What was violated; `"other"` for every SQLSTATE without a class of its own. */
  declare readonly kind: DatabaseErrorKind;
  /** The five-character SQLSTATE, such as `23505`. */
  declare readonly sqlState: string;
  /** The table PostgreSQL named in its answer, by its SQL name. */
  declare readonly table?: string;
  /** The column PostgreSQL named in its answer, by its SQL name. */
  declare readonly column?: string;
  /** The constraint that was violated, such as `users_email_key`. */
  declare readonly constraint?: string;
  /** PostgreSQL's DETAIL, such as `Key (email)=(ada@example.com) already exists.` */
  declare readonly detail?: string;
  /** The text of the statement that failed, with `$1` placeholders for its values. */
  declare readonly sql?: string;
  /**
   * The values the statement was sent with. Not enumerable: a logger that
   * prints an error's own properties does not print them.
   */
  declare readonly parameters?: readonly unknown[];

  static {
    // On the prototype, so the name is the class's own from the first line
    // of the constructor: JavaScriptCore writes an error's stack, with its
    // name, when one of its `line` or `column` is assigned, which happens
    // below before a subclass's field would be set.
    this.prototype.name = "QueryError";
  }

  constructor(message: string, fields: QueryErrorFields, cause: unknown) {
    super(message, { cause });
    // An own property, as a class field is: `JSON.stringify(error)` and
    // loggers that copy own properties keep the name.
    this.name = this.name;

    if (cause && typeof cause === "object") {
      for (const [key, value] of Object.entries(cause)) {
        if (!RESERVED.has(key)) {
          (this as Record<string, unknown>)[key] = value;
        }
      }
    }

    // JavaScriptCore gives every Error a `column` of its own: where in the
    // source it was created. Unless PostgreSQL named a column, there is none.
    Object.assign(this, { column: undefined }, fields);
  }
}

/**
 * SQLSTATE 23505: a unique or primary key already holds the value.
 *
 * @example
 * await db.users.insert({ email: "ada@x.io", name: "Ada" }).catch((error) => {
 *   if (!(error instanceof UniqueViolation)) throw error;
 *   console.log("already taken:", error.columns); // ["email"]
 * });
 */
export class UniqueViolation extends QueryError {
  /**
   * The schema's keys of the columns the constraint is declared on, when the
   * failed statement wrote the constraint's table and the schema declares the
   * constraint; undefined for a constraint made by hand or of another table.
   */
  declare readonly columns?: readonly string[];

  static {
    this.prototype.name = "UniqueViolation";
  }
}

/** SQLSTATE 23503, or 23001 from PostgreSQL 18 for a RESTRICT key: the referenced row is missing, or a referencing row still exists. */
export class ForeignKeyViolation extends QueryError {
  /**
   * The schema's keys of the columns the constraint is declared on, when the
   * failed statement wrote the constraint's table and the schema declares the
   * constraint; undefined for a constraint made by hand or of another table.
   */
  declare readonly columns?: readonly string[];

  static {
    this.prototype.name = "ForeignKeyViolation";
  }
}

/** SQLSTATE 23502: NULL in a NOT NULL column. */
export class NotNullViolation extends QueryError {
  /**
   * The schema's keys of the columns the constraint is declared on, when the
   * failed statement wrote the constraint's table and the schema declares the
   * constraint; undefined for a constraint made by hand or of another table.
   */
  declare readonly columns?: readonly string[];

  static {
    this.prototype.name = "NotNullViolation";
  }
}

/** SQLSTATE 23514: a CHECK constraint failed. */
export class CheckViolation extends QueryError {
  /**
   * The schema's keys of the columns the constraint is declared on, when the
   * failed statement wrote the constraint's table and the schema declares the
   * constraint; undefined for a constraint made by hand or of another table.
   */
  declare readonly columns?: readonly string[];

  static {
    this.prototype.name = "CheckViolation";
  }
}

/** SQLSTATE 23P01: an exclusion constraint failed. */
export class ExclusionViolation extends QueryError {
  /**
   * The schema's keys of the columns the constraint is declared on, when the
   * failed statement wrote the constraint's table and the schema declares the
   * constraint; undefined for a constraint made by hand or of another table.
   */
  declare readonly columns?: readonly string[];

  static {
    this.prototype.name = "ExclusionViolation";
  }
}

/** SQLSTATE 40001: a concurrent transaction conflicted; `retries` re-runs it. */
export class SerializationFailure extends QueryError {
  static {
    this.prototype.name = "SerializationFailure";
  }
}

/** SQLSTATE 40P01: PostgreSQL ended the transaction to break a deadlock. */
export class DeadlockDetected extends QueryError {
  static {
    this.prototype.name = "DeadlockDetected";
  }
}

/** The connection was lost or could not be opened. */
export class ConnectionError extends QueryError {
  static {
    this.prototype.name = "ConnectionError";
  }
}

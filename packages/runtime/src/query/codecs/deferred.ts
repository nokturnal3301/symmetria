/**
 * Errors about data values found while a query is built — a value a codec
 * rejects, a null for a NOT NULL column, duplicate upsert keys — fail the
 * query when it runs instead of escaping from the builder call: the build
 * records the first one, keeps going with SQL NULL in its place so errors about
 * the query's structure still throw there, and its plan carries the error to
 * compilation. `toSQL()` and `prepare()` therefore throw it, and executing the
 * query rejects with it.
 */

import { SymmetriaError, ValueError } from "../../errors";

/** The first data error of a build, kept on its plan. */
export type DeferredError = { readonly error: unknown };

type Frame = { failure?: DeferredError };

let current: Frame | undefined;

/**
 * Runs a synchronous build and returns its result with the first data error it
 * recorded. A nested build's error also fails the build around it, unless
 * `propagate` is false: `$scope()` callbacks run again, with current values,
 * at every execution, so a failure while building says nothing about it.
 */
export const collectDataErrors = <Result>(
  build: () => Result,
  propagate = true,
): [Result, DeferredError | undefined] => {
  const outer = current;
  const frame: Frame = {};
  current = frame;

  try {
    const result = build();

    if (propagate && outer && frame.failure) {
      outer.failure ??= frame.failure;
    }

    return [result, frame.failure];
  } finally {
    current = outer;
  }
};

/** Records a data error for the build in progress, or throws it outside one. */
export const dataError = (error: unknown): void => {
  if (!current) {
    throw error;
  }

  current.failure ??= { error };
};

/** Runs code that must throw data errors itself, such as binding values at execution. */
export const throwDataErrors = <Result>(run: () => Result): Result => {
  if (!current) {
    return run();
  }

  const outer = current;
  current = undefined;

  try {
    return run();
  } finally {
    current = outer;
  }
};

/** The table and column (the schema's keys) whose value is being read. */
type ValueSubject = readonly [table: string, column: string];

let subject: ValueSubject | undefined;

/**
 * Names the column whose value is read next, so a value its codec rejects
 * says which column it was for. Returns the subject before, to put back.
 */
export const valueSubject = (
  next: ValueSubject | undefined,
): ValueSubject | undefined => {
  const previous = subject;
  subject = next;

  return previous;
};

/**
 * What a codec says about a value it rejects, as a `ValueError` that names
 * the column being read: the same text, then the column. An error of the
 * application's own (a `customType()` that throws its own class) and one that
 * is classified already pass through as they are.
 */
export const valueError = (error: unknown): unknown => {
  if (
    !(error instanceof Error) ||
    error instanceof SymmetriaError ||
    !error.message.startsWith("symmetria:")
  ) {
    return error;
  }

  return new ValueError(
    subject
      ? `${error.message} (column "${subject[0]}.${subject[1]}")`
      : error.message,
    "invalid",
    subject?.[0],
    subject?.[1],
    error.cause === undefined ? undefined : { cause: error.cause },
  );
};

/**
 * Leads a failed query back to the application. A database error is made
 * where the driver hears of it, in a callback of the event loop, so its own
 * stack holds no frame of the code that ran the query.
 *
 * Two ways put those frames back. V8 (Node.js) follows the functions that
 * await a promise, at no cost until an error is made: the stack is taken
 * again where the failure passes the last async function of the library.
 * JavaScriptCore (Bun) cannot follow an `await` of a query, which is no
 * native promise, so the place that made the query is recorded there: an
 * `Error` whose stack is read only when the query fails.
 *
 * Recording costs about 0.07 µs under Bun and about 3 µs under Node.js, more
 * than a point lookup costs the library there. It is therefore on under Bun
 * and off under Node.js unless asked for: `callSites(true)`, or
 * `SYMMETRIA_CALL_SITES=1` in the environment.
 */
import { QueryError, SymmetriaError } from "./errors";

/** Where the application made a query: an `Error` created there. */
export type CallSite = { readonly stack?: string | undefined };

const cheap = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

const fromEnvironment = (): boolean | undefined => {
  const value =
    typeof process === "undefined"
      ? undefined
      : process.env.SYMMETRIA_CALL_SITES?.toLowerCase();

  return value === "1" || value === "true" || value === "on"
    ? true
    : value === "0" || value === "false" || value === "off"
      ? false
      : undefined;
};

let recording = fromEnvironment() ?? cheap;
/** Set while the library builds a statement of its own, which no application code made. */
let internal = 0;

/**
 * Whether the place that makes each query is recorded for its errors' stacks:
 * `true` or `false` to force it, `"auto"` for the default (on under Bun, where
 * it is nearly free; off under Node.js, whose own async stack traces lead
 * back to the application). Returns the setting in effect.
 *
 * @example
 * callSites(true); // record where each query is made, under Node.js too
 */
export const callSites = (setting?: boolean | "auto"): boolean => {
  if (setting !== undefined) {
    recording = setting === "auto" ? (fromEnvironment() ?? cheap) : setting;
  }

  return recording;
};

/** The place the running code was called from, when call sites are recorded. */
export const callSite = (): CallSite | undefined =>
  recording && !internal ? new Error() : undefined;

/**
 * The place an execution starts, for a caller that recorded none. It is the
 * application's only when the application started the execution itself
 * (`execute()`, a prepared query): an `await` starts it from the event loop.
 * V8 finds the awaiting code either way, so only JavaScriptCore records it.
 */
export const startSite = (): CallSite | undefined =>
  cheap ? callSite() : undefined;

/** Builds a statement of the library's own: its errors lead to the query that needed it. */
export const withoutCallSite = <Result>(build: () => Result): Result => {
  internal += 1;

  try {
    return build();
  } finally {
    internal -= 1;
  }
};

/** Errors whose stack already leads to the application's call. */
const placed = new WeakSet<object>();

/** The frames of this module's own functions, which start every recorded stack. */
const RECORDER = /\b(?:callSite|startSite)\b/;

/** The frames of a recorded site, without the line of the error and the frames that recorded it. */
const framesOf = (site: CallSite): string | undefined => {
  const { stack } = site;

  if (typeof stack !== "string") {
    return undefined;
  }

  const lines = stack.split("\n");
  // "Error", then the recorder (which an engine may have inlined away), then
  // the code that asked for the site.
  let first = 1;

  while (first < lines.length && RECORDER.test(lines[first]!)) {
    first += 1;
  }

  return lines.slice(first).join("\n") || undefined;
};

/**
 * The frames that lead to the running code, taken now: under V8 they go on
 * through the functions that await it. JavaScriptCore stops at the `await`
 * of a query, so there they would name the library alone.
 */
const framesHere = (boundary: Function | undefined): string | undefined => {
  if (cheap || typeof Error.captureStackTrace !== "function") {
    return undefined;
  }

  const holder: { stack?: unknown } = {};

  Error.captureStackTrace(holder, boundary);

  const { stack } = holder;

  if (typeof stack !== "string") {
    return undefined;
  }

  // The first line is the holder's own text.
  const frames = stack.split("\n").slice(1).join("\n");

  return frames || undefined;
};

/** A frame of the runtime itself, which every stack of an async function ends with. */
const RUNTIME_FRAME = /\(node:|\(native[:)]|\bprocessTicksAndRejections\b/;

const header = (error: Error): string =>
  error.message ? `${error.name}: ${error.message}` : error.name;

/**
 * The failure of a query, with a stack that leads back to the code that ran
 * it: the frames of the recorded site, or without one the frames taken here,
 * which V8 continues through the awaiting functions. A database error gets
 * them instead of its own, which name only the driver's callback; an error
 * of Symmetria's own keeps its frames and gets them after. Anything else,
 * such as an error the application's own code threw, passes through as it
 * is. `boundary` is the function to leave out of frames taken here; `final`
 * is false for a site that may not be the application's, which a caller
 * further out may still replace.
 */
export const located = <Failure>(
  error: Failure,
  site: CallSite | undefined,
  boundary?: Function,
  final = true,
): Failure => {
  if (!(error instanceof Error) || placed.has(error)) {
    return error;
  }

  try {
    const frames = site ? framesOf(site) : framesHere(boundary);

    if (!frames) {
      return error;
    }

    if (error instanceof QueryError) {
      error.stack = `${header(error)}\n${frames}`;
    } else if (
      (error instanceof SymmetriaError ||
        error.message.startsWith("symmetria:")) &&
      typeof error.stack === "string"
    ) {
      // Made where the application called, it leads there already: the
      // two stacks share a frame that is not the runtime's own.
      const own = new Set(error.stack.split("\n"));

      if (
        !frames
          .split("\n")
          .some((frame) => own.has(frame) && !RUNTIME_FRAME.test(frame))
      ) {
        error.stack = `${error.stack}\n${frames}`;
      }
    } else {
      return error;
    }

    if (site && final) {
      placed.add(error);
    }
  } catch {
    // A frozen error, or a stack that cannot be written: it stays as it was.
  }

  return error;
};

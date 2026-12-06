/**
 * Ordering on a reserved connection, shared by sessions and transactions: one
 * operation at a time in call order, and the async context that tells whether
 * a call comes from inside a nested callback that holds the connection.
 */
import { AsyncLocalStorage } from "node:async_hooks";

type SerialQueue = {
  readonly run: <Value>(operation: () => Promise<Value>) => Promise<Value>;
};

const ignore = () => {};

/**
 * Runs each operation after the previous one settled. node-postgres
 * deprecates overlapping `client.query()` calls; Bun.SQL would pipeline them.
 */
export const createSerialQueue = (): SerialQueue => {
  let tail: Promise<unknown> = Promise.resolve();

  return {
    run: (operation) => {
      const result = tail.then(operation);
      tail = result.then(ignore, ignore);

      return result;
    },
  };
};

/** A nested callback (savepoint or session transaction) that holds its parent's connection. */
export type NestedFrame = { readonly parent: NestedFrame | undefined };

const frames = new AsyncLocalStorage<NestedFrame>();

/** A frame for a nested callback started from the current context. */
export const nestedFrame = (): NestedFrame => ({ parent: frames.getStore() });

/** Runs the nested operation so that calls made from its callbacks are recognised. */
export const runInFrame = <Value>(
  frame: NestedFrame,
  operation: () => Promise<Value>,
): Promise<Value> => frames.run(frame, operation);

/**
 * A pool connection the running code holds through a transaction, session or
 * stream loop of that pool; see `free()` in pool.ts.
 */
export type Holder = {
  readonly pool: object;
  open: boolean;
  /**
   * Set for a transaction or session: the pool's `close()` waits for its
   * callback, so it is refused inside one. A stream is ended instead.
   */
  readonly within?: "transaction" | "session";
  readonly stream?: true;
  /**
   * The stream claim this entry stands for in the code that started the
   * stream, which may or may not be the code that reads it (see `free()`).
   */
  readonly started?: Holder;
  /** How many rows the stream's reader has asked for so far. */
  progress?: () => number;
  /** Whether the stream is busy: its reader asked for a row it fetches or hands out. */
  busy?: () => boolean;
};

/** The holders of the running code, of every pool, carried as its async context. */
export const holders = new AsyncLocalStorage<readonly Holder[]>();

/**
 * What the running code holds: the nested callback it runs in and the pool
 * connections. A read that starts later than it was made runs in the context
 * where it was made, but with these from where it starts, so that it is
 * refused where it would wait for itself instead of waiting forever.
 */
export const currentFrame = (): NestedFrame | undefined => frames.getStore();

export const currentHolders = (): readonly Holder[] | undefined =>
  holders.getStore();

export const runHolding = <Value>(
  frame: NestedFrame | undefined,
  held: readonly Holder[] | undefined,
  run: () => Value,
): Value => frames.run(frame!, () => holders.run(held!, run));

/**
 * Whether the caller runs inside the frame. A parent operation queued behind
 * its nested callback while that callback waits for it would never run.
 */
export const callerInside = (frame: NestedFrame): boolean => {
  for (let current = frames.getStore(); current; current = current.parent) {
    if (current === frame) {
      return true;
    }
  }

  return false;
};

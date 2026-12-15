/** Narrow browser equivalents used only for synchronous, offline compilation. */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
export { Buffer } from "buffer";
export { default as isDeepStrictEqual } from "fast-deep-equal/es6";

export class AsyncLocalStorage<T> {
  private value: T | undefined;
  getStore() {
    return this.value;
  }
  run<R>(value: T, fn: () => R) {
    const previous = this.value;
    this.value = value;
    try {
      return fn();
    } finally {
      this.value = previous;
    }
  }
  static snapshot() {
    return <R>(fn: () => R) => fn();
  }
}
export const createHash = (algorithm: string) => {
  if (algorithm !== "sha256") throw new Error(`Unsupported hash: ${algorithm}`);
  const hash = sha256.create();
  return {
    update(input: string) {
      hash.update(new TextEncoder().encode(input));
      return this;
    },
    digest() {
      return bytesToHex(hash.digest());
    },
  };
};
const unavailable = () => {
  throw new Error("Preview supports offline SQL compilation only.");
};
export {
  unavailable as createServer,
  unavailable as timingSafeEqual,
  unavailable as randomUUID,
  unavailable as inspectQueryScreen,
};

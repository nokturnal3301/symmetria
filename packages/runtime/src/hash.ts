/**
 * SHA-256 of a text, as hex: the end of a derived name that is too long for
 * PostgreSQL (constraints, indexes, result keys).
 *
 * `node:crypto` takes several milliseconds to load, and most programs never
 * need a hash: it is therefore loaded when the first hash is asked for, not
 * when the library is imported. Where it cannot be loaded that way (a
 * browser, which compiles queries for the documentation's playground), the
 * same hash is computed here; both give the same text for every input.
 */

type NativeHash = (text: string) => string;

let native: NativeHash | null | undefined;

/** `node:crypto`'s hash, or null where the process cannot hand out built-in modules. */
const nativeHash = (): NativeHash | null => {
  try {
    const host =
      typeof process === "undefined"
        ? undefined
        : (process as {
            getBuiltinModule?: (name: string) => unknown;
          });
    const crypto =
      typeof host?.getBuiltinModule === "function"
        ? (host.getBuiltinModule("node:crypto") as
            | typeof import("node:crypto")
            | undefined)
        : undefined;

    if (typeof crypto?.createHash !== "function") {
      return null;
    }

    const { createHash } = crypto;

    return (text) => createHash("sha256").update(text).digest("hex");
  } catch {
    return null;
  }
};

/** The fractional parts of the cube roots of the first 64 primes (FIPS 180-4, 4.2.2). */
const ROUNDS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * SHA-256 without `node:crypto`, over the text's UTF-8 bytes as `node:crypto`
 * reads a string (an unpaired surrogate is U+FFFD in both).
 */
export const portableSha256Hex = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  const size = bytes.length;
  // The message, one 0x80 byte, zeros, then its length in bits as 64 bits:
  // a whole number of 64-byte blocks.
  const message = new Uint8Array((((size + 8) >> 6) + 1) << 6);
  const view = new DataView(message.buffer);

  message.set(bytes);
  message[size] = 0x80;
  view.setUint32(message.length - 8, Math.floor(size / 0x20000000));
  view.setUint32(message.length - 4, (size % 0x20000000) * 8);

  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);
  const words = new Uint32Array(64);

  for (let offset = 0; offset < message.length; offset += 64) {
    for (let index = 0; index < 16; index++) {
      words[index] = view.getUint32(offset + index * 4);
    }

    // Sums stay far below 2^53, and a Uint32Array keeps them modulo 2^32.
    for (let index = 16; index < 64; index++) {
      const early = words[index - 15]!;
      const late = words[index - 2]!;

      words[index] =
        words[index - 16]! +
        (((early >>> 7) | (early << 25)) ^
          ((early >>> 18) | (early << 14)) ^
          (early >>> 3)) +
        words[index - 7]! +
        (((late >>> 17) | (late << 15)) ^
          ((late >>> 19) | (late << 13)) ^
          (late >>> 10));
    }

    let a = state[0]!;
    let b = state[1]!;
    let c = state[2]!;
    let d = state[3]!;
    let e = state[4]!;
    let f = state[5]!;
    let g = state[6]!;
    let h = state[7]!;

    for (let index = 0; index < 64; index++) {
      const first =
        (h +
          (((e >>> 6) | (e << 26)) ^
            ((e >>> 11) | (e << 21)) ^
            ((e >>> 25) | (e << 7))) +
          ((e & f) ^ (~e & g)) +
          ROUNDS[index]! +
          words[index]!) |
        0;
      const second =
        ((((a >>> 2) | (a << 30)) ^
          ((a >>> 13) | (a << 19)) ^
          ((a >>> 22) | (a << 10))) +
          ((a & b) ^ (a & c) ^ (b & c))) |
        0;

      h = g;
      g = f;
      f = e;
      e = (d + first) | 0;
      d = c;
      c = b;
      b = a;
      a = (first + second) | 0;
    }

    state[0] = state[0]! + a;
    state[1] = state[1]! + b;
    state[2] = state[2]! + c;
    state[3] = state[3]! + d;
    state[4] = state[4]! + e;
    state[5] = state[5]! + f;
    state[6] = state[6]! + g;
    state[7] = state[7]! + h;
  }

  let hex = "";

  for (const word of state) {
    hex += word.toString(16).padStart(8, "0");
  }

  return hex;
};

/** SHA-256 of the text's UTF-8 bytes, as 64 lowercase hex digits. */
export const sha256Hex = (text: string): string => {
  if (native === undefined) {
    native = nativeHash();
  }

  return native ? native(text) : portableSha256Hex(text);
};

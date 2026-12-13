import { type ValueNode } from "../../expressions";

export const NUMBER_TEXT = /^-?\d+(?:\.\d+)?$/;

/** Types whose values a JS number orders exactly as PostgreSQL does. */
const ORDERED_NUMBER =
  /^(?:smallint|integer|bigint|int[248]?|double precision|float8|numeric|decimal)(?:\(\d+(?:,\s*\d+)?\))?$/;

/** ORDERED_NUMBER of types, found once. */
const orderedTypes = new Map<string, boolean>();

/** Whether a type's values a JS number orders exactly as PostgreSQL does (ORDERED_NUMBER). */
export const orderedNumber = (type: string): boolean => {
  let ordered = orderedTypes.get(type);

  if (ordered === undefined) {
    ordered = ORDERED_NUMBER.test(type);
    orderedTypes.set(type, ordered);
  }

  return ordered;
};

/** A value a JS number holds exactly: a number, a safe bigint or a number's own text. */
export const exactNumber = (value: unknown): number | undefined => {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }

  if (typeof value === "bigint") {
    return Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
  }

  if (typeof value !== "string" || !NUMBER_TEXT.test(value)) {
    return undefined;
  }

  const number = Number(value);

  return String(number) === value ? number : undefined;
};

/** Numbers from `from` to `to`, each end included or not; an infinite end is open. */
export type Interval = {
  readonly from: number;
  readonly fromIn: boolean;
  readonly to: number;
  readonly toIn: boolean;
};

/**
 * The numbers a term admits of one number operand (`x < 5`, `x = 5`,
 * `between(1, 3)`), as intervals in order that neither overlap nor touch.
 */
export type Range = {
  readonly key: string;
  readonly operand: ValueNode;
  readonly intervals: readonly Interval[];
};

export const EVERY_NUMBER: readonly Interval[] = Object.freeze([
  Object.freeze({ from: -Infinity, fromIn: false, to: Infinity, toIn: false }),
]);

/** Whether an interval holds no number. */
export const hollow = ({ from, fromIn, to, toIn }: Interval): boolean =>
  from > to || (from === to && !(fromIn && toIn));

/** Intervals in order, those that overlap or touch joined: the numbers any of them admits. */
export const union = (intervals: readonly Interval[]): Interval[] => {
  const sorted = intervals
    .filter((interval) => !hollow(interval))
    .sort((a, b) => a.from - b.from || Number(b.fromIn) - Number(a.fromIn));
  const joined: Interval[] = [];

  for (const interval of sorted) {
    const last = joined[joined.length - 1];

    if (
      last &&
      (interval.from < last.to ||
        (interval.from === last.to && (interval.fromIn || last.toIn)))
    ) {
      if (interval.to > last.to || (interval.to === last.to && interval.toIn)) {
        joined[joined.length - 1] = {
          ...last,
          to: interval.to,
          toIn: interval.toIn,
        };
      }
    } else {
      joined.push(interval);
    }
  }

  return joined;
};

/**
 * The position, in a list of intervals in order and apart, of the first one
 * that union() would not keep before `interval` and apart from it: the first
 * that ends after `interval` starts, or where it starts with either end
 * included.
 */
const firstNotBefore = (
  intervals: readonly Interval[],
  interval: Interval,
): number => {
  let low = 0;
  let high = intervals.length;

  while (low < high) {
    const middle = (low + high) >> 1;
    const { to, toIn } = intervals[middle]!;

    if (
      to < interval.from ||
      (to === interval.from && !toIn && !interval.fromIn)
    ) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  return low;
};

/** Whether a list of intervals in order, apart, shares a number with an interval. */
const meets = (intervals: readonly Interval[], interval: Interval): boolean => {
  let low = 0;
  let high = intervals.length;

  // The first interval that does not end below the interval's start.
  while (low < high) {
    const middle = (low + high) >> 1;
    const { to, toIn } = intervals[middle]!;

    if (
      to < interval.from ||
      (to === interval.from && !(toIn && interval.fromIn))
    ) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  const found = intervals[low];

  return (
    !!found &&
    (found.from < interval.to ||
      (found.from === interval.to && found.fromIn && interval.toIn))
  );
};

/**
 * A list of at most this many intervals, beside a longer one, is checked
 * against it gap by gap (see intersection()) instead of walked in full.
 */
const LOOKED_UP = 4;

/**
 * union() of two lists of intervals in order, apart, in one pass: a group's
 * range is read again in each group around it.
 */
export const unionOf = (
  first: readonly Interval[],
  second: readonly Interval[],
): readonly Interval[] => {
  if (!second.length) {
    return first;
  }

  if (!first.length) {
    return second;
  }

  // One interval apart from those of a long list goes in between them.
  const [one, other] =
    second.length === 1 ? [second[0]!, first] : [first[0]!, second];

  if ((second.length === 1 || first.length === 1) && !hollow(one)) {
    const position = firstNotBefore(other, one);
    const next = other[position];

    if (
      !next ||
      one.to < next.from ||
      (one.to === next.from && !one.toIn && !next.fromIn)
    ) {
      const joined = other.slice(0, position);

      joined.push(one);

      for (let index = position; index < other.length; index += 1) {
        joined.push(other[index]!);
      }

      return joined;
    }
  }

  const joined: Interval[] = [];
  let i = 0;
  let j = 0;

  while (i < first.length || j < second.length) {
    const a = first[i];
    const b = second[j];
    // In union()'s order: by the start, an included start first.
    const interval =
      !b ||
      (a && (a.from < b.from || (a.from === b.from && (a.fromIn || !b.fromIn))))
        ? a!
        : b;

    if (interval === a) {
      i += 1;
    } else {
      j += 1;
    }

    if (hollow(interval)) {
      continue;
    }

    const last = joined[joined.length - 1];

    if (
      last &&
      (interval.from < last.to ||
        (interval.from === last.to && (interval.fromIn || last.toIn)))
    ) {
      if (interval.to > last.to || (interval.to === last.to && interval.toIn)) {
        joined[joined.length - 1] = {
          ...last,
          to: interval.to,
          toIn: interval.toIn,
        };
      }
    } else {
      joined.push(interval);
    }
  }

  return joined;
};

/** The numbers both lists of intervals (in order, apart) admit. */
export const intersection = (
  first: readonly Interval[],
  second: readonly Interval[],
): readonly Interval[] => {
  // Every number leaves the other list as it is.
  if (everyNumber(first)) {
    return second;
  }

  if (everyNumber(second)) {
    return first;
  }

  // A long list that meets none of the few gaps a short one leaves lies
  // inside the short one and stays as it is (`x <> 5` beside x's many
  // pieces).
  for (const [long, short] of [
    [first, second],
    [second, first],
  ] as const) {
    if (short.length <= LOOKED_UP && long.length > LOOKED_UP) {
      const gaps = firstGaps(short, LOOKED_UP + 1);

      if (!gaps.some((gap) => meets(long, gap))) {
        return long;
      }
    }
  }

  const shared: Interval[] = [];
  let i = 0;
  let j = 0;

  while (i < first.length && j < second.length) {
    const a = first[i]!;
    const b = second[j]!;
    const from = Math.max(a.from, b.from);
    const fromIn =
      a.from === b.from
        ? a.fromIn && b.fromIn
        : a.from > b.from
          ? a.fromIn
          : b.fromIn;
    const to = Math.min(a.to, b.to);
    const toIn =
      a.to === b.to ? a.toIn && b.toIn : a.to < b.to ? a.toIn : b.toIn;

    if (!(from > to || (from === to && !(fromIn && toIn)))) {
      // An interval the other one holds whole is kept as it is.
      shared.push(
        a.from === from && a.fromIn === fromIn && a.to === to && a.toIn === toIn
          ? a
          : b.from === from &&
              b.fromIn === fromIn &&
              b.to === to &&
              b.toIn === toIn
            ? b
            : { from, fromIn, to, toIn },
      );
    }

    if (a.to < b.to || (a.to === b.to && !a.toIn)) {
      i += 1;
    } else {
      j += 1;
    }
  }

  return shared;
};

/** The numbers intervals (in order, apart) leave out. */
export const complement = (intervals: readonly Interval[]): Interval[] => {
  const gaps: Interval[] = [];
  let from = -Infinity;
  let fromIn = false;

  for (const interval of intervals) {
    const gap = { from, fromIn, to: interval.from, toIn: !interval.fromIn };

    if (!hollow(gap)) {
      gaps.push(gap);
    }

    from = interval.to;
    fromIn = !interval.toIn;
  }

  if (from !== Infinity) {
    gaps.push({ from, fromIn, to: Infinity, toIn: false });
  }

  return gaps;
};

/** Whether intervals in order, apart, admit every number. */
export const everyNumber = (intervals: readonly Interval[]): boolean =>
  intervals.length === 1 &&
  intervals[0]!.from === -Infinity &&
  intervals[0]!.to === Infinity;

/** Whether intervals in order, apart, hold a number. */
export const holds = (
  intervals: readonly Interval[],
  value: number,
): boolean => {
  let low = 0;
  let high = intervals.length;

  // The first interval that does not end below the number.
  while (low < high) {
    const middle = (low + high) >> 1;
    const { to, toIn } = intervals[middle]!;

    if (to < value || (to === value && !toIn)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  const found = intervals[low];

  return (
    !!found && (value > found.from || (value === found.from && found.fromIn))
  );
};

/** A number in an interval (that holds one), or undefined. */
export const numberIn = (interval: Interval): number | undefined => {
  const { from, fromIn, to, toIn } = interval;
  const value = fromIn
    ? from
    : toIn
      ? to
      : from === -Infinity
        ? to === Infinity
          ? 0
          : to - 1
        : to === Infinity
          ? from + 1
          : from + (to - from) / 2;

  // Far from 0, a number and its neighbour can be one.
  return holds([interval], value) ? value : undefined;
};

/** The first `limit` intervals of complement(intervals), without the rest. */
export const firstGaps = (
  intervals: readonly Interval[],
  limit: number,
): Interval[] => {
  const gaps: Interval[] = [];
  let from = -Infinity;
  let fromIn = false;

  for (const interval of intervals) {
    if (gaps.length >= limit) {
      return gaps;
    }

    const gap = { from, fromIn, to: interval.from, toIn: !interval.fromIn };

    if (!hollow(gap)) {
      gaps.push(gap);
    }

    from = interval.to;
    fromIn = !interval.toIn;
  }

  if (gaps.length < limit && from !== Infinity) {
    gaps.push({ from, fromIn, to: Infinity, toIn: false });
  }

  return gaps;
};

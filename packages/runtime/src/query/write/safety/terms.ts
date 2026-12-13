import { type PredicateDescription, type ValueNode } from "../../expressions";
import {
  type Range,
  type Interval,
  EVERY_NUMBER,
  intersection,
  unionOf,
  orderedNumber,
  exactNumber,
  hollow,
  complement,
} from "./ranges";
import {
  type GroupDescription,
  written,
  type Analysis,
  jsonNullInner,
  RANGELESS,
} from "./values";
import {
  boundNode,
  literalValue,
  castOf,
  UNKNOWN,
  operandKey,
  valueKey,
  literalKey,
} from "./keys";
import { jsonNullTested, boundToNull } from "./nulls";
import { freeze } from "../../plan/freeze";
import { sqlTypeOf } from "./comparison";

export type Comparison = Extract<PredicateDescription, { kind: "comparison" }>;

/**
 * A condition as `sign ? core : NOT core`, in the form opposite conditions
 * share; `coreOf()` makes the core, which only a found pair needs.
 */
export type Term = {
  readonly sign: boolean;
  /** The same key is the same condition; without one, only sameExpression() tells. */
  readonly key: string | undefined;
  readonly range: Range | undefined;
  /** The condition, negated as written or a comparison before its rewrite. */
  readonly base: PredicateDescription;
  /** A comparison's operator and right side in the shared form. */
  readonly operator: Comparison["operator"] | undefined;
  readonly right: ValueNode | undefined;
  /**
   * What an `IS [NOT] DISTINCT FROM` of a value answers, with the term's
   * sign, where its operand is NULL (or JSON null read as NULL): TRUE for
   * IS DISTINCT FROM, FALSE for IS NOT DISTINCT FROM, the other way below a
   * not(). It is never NULL, and elsewhere it is the opposite of its pair.
   */
  readonly onNull?: boolean | undefined;
};

export const coreOf = (term: Term): PredicateDescription => {
  const { base } = term;

  switch (base.kind) {
    case "comparison":
      return term.operator === base.operator && term.right === base.right
        ? base
        : { ...base, operator: term.operator!, right: term.right! };
    case "nullCheck":
    case "membership":
    case "exists":
      return base.negated ? { ...base, negated: false } : base;
    default:
      return base;
  }
};

/** A term without a key, operator or range: only the same description matches it. */
export const plainTerm = (
  base: PredicateDescription,
  sign: boolean,
  key?: string,
  range?: Range,
): Term => ({
  sign,
  key,
  range,
  base,
  operator: undefined,
  right: undefined,
});

/**
 * The numbers `x < n` (`"<"`), `x > n` (`">"`) or `x = n` (`"="`) admits,
 * or with `sign` false its opposite admits.
 */
const admitted = (
  operator: "<" | ">" | "=",
  value: number,
  sign: boolean,
): readonly Interval[] => {
  const below = operator === "<" ? sign : operator === ">" && !sign;

  if (operator !== "=") {
    // Below `value` (`<`, NOT `>`), or above it (`>`, NOT `<`); NOT includes it.
    return below
      ? [{ from: -Infinity, fromIn: false, to: value, toIn: !sign }]
      : [{ from: value, fromIn: !sign, to: Infinity, toIn: false }];
  }

  return sign
    ? [{ from: value, fromIn: true, to: value, toIn: true }]
    : [
        { from: -Infinity, fromIn: false, to: value, toIn: false },
        { from: value, fromIn: false, to: Infinity, toIn: false },
      ];
};

/** At most this many conditions of one group are read as one range. */
export const RANGE_TERMS = 16;

/** Whether a group compares with a parameter anywhere, found once. */
const valuedGroups = new WeakMap<GroupDescription, boolean>();

const placeholderBound = (node: ValueNode): boolean =>
  boundNode(node)?.kind === "placeholder";

/** Whether a condition compares with a parameter, whose value an execution binds. */
const valued = (description: PredicateDescription): boolean => {
  const current = written(description);

  switch (current.kind) {
    case "not":
    case "notTrue":
      return valued(current.predicate);
    case "group": {
      let found = valuedGroups.get(current);

      if (found === undefined) {
        found = current.predicates.some(valued);
        valuedGroups.set(current, found);
      }

      return found;
    }
    case "comparison":
      return placeholderBound(current.left) || placeholderBound(current.right);
    case "membership":
      return (
        Array.isArray(current.values) &&
        (current.values as readonly ValueNode[]).some(placeholderBound)
      );
    case "between":
      return (
        placeholderBound(current.value) ||
        placeholderBound(current.lower) ||
        placeholderBound(current.upper)
      );
    default:
      return false;
  }
};

/** A group of conditions that are neither groups nor negations. */
export const flat = (group: GroupDescription): boolean =>
  group.predicates.every((child) => {
    const { kind } = written(child);

    return kind !== "group" && kind !== "not" && kind !== "notTrue";
  });

/**
 * The ranges of groups with groups or negations in them, by sign, found once:
 * of any such group without an analysis of bound values, and of one without
 * parameters in every analysis.
 */
const groupRanges = new WeakMap<GroupDescription, (Range | null)[]>();

/**
 * The numbers a group of conditions of one number operand admits together
 * (`and(x.atLeast(5), x.atLeast(4))`), negated by De Morgan below a not().
 */
const groupRange = (
  group: GroupDescription,
  analysis: Analysis,
  sign: boolean,
): Range | undefined => {
  if (group.predicates.length > RANGE_TERMS) {
    return undefined;
  }

  // A range is read again for each group around it: each is kept.
  const kept = !flat(group) && (!analysis.bound || !valued(group));
  const position = sign ? 1 : 0;

  if (kept) {
    const cached = groupRanges.get(group)?.[position];

    if (cached !== undefined) {
      return cached ?? undefined;
    }
  }

  const range = joinedRange(group, analysis, sign);

  if (kept) {
    let entry = groupRanges.get(group);

    if (!entry) {
      entry = [];
      groupRanges.set(group, entry);
    }

    entry[position] = range ?? null;
  }

  return range;
};

/** groupRange() of a group of at most RANGE_TERMS conditions, not kept. */
const joinedRange = (
  group: GroupDescription,
  analysis: Analysis,
  sign: boolean,
): Range | undefined => {
  // NOT (a AND b) is NOT a OR NOT b, NOT (a OR b) NOT a AND NOT b.
  const every = (group.operator === "AND") === sign;
  let range: Range | undefined;
  let intervals: readonly Interval[] = every ? EVERY_NUMBER : [];

  for (const child of group.predicates) {
    const part = rangeOf(child, analysis, sign);

    if (!part || (range && part.key !== range.key)) {
      return undefined;
    }

    range = range ?? part;
    intervals = every
      ? intersection(intervals, part.intervals)
      : unionOf(intervals, part.intervals);
  }

  return range && { ...range, intervals };
};

/** The numbers a condition admits of one number operand, as its term reads them. */
const rangeOf = (
  description: PredicateDescription,
  analysis: Analysis,
  sign: boolean,
): Range | undefined => {
  const current = written(description);

  switch (current.kind) {
    case "not":
      return rangeOf(current.predicate, analysis, !sign);
    // A range counts only for an operand never NULL, where P IS NOT TRUE is NOT P.
    case "notTrue":
      return rangeOf(current.predicate, analysis, !sign);
    case "group":
      return jsonNullTested(current)
        ? undefined
        : groupRange(current, analysis, sign);
    case "between":
      return betweenRange(current, analysis, sign);
    case "comparison":
      return termOf(current, analysis, sign).range;
    case "membership":
      return Array.isArray(current.values) && current.values.length === 1
        ? termOf(current, analysis, sign).range
        : undefined;
    default:
      return undefined;
  }
};

/**
 * `a <> b` is NOT `a = b`, `a >= b` NOT `a < b`, `a <= b` NOT `a > b`, and
 * `IS DISTINCT FROM` NOT `IS NOT DISTINCT FROM`.
 */
export const OPPOSITES: Readonly<Record<string, Comparison["operator"]>> = {
  "<>": "=",
  ">=": "<",
  "<=": ">",
  "IS DISTINCT FROM": "IS NOT DISTINCT FROM",
};

/** `true`, bound as the literal it replaces is. */
const trueLiteral = (cast: string | undefined): ValueNode =>
  freeze(
    cast
      ? { kind: "parameter", value: true, cast }
      : { kind: "parameter", value: true },
  );

const comparisonTerm = (
  description: Comparison,
  analysis: Analysis,
  positive: boolean,
): Term => {
  let sign = positive;
  let operator = description.operator;
  let right = description.right;
  const opposite = OPPOSITES[operator];

  if (opposite) {
    operator = opposite;
    sign = !sign;
  }

  const value = literalValue(right, analysis);
  const cast = castOf(right);
  // Against a value, IS NOT DISTINCT FROM is = where the other side is not
  // NULL: `isDistinctFrom(2)` is the opposite of `is(2)` there. It reads
  // JSON null as NULL alike: NULLIF(x, 'null') IS DISTINCT FROM 2 is
  // x IS DISTINCT FROM 2.
  const distinct =
    operator === "IS NOT DISTINCT FROM" && value !== UNKNOWN && value !== null;

  if (distinct) {
    operator = "=";
  }

  // `flag = false` is NOT `flag = true`, NULL alike for a NULL flag.
  const flipped = operator === "=" && value === false;

  if (flipped) {
    right = trueLiteral(cast);
    sign = !sign;
  }

  const left = operandKey(
    distinct
      ? (jsonNullInner(description.left) ?? description.left)
      : description.left,
  );
  const compared =
    left === undefined
      ? undefined
      : value === UNKNOWN
        ? valueKey(right, analysis)
        : literalKey(flipped ? true : value, cast);
  const number =
    analysis !== RANGELESS &&
    left !== undefined &&
    (operator === "<" || operator === ">" || operator === "=") &&
    orderedNumber(sqlTypeOf(description.left))
      ? exactNumber(value)
      : undefined;

  return {
    sign,
    key:
      compared === undefined
        ? undefined
        : `${operator}\u0001${left}\u0001${compared}`,
    // `x < 5` admits values below 5 and NOT `x < 5` those from 5 on.
    range:
      number !== undefined
        ? {
            key: left!,
            operand: description.left,
            intervals: admitted(operator as "<" | ">" | "=", number, sign),
          }
        : undefined,
    base: description,
    operator,
    right,
    // IS DISTINCT FROM a value holds where the operand is NULL, IS NOT
    // DISTINCT FROM does not; a negative sign turns it around.
    onNull: distinct
      ? (description.operator === "IS DISTINCT FROM") === positive
      : undefined,
  };
};

/** The numbers `between(a, b)` of a number operand admits, or with `sign` false NOT it. */
const betweenRange = (
  description: Extract<PredicateDescription, { kind: "between" }>,
  analysis: Analysis,
  sign: boolean,
): Range | undefined => {
  const key = operandKey(description.value);
  const from = exactNumber(literalValue(description.lower, analysis));
  const to = exactNumber(literalValue(description.upper, analysis));

  if (
    key === undefined ||
    from === undefined ||
    to === undefined ||
    !orderedNumber(sqlTypeOf(description.value))
  ) {
    return undefined;
  }

  const interval = { from, fromIn: true, to, toIn: true };
  const intervals = hollow(interval) ? [] : [interval];

  return {
    key,
    operand: description.value,
    intervals: sign ? intervals : complement(intervals),
  };
};

/** The keys of a list without a parameter, found once. */
const listKeyCache = new WeakMap<object, readonly string[] | null>();

/**
 * The keys of a list's values, in order, each once; undefined when a value
 * has none. One value written twice is one value.
 */
const listKeys = (
  description: Extract<PredicateDescription, { kind: "membership" }>,
  analysis: Analysis,
): readonly string[] | undefined => {
  const cached = listKeyCache.get(description);

  // Only a list without a parameter is kept.
  if (cached !== undefined) {
    return cached ?? undefined;
  }

  const values = description.values as readonly ValueNode[];
  const fixed = !values.some((node) => boundNode(node)?.kind === "placeholder");
  const keys = new Set<string>();
  let complete = true;

  for (const node of values) {
    const key = valueKey(node, analysis);

    if (key === undefined) {
      complete = false;
      break;
    }

    keys.add(key);
  }

  const found = complete ? [...keys].sort() : undefined;

  if (fixed) {
    listKeyCache.set(description, found ?? null);
  }

  return found;
};

export const termOf = (
  description: PredicateDescription,
  analysis: Analysis,
  sign = true,
): Term => {
  const current = written(description);

  switch (current.kind) {
    case "not":
      return termOf(current.predicate, analysis, !sign);
    // A pair or a range counts only where the condition is never NULL, and
    // there P IS NOT TRUE is NOT P.
    case "notTrue":
      return termOf(current.predicate, analysis, !sign);
    case "group": {
      const value = jsonNullTested(current);
      const key = value && operandKey(value);

      // is(null) and its opposite isNot(null) of a NOT NULL jsonb column.
      return key === undefined
        ? plainTerm(
            current,
            sign,
            undefined,
            analysis === RANGELESS
              ? undefined
              : groupRange(current, analysis, sign),
          )
        : plainTerm(
            { kind: "nullCheck", value: value!, negated: false },
            current.operator === "OR" ? sign : !sign,
            `j${key}`,
          );
    }
    case "nullCheck": {
      // `NULLIF(x, 'null'::jsonb) IS NULL` is is(null) of x, as the
      // `x IS NULL OR x = 'null'::jsonb` of a NOT NULL jsonb column is.
      const json = jsonNullInner(current.value);
      const key = operandKey(json ?? current.value);

      return plainTerm(
        current,
        current.negated ? !sign : sign,
        key === undefined ? undefined : `${json ? "j" : "n"}${key}`,
      );
    }
    case "membership": {
      const positive = current.negated ? !sign : sign;

      if (!Array.isArray(current.values)) {
        return plainTerm(current, positive);
      }

      const values = current.values as readonly ValueNode[];
      const left = values.length > 1 ? operandKey(current.value) : undefined;
      const keys = left === undefined ? undefined : listKeys(current, analysis);

      // in([x]) is is(x), notIn([x]) isNot(x); so is a list of one value
      // written more than once.
      if (values.length === 1 || keys?.length === 1) {
        return comparisonTerm(
          {
            kind: "comparison",
            left: current.value,
            operator: "=",
            right: values[0]!,
          },
          analysis,
          positive,
        );
      }

      // The same values in any order are the same list.
      return plainTerm(
        current,
        positive,
        keys && `m${left}\u0001${keys.join("\u0001")}`,
      );
    }
    case "between": {
      const value = operandKey(current.value);
      const lower =
        value === undefined ? undefined : valueKey(current.lower, analysis);
      const upper =
        lower === undefined ? undefined : valueKey(current.upper, analysis);

      return plainTerm(
        current,
        sign,
        upper === undefined
          ? undefined
          : `b${value}\u0001${lower}\u0001${upper}`,
        analysis === RANGELESS
          ? undefined
          : betweenRange(current, analysis, sign),
      );
    }
    case "exists":
      return plainTerm(current, current.negated ? !sign : sign);
    case "comparison": {
      const nulled = boundToNull(current, analysis);

      if (nulled) {
        return termOf(nulled, analysis, sign);
      }

      // IS DISTINCT FROM NULL is isNot(null), IS NOT DISTINCT FROM NULL is(null).
      if (
        (current.operator === "IS DISTINCT FROM" ||
          current.operator === "IS NOT DISTINCT FROM") &&
        literalValue(current.right, analysis) === null
      ) {
        return termOf(
          {
            kind: "nullCheck",
            value: current.left,
            negated: current.operator === "IS DISTINCT FROM",
          },
          analysis,
          sign,
        );
      }

      return comparisonTerm(current, analysis, sign);
    }
    default:
      return plainTerm(current, sign);
  }
};

export const dual = (
  operator: GroupDescription["operator"],
): GroupDescription["operator"] => (operator === "AND" ? "OR" : "AND");

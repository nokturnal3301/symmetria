import { type Term, flat, RANGE_TERMS, dual, plainTerm } from "./terms";
import {
  type ValueNode,
  type PredicateDescription,
  type PlaceholderNode,
} from "../../expressions";
import {
  type Interval,
  type Range,
  firstGaps,
  numberIn,
  holds,
  complement,
  union,
  everyNumber,
} from "./ranges";
import {
  type Opposition,
  type Analysis,
  type GroupDescription,
  written,
  jsonNullInner,
  castInner,
} from "./values";
import { jsonNullTested } from "./nulls";
import { freeze } from "../../plan/freeze";

/**
 * Above this many terms, counted with those of the groups it spreads into
 * (see termsOf()), a group is not searched for opposites or ranges: a bound
 * on the work one filter's check does. Such a group finds nothing, and the
 * groups of the same operator inside it are not searched either.
 */
export const OPPOSED_TERMS = 1024;

/**
 * At most this many pairs of terms without a key (groups, subqueries,
 * arithmetic and other expressions) are compared in full with sameExpression() in one group's search, as each
 * comparison walks both conditions; pairs past it are not found there.
 */
export const COMPARED_TERMS = 256;

/** The terms of one key, by sign. */
export type Signs = { yes?: Term; no?: Term };

/**
 * The numbers one operand's terms admit together: an OR admits what any term
 * admits, an AND what no term leaves out. Each term's numbers wait in
 * `added` until decided() needs them joined; an AND joins what its terms
 * leave out (`x <> 5` leaves out one number), so a term costs the same in
 * both.
 */
export type Bounds = {
  readonly operand: ValueNode;
  /** Joined: the numbers any term admits (OR) or leaves out (AND). */
  intervals: readonly Interval[];
  /** The numbers each term added since they were last joined admits. */
  readonly added: (readonly Interval[])[];
  /** Whether the intervals reach below every number, and above it. */
  below: boolean;
  above: boolean;
};

/**
 * A group's terms that no bound value changes, searched once, and those the
 * values of each execution decide.
 */
export type Index = {
  readonly fixed: Opposition;
  readonly keyed: ReadonlyMap<string, Signs>;
  readonly bounds: ReadonlyMap<string, Bounds>;
  readonly live: readonly PredicateDescription[];
  /** Groups searched with the fixed terms, whose range the values decide. */
  readonly ranged: readonly PredicateDescription[];
  /**
   * Whether the search finds whatever the search of a group among its terms
   * finds (one it collects as its own below an even number of not()s), so
   * that group below not()s needs no search of its own (see IN_TERMS). Not
   * when the group has too many terms to search (OPPOSED_TERMS), used up its
   * COMPARED_TERMS comparisons, or holds terms of one key and sign of which
   * one is an `IS [NOT] DISTINCT FROM` of a value and another is not (or may
   * be, at some values): only the first of them is kept, so whether a pair
   * holds where its values are NULL depends on which comes first.
   */
  readonly covers: boolean;
  /** Whether the values of an execution can add to what the fixed terms find (see valuesDecide()). */
  readonly changes: boolean;
  /**
   * A parameter that the terms the values decide compare with: read when
   * oppositionOf() takes the search from this check's cache, so that a
   * prepared write still sees the group consult a value (see residualOf()).
   */
  readonly consults?: PlaceholderNode;
};

export const NO_OPPOSITION: Opposition = Object.freeze({
  pairs: [],
  ranges: [],
});

/**
 * The index of a group whose search can find nothing: fewer than two terms,
 * terms that test one column each, terms whose operators allow no pair and no
 * range (see searchable()), or is(null) of a NOT NULL jsonb column.
 */
export const NO_INDEX: Index = Object.freeze({
  fixed: NO_OPPOSITION,
  keyed: new Map(),
  bounds: new Map(),
  live: [],
  ranged: [],
  covers: true,
  changes: false,
});

/** A group of too many terms to search. */
export const UNSEARCHED: Index = Object.freeze({ ...NO_INDEX, covers: false });

/** The analysis that reads terms without parameters, which consult no value. */
export const UNBOUND: Analysis = Object.freeze({ roots: [] });

export const indexes = new WeakMap<GroupDescription, Index>();

/**
 * Keeps a term under its key and sign, unless a term is kept there already
 * (the first one stays); true when it is kept and the key holds both signs.
 */
export const signed = (
  keyed: Map<string, Signs>,
  term: Term,
  key: string,
): boolean => {
  let signs = keyed.get(key);

  if (!signs) {
    signs = {};
    keyed.set(key, signs);
  }

  if (term.sign ? signs.yes : signs.no) {
    return false;
  }

  if (term.sign) {
    signs.yes = term;
  } else {
    signs.no = term;
  }

  return !!(term.sign ? signs.no : signs.yes);
};

/**
 * Adds the numbers a term admits to its operand's bounds, to be joined by
 * decided(), and notes the ends that what it admits (OR) or leaves out (AND)
 * reaches.
 */
export const bounded = (
  operator: GroupDescription["operator"],
  bounds: Map<string, Bounds>,
  range: Range,
  fixed?: ReadonlyMap<string, Bounds>,
): void => {
  let entry = bounds.get(range.key);

  if (!entry) {
    // From the terms no value changes, whose own entry stays as it is.
    const start = fixed?.get(range.key);

    entry = {
      operand: range.operand,
      intervals: start?.intervals ?? [],
      added: start ? [...start.added] : [],
      below: !!start?.below,
      above: !!start?.above,
    };
    bounds.set(range.key, entry);
  }

  const { intervals } = range;
  // What an AND's term leaves out reaches an end its numbers do not.
  const below = intervals[0]?.from === -Infinity;
  const above = intervals[intervals.length - 1]?.to === Infinity;

  entry.added.push(intervals);
  entry.below ||= operator === "OR" ? below : !below;
  entry.above ||= operator === "OR" ? above : !above;
};

/** At most this many terms of one operand are first tried for a number they leave undecided. */
const WITNESS_TERMS = 8;

/** At most this many numbers are tried. */
const WITNESSES = 4;

/**
 * Whether a number shows that an operand's terms admit not every number (OR:
 * one no term admits) or some number (AND: one every term admits), found
 * without joining all their numbers; false when none of the few tried shows
 * it.
 */
const witnessed = (
  operator: GroupDescription["operator"],
  entry: Bounds,
): boolean => {
  const { added } = entry;
  const first = added[0];

  if (!first || added.length > WITNESS_TERMS) {
    return false;
  }

  // OR: numbers the first term leaves out; AND: numbers it admits.
  const candidates = operator === "OR" ? firstGaps(first, WITNESSES) : first;
  const tried = Math.min(candidates.length, WITNESSES);
  const admitted = operator === "AND";

  for (let index = 0; index < tried; index += 1) {
    const value = numberIn(candidates[index]!);

    // Joined, the numbers any term admits (OR) or leaves out (AND).
    if (value === undefined || holds(entry.intervals, value)) {
      continue;
    }

    let shown = true;

    for (let other = 1; other < added.length && shown; other += 1) {
      shown = holds(added[other]!, value) === admitted;
    }

    if (shown) {
      return true;
    }
  }

  return false;
};

/**
 * Whether an operand's terms admit every number (OR) or none (AND): what
 * they admit, or leave out, covers every number. The numbers are joined in
 * order once all are added, unless a number found first shows otherwise.
 */
export const decided = (
  operator: GroupDescription["operator"],
  entry: Bounds,
): boolean => {
  // Numbers without end both ways take a piece without end each way.
  if (!entry.below || !entry.above) {
    return false;
  }

  if (entry.added.length) {
    if (witnessed(operator, entry)) {
      return false;
    }

    const pieces = [...entry.intervals];

    for (const intervals of entry.added) {
      for (const interval of operator === "OR"
        ? intervals
        : complement(intervals)) {
        pieces.push(interval);
      }
    }

    entry.intervals = union(pieces);
    entry.added.length = 0;
  }

  return everyNumber(entry.intervals);
};

/** Whether a pair decides its group where its values are NULL too. */
export const certainly = (
  operator: GroupDescription["operator"],
  first: Term,
  second: Term | undefined,
): boolean =>
  first.onNull === (operator === "OR") ||
  second?.onNull === (operator === "OR");

/** testedColumn() of groups with groups or negations in them, found once (null for none). */
const testedColumns = new WeakMap<GroupDescription, object | null>();

/**
 * The column a condition tests, for a quick look whether two conditions can
 * meet; undefined when it is not one column (a group, a subquery).
 */
const testedColumn = (
  description: PredicateDescription,
): object | undefined => {
  const current = written(description);

  // Only a group of groups is read again for each group around it.
  if (current.kind !== "group" || flat(current)) {
    return columnTested(current);
  }

  const cached = testedColumns.get(current);

  if (cached !== undefined) {
    return cached ?? undefined;
  }

  const found = columnTested(current);

  testedColumns.set(current, found ?? null);

  return found;
};

/** The column a value is, or reads through JSON null, a cast to text or a JSON path. */
const columnOf = (node: ValueNode): object | undefined => {
  const inner =
    node.kind === "raw"
      ? (jsonNullInner(node) ?? castInner(node, "text"))
      : node.kind === "jsonPath"
        ? node.value
        : node;

  return inner?.kind === "column"
    ? inner.description.column
    : inner && inner !== node
      ? columnOf(inner)
      : undefined;
};

/** testedColumn() of a condition as written. */
const columnTested = (current: PredicateDescription): object | undefined => {
  switch (current.kind) {
    case "not":
    case "notTrue":
      return testedColumn(current.predicate);
    case "comparison":
      return columnOf(current.left);
    case "nullCheck":
    case "membership":
    case "between":
      return columnOf(current.value);
    case "group": {
      const value = jsonNullTested(current);

      if (value) {
        return columnOf(value);
      }

      // A group whose conditions all test one column tests that column.
      let found: object | undefined;

      if (current.predicates.length > RANGE_TERMS) {
        return undefined;
      }

      for (const child of current.predicates) {
        const tested = testedColumn(child);

        if (!tested || (found && tested !== found)) {
          return undefined;
        }

        found = tested;
      }

      return found;
    }
    default:
      return undefined;
  }
};

/** A group, below not()s or not. */
export const grouped = (description: PredicateDescription): boolean => {
  const current = written(description);

  return current.kind === "not" || current.kind === "notTrue"
    ? grouped(current.predicate)
    : current.kind === "group";
};

/**
 * Terms that test one column each, every column once: no two of them can be
 * opposites or ranges of one operand, so the group needs no search.
 */
export const apart = (terms: readonly PredicateDescription[]): boolean => {
  const seen: object[] = [];

  // The other conditions first: a column they test twice answers without
  // reading the groups.
  for (const groups of [false, true]) {
    for (const description of terms) {
      if (grouped(description) !== groups) {
        continue;
      }

      const column = testedColumn(description);

      if (!column || seen.includes(column)) {
        return false;
      }

      seen.push(column);
    }
  }

  return true;
};

/**
 * A group whose conditions an AND or OR of `operator` collects as its own
 * (see termsOf()), below an odd number of not()s with `negate`.
 */
const spreadsInto = (
  current: PredicateDescription,
  operator: GroupDescription["operator"],
  negate: boolean,
): current is GroupDescription =>
  current.kind === "group" &&
  (negate ? dual(current.operator) : current.operator) === operator &&
  !jsonNullTested(current);

/** A group's terms, and those of them kept whole beside the terms they spread into. */
type Collected = {
  readonly terms: readonly PredicateDescription[];
  readonly wholes: ReadonlySet<PredicateDescription>;
};

const NO_WHOLES: ReadonlySet<PredicateDescription> = new Set();

/**
 * The conditions an AND or OR searches as its own: those of nested groups of
 * the same operator, and by De Morgan those of the other operator below a
 * not() (in an OR, `not(and(a, b))` is `not(a)` and `not(b)`). Undefined for
 * more than `limit` of them.
 */
export const termsOf = (
  group: GroupDescription,
  limit = Infinity,
): Collected | undefined => {
  // Conditions that are neither groups nor negations are the terms as they are.
  if (
    group.predicates.every((child) => {
      const current = written(child);

      return current.kind !== "group" && current.kind !== "not";
    })
  ) {
    return group.predicates.length > limit
      ? undefined
      : { terms: group.predicates, wholes: NO_WHOLES };
  }

  const terms: PredicateDescription[] = [];
  let wholes: Set<PredicateDescription> | undefined;
  const collect = (description: PredicateDescription, negate: boolean) => {
    // Past the limit, the rest is not collected.
    if (terms.length > limit) {
      return;
    }

    const current = written(description);

    if (current.kind === "not") {
      if (negate) {
        collect(current.predicate, false);
      } else {
        // Kept whole too, as the opposite of the same group written plainly.
        terms.push(description);

        if (spreadsInto(written(current.predicate), group.operator, true)) {
          wholes ??= new Set();
          wholes.add(description);
          collect(current.predicate, true);
        }
      }
    } else if (spreadsInto(current, group.operator, negate)) {
      for (const child of current.predicates) {
        collect(child, negate);
      }
    } else {
      terms.push(
        negate ? freeze({ kind: "not", predicate: description }) : description,
      );
    }
  };

  for (const child of group.predicates) {
    collect(child, false);
  }

  return terms.length > limit
    ? undefined
    : { terms, wholes: wholes ?? NO_WHOLES };
};

/** How many terms termsOf() collects from a group it spreads, by operator and sign, found once. */
export const termCounts = new WeakMap<GroupDescription, number[]>();

/** How many terms termsOf() collects from a condition (see collect() there). */
export const termCount = (
  description: PredicateDescription,
  operator: GroupDescription["operator"],
  negate: boolean,
): number => {
  const current = written(description);

  if (current.kind === "not") {
    return negate
      ? termCount(current.predicate, operator, false)
      : spreadsInto(written(current.predicate), operator, true)
        ? 1 + termCount(current.predicate, operator, true)
        : 1;
  }

  if (!spreadsInto(current, operator, negate)) {
    return 1;
  }

  const position = (operator === "OR" ? 2 : 0) + (negate ? 1 : 0);
  const cached = termCounts.get(current)?.[position];

  if (cached !== undefined) {
    return cached;
  }

  let count = 0;

  for (const child of current.predicates) {
    count += termCount(child, operator, negate);
  }

  let entry = termCounts.get(current);

  if (!entry) {
    entry = [];
    termCounts.set(current, entry);
  }

  entry[position] = count;

  return count;
};

/**
 * The term of a group kept whole beside the terms it spreads into (see
 * termsOf()): `not(G)`, compared in full with the other terms. Its range is
 * theirs together, so it adds none.
 */
export const wholeTerm = (description: PredicateDescription): Term => {
  const negation = written(description) as Extract<
    PredicateDescription,
    { kind: "not" }
  >;

  return plainTerm(written(negation.predicate), false);
};

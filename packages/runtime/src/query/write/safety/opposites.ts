import {
  type PredicateDescription,
  type PlaceholderNode,
} from "../../expressions";
import {
  type GroupDescription,
  RANGELESS,
  type Analysis,
  type Opposition,
  written,
} from "./values";
import {
  type Index,
  NO_INDEX,
  UNSEARCHED,
  termsOf,
  OPPOSED_TERMS,
  wholeTerm,
  COMPARED_TERMS,
  type Signs,
  type Bounds,
  signed,
  certainly,
  bounded,
  decided,
} from "./groups";
import {
  dependsOnValues,
  placeholderIn,
  sameUnder,
  ANY_VALUES,
  boundPrint,
} from "./bindings";
import { termOf, coreOf } from "./terms";
import { placeholderOf, indexOf } from "./search";
import { twoValued, definite } from "./nulls";

/**
 * A term of a group's search that is compared in full (it has no key) at
 * each execution of a prepared write: a term no value changes, with its
 * core and sign and whether it holds a parameter, or one the values decide
 * (`live`), whose core and sign they make.
 */
type Unkeyed =
  | {
      readonly core: PredicateDescription;
      readonly sign: boolean;
      readonly valued: boolean;
    }
  | { readonly live: PredicateDescription };

/**
 * The terms of a group without a key, in order, that the values of a
 * prepared write can make a pair of: a subquery, a relation quantifier, a
 * group or a count that holds a parameter, compared with sameExpression()
 * by identity where no value is known, is the same as another one at
 * values that write them alike (`or(posts.some((post) => post.views.is(a)),
 * posts.none((post) => post.views.is(b)))` with a = b).
 */
type Replay = {
  readonly terms: readonly Unkeyed[];
  /** A parameter they hold: read wherever the search is taken from the cache (see Index.consults). */
  readonly consults: PlaceholderNode;
};

/** replayOf() of groups, found once (null for none). */
const replays = new WeakMap<GroupDescription, Replay | null>();

/** What a term the values decide can be at some values when it has no key. */
const LIVE_KINDS = new Set([
  "comparison",
  "nullCheck",
  "group",
  "membership",
  "between",
]);

/**
 * The terms of a group without a key that the values of a prepared write
 * can make a pair of, for oppositionOf() to compare again with each
 * execution's values; undefined when no values can (see sameUnder()).
 */
export const replayOf = (
  group: GroupDescription,
  index: Index,
): Replay | undefined => {
  const cached = replays.get(group);

  if (cached !== undefined) {
    return cached ?? undefined;
  }

  const collected =
    index === NO_INDEX || index === UNSEARCHED
      ? undefined
      : termsOf(group, OPPOSED_TERMS);
  const terms: Unkeyed[] = [];
  let consults: PlaceholderNode | undefined;

  for (const description of collected?.terms ?? []) {
    if (dependsOnValues(description)) {
      // Its key is its operand's (see comparisonTerm()): one without a key
      // has none at any values.
      if (termOf(description, RANGELESS).key === undefined) {
        terms.push({ live: description });
        consults ??= placeholderOf(description);
      }

      continue;
    }

    const term = collected!.wholes.has(description)
      ? wholeTerm(description)
      : termOf(description, RANGELESS);

    if (term.key === undefined) {
      const core = coreOf(term);
      const held = placeholderIn(core);

      terms.push({ core, sign: term.sign, valued: !!held });
      consults ??= held;
    }
  }

  // Whether some values make two of them, one with a parameter, a pair; a
  // search of too many is taken to.
  let paired = false;
  let compared = 0;

  for (let second = 1; second < terms.length && !paired; second += 1) {
    const later = terms[second]!;

    for (let first = 0; first < second && !paired; first += 1) {
      const earlier = terms[first]!;

      if ("live" in earlier || "live" in later) {
        const other = "live" in earlier ? later : earlier;

        paired = "live" in other || LIVE_KINDS.has(other.core.kind);
      } else if (
        (earlier.valued || later.valued) &&
        earlier.sign !== later.sign &&
        earlier.core.kind === later.core.kind
      ) {
        compared += 1;
        paired =
          compared > COMPARED_TERMS ||
          sameUnder(earlier.core, later.core, ANY_VALUES);
      }
    }
  }

  const replay = paired && consults ? { terms, consults } : undefined;

  replays.set(group, replay ?? null);

  return replay;
};

/** What a group's terms say together with the values of this analysis. */
const oppositionOf = (
  group: GroupDescription,
  analysis: Analysis,
): Opposition => {
  const index = indexOf(group);
  // Only a prepared write's values make its terms without a key a pair.
  const replay = analysis.bound ? replayOf(group, index) : undefined;

  // Without values that add to it, the search reads none.
  if (!index.changes && !replay) {
    return index.fixed;
  }

  const cached = analysis.oppositions?.get(group);

  if (cached) {
    // Found for this group elsewhere: a prepared write learns from the
    // values read which parts it checks again.
    if (index.consults) {
      analysis.bound?.(index.consults);
    }

    if (replay) {
      analysis.bound?.(replay.consults);
    }

    return cached;
  }

  const pairs = [...index.fixed.pairs];
  const ranges = [...index.fixed.ranges];
  const keyed = new Map<string, Signs>();
  const bounds = new Map<string, Bounds>();
  let certain = !!index.fixed.certain;

  if (replay) {
    // In the order of the search, as the same filter written with these
    // values compares them: with the same limit, where a term no value
    // changes is compared with another such term only there.
    const unkeyed = new Map<
      string,
      { core: PredicateDescription; valued: boolean; print?: string }[][]
    >();
    let comparisons = 0;
    const printOf = (entry: {
      core: PredicateDescription;
      print?: string;
    }): string => {
      entry.print ??= boundPrint(entry.core, analysis);

      return entry.print;
    };

    analysis.bound?.(replay.consults);

    for (const entry of replay.terms) {
      let core: PredicateDescription;
      let sign: boolean;
      let valued: boolean;

      if ("live" in entry) {
        if (analysis.inert?.has(written(entry.live))) {
          continue;
        }

        const term = termOf(entry.live, analysis);

        if (term.key !== undefined) {
          continue;
        }

        core = coreOf(term);
        sign = term.sign;
        valued = true;
      } else {
        ({ core, sign, valued } = entry);
      }

      let kinds = unkeyed.get(core.kind);

      if (!kinds) {
        kinds = [[], []];
        unkeyed.set(core.kind, kinds);
      }

      const current: {
        core: PredicateDescription;
        valued: boolean;
        print?: string;
      } = { core, valued };

      for (const other of kinds[sign ? 0 : 1]!) {
        if (comparisons >= COMPARED_TERMS) {
          break;
        }

        comparisons += 1;

        if (
          (valued || other.valued) &&
          printOf(other) === printOf(current) &&
          sameUnder(other.core, core, analysis)
        ) {
          pairs.push(core);
          break;
        }
      }

      kinds[sign ? 1 : 0]!.push(current);
    }
  }

  for (const description of index.changes ? index.live : []) {
    if (analysis.inert?.has(written(description))) {
      continue;
    }

    const term = termOf(description, analysis);

    if (term.key !== undefined) {
      const fixed = index.keyed.get(term.key);
      const partner = signed(keyed, term, term.key)
        ? keyed.get(term.key)![term.sign ? "no" : "yes"]
        : term.sign
          ? fixed?.no
          : fixed?.yes;

      if (partner) {
        pairs.push(coreOf(term));
        certain ||= certainly(group.operator, term, partner);
      }
    }

    if (term.range) {
      bounded(group.operator, bounds, term.range, index.bounds);
    }
  }

  for (const description of index.changes ? index.ranged : []) {
    const { range } = termOf(description, analysis);

    if (range) {
      bounded(group.operator, bounds, range, index.bounds);
    }
  }

  for (const entry of bounds.values()) {
    if (decided(group.operator, entry)) {
      ranges.push(entry.operand);
    }
  }

  const opposition = {
    pairs,
    ranges,
    ...(certain ? { certain: true as const } : {}),
  };

  analysis.oppositions?.set(group, opposition);

  return opposition;
};

/**
 * Whether an AND or OR holds a condition and its opposite (`x.is(null)` and
 * `x.isNot(null)`, `x.notIn([2])` and `x.is(2)`), or ranges of one operand
 * that cover every value (`or(id.atLeast(5), id.below(6))`) or, in an AND,
 * none, where the values compared are never NULL; or a pair that decides the
 * group where its values are NULL too (`or(x.isDistinctFrom(2), x.is(2))`).
 */
export const opposed = (
  group: GroupDescription,
  analysis: Analysis,
): boolean => {
  const { pairs, ranges, certain } = oppositionOf(group, analysis);

  return (
    !!certain ||
    pairs.some((core) => twoValued(core, analysis)) ||
    ranges.some((operand) => definite(operand, analysis))
  );
};

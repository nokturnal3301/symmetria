import {
  type PredicateDescription,
  type PlaceholderNode,
  type ValueNode,
} from "../../expressions";
import {
  written,
  jsonNullInner,
  type GroupDescription,
  RANGELESS,
} from "./values";
import { type Term, OPPOSITES, RANGE_TERMS, termOf, coreOf } from "./terms";
import { operandKey, boundNode, valueKey } from "./keys";
import { orderedNumber } from "./ranges";
import { jsonNullTested } from "./nulls";
import { sqlTypeOf } from "./comparison";
import {
  type Signs,
  type Bounds,
  type Index,
  indexes,
  NO_INDEX,
  termCounts,
  OPPOSED_TERMS,
  termsOf,
  termCount,
  UNSEARCHED,
  apart,
  grouped,
  UNBOUND,
  wholeTerm,
  signed,
  certainly,
  COMPARED_TERMS,
  bounded,
  decided,
  NO_OPPOSITION,
} from "./groups";
import { dependsOnValues, rangedByValues } from "./bindings";
import { sameExpression } from "../../plan/equivalence";

/**
 * An `IS [NOT] DISTINCT FROM`, below not()s or not, whose pair can decide its
 * group where its values are NULL too (see certainly()).
 */
const distinctComparison = (description: PredicateDescription): boolean => {
  const current = written(description);

  return current.kind === "not" || current.kind === "notTrue"
    ? distinctComparison(current.predicate)
    : current.kind === "comparison" &&
        (current.operator === "IS DISTINCT FROM" ||
          current.operator === "IS NOT DISTINCT FROM");
};

/** Sign bits of the terms of one family of keys. */
const POSITIVE = 1;

const NEGATIVE = 2;

/** The bits of the other sign. */
const opposite = (signs: number): number =>
  ((signs & POSITIVE) << 1) | ((signs & NEGATIVE) >> 1);

/**
 * The family of a term's key: the key without the value it compares with,
 * which a pair shares: the operator and operand of a comparison, the operand
 * of a list or a between(); a NULL test's key has no value.
 */
const termFamily = (term: Term): string | undefined => {
  const { base } = term;

  if (term.key === undefined) {
    return undefined;
  }

  switch (base.kind) {
    case "comparison": {
      // IS NOT DISTINCT FROM a value is `=` of the operand's JSON null as NULL.
      const distinct =
        term.operator === "=" &&
        (base.operator === "IS DISTINCT FROM" ||
          base.operator === "IS NOT DISTINCT FROM");

      return `${term.operator}\u0002${operandKey(distinct ? (jsonNullInner(base.left) ?? base.left) : base.left)}`;
    }
    case "membership":
      return `m\u0002${operandKey(base.value)}`;
    case "between":
      return `b\u0002${operandKey(base.value)}`;
    default:
      return term.key;
  }
};

/** A parameter a condition compares with, outside its subqueries. */
export const placeholderOf = (
  description: PredicateDescription,
): PlaceholderNode | undefined => {
  const current = written(description);
  const bound = (node: ValueNode) => {
    const found = boundNode(node);

    return found?.kind === "placeholder" ? found : undefined;
  };

  switch (current.kind) {
    case "not":
    case "notTrue":
      return placeholderOf(current.predicate);
    case "group":
      for (const child of current.predicates) {
        const found = placeholderOf(child);

        if (found) {
          return found;
        }
      }

      return undefined;
    case "comparison":
      return bound(current.right);
    case "membership":
      return Array.isArray(current.values)
        ? (current.values as readonly ValueNode[])
            .map(bound)
            .find((node) => node)
        : undefined;
    case "between":
      return bound(current.lower) ?? bound(current.upper);
    default:
      return undefined;
  }
};

/**
 * Whether a value may be `false` (anything but a parameter of a number type),
 * which makes `flag = p` the opposite of `flag = true`.
 */
const mayBindFalse = (node: ValueNode): boolean => {
  const bound = boundNode(node);

  return (
    bound?.kind !== "placeholder" ||
    !orderedNumber((bound as PlaceholderNode).sqlType)
  );
};

/**
 * The families of keys (see termFamily()) that a term the bound values
 * decide can have at some values, each with the signs it can have there.
 */
const valuedFamilies = (
  description: PredicateDescription,
  sign: boolean,
  add: (family: string, signs: number) => void,
): void => {
  const current = written(description);
  const either = POSITIVE | NEGATIVE;
  const signOf = (positive: boolean) => (positive ? POSITIVE : NEGATIVE);
  // Bound to null, a comparison tests its operand for NULL.
  const nullTests = (node: ValueNode) => {
    for (const operand of [node, jsonNullInner(node) ?? node]) {
      const key = operandKey(operand);

      if (key !== undefined) {
        add(`n${key}`, either);
        add(`j${key}`, either);
      }
    }
  };

  switch (current.kind) {
    case "not":
    case "notTrue":
      valuedFamilies(current.predicate, !sign, add);
      break;
    case "comparison": {
      const { left, right } = current;
      const opposed = OPPOSITES[current.operator];
      const operator = opposed ?? current.operator;
      const signed = opposed ? !sign : sign;
      const flips = (positive: boolean) =>
        mayBindFalse(right) ? either : signOf(positive);

      if (current.nullableParameter) {
        nullTests(left);
      }

      if (operator === "IS NOT DISTINCT FROM") {
        nullTests(left);

        const key = operandKey(left);
        const inner = operandKey(jsonNullInner(left) ?? left);

        if (key !== undefined) {
          add(`${operator}\u0002${key}`, signOf(signed));
        }

        if (inner !== undefined) {
          add(`=\u0002${inner}`, flips(signed));
        }
      } else {
        const key = operandKey(left);

        if (key !== undefined) {
          add(
            `${operator}\u0002${key}`,
            operator === "=" ? flips(signed) : signOf(signed),
          );
        }
      }
      break;
    }
    case "membership": {
      const key = operandKey(current.value);

      if (key !== undefined) {
        add(`=\u0002${key}`, either);
        add(`m\u0002${key}`, signOf(current.negated ? !sign : sign));
      }
      break;
    }
    case "between": {
      const key = operandKey(current.value);

      if (key !== undefined) {
        add(`b\u0002${key}`, signOf(sign));
      }
      break;
    }
    default:
      break;
  }
};

/**
 * Bits of where the numbers a term admits of an operand reach at any values
 * that give it a range: below every number (REACH_BELOW) or not
 * (MISS_BELOW), above every number or not.
 */
const REACH_BELOW = 1;

const MISS_BELOW = 2;

const REACH_ABOVE = 4;

const MISS_ABOVE = 8;

/** The ends a range reaches. */
type Reach = { readonly key: string; readonly bits: number };

/** reachOf() of groups by sign, found once (null for none). */
const groupReaches = new WeakMap<GroupDescription, (Reach | null)[]>();

/** The ends `x < n` (`"<"`), `x > n` (`">"`) or `x = n` (`"="`) reaches, or with `sign` false its opposite. */
const reachOfOperator = (operator: string, sign: boolean): number =>
  operator === "="
    ? sign
      ? MISS_BELOW | MISS_ABOVE
      : REACH_BELOW | REACH_ABOVE
    : (operator === "<") === sign
      ? REACH_BELOW | MISS_ABOVE
      : MISS_BELOW | REACH_ABOVE;

/**
 * Where the range of a term reaches, at any values that give it one, read
 * from its operators alone: for the terms the bound values decide (see
 * valuesDecide()) and for a first look at a group's terms (see searchable()).
 * With `top` the term is read as termOf() reads it, which also gives a range
 * to a list of one value written more than once; otherwise as rangeOf() does.
 */
const reachOf = (
  description: PredicateDescription,
  sign: boolean,
  top = false,
): Reach | undefined => {
  const current = written(description);

  switch (current.kind) {
    case "not":
    case "notTrue":
      return reachOf(current.predicate, !sign, top);
    case "group": {
      if (current.predicates.length > RANGE_TERMS || jsonNullTested(current)) {
        return undefined;
      }

      const position = sign ? 1 : 0;
      const cached = groupReaches.get(current)?.[position];

      if (cached !== undefined) {
        return cached ?? undefined;
      }

      // An intersection reaches an end that every part reaches, a union one
      // that any part does.
      const every = (current.operator === "AND") === sign;
      let key: string | undefined;
      let below = every;
      let above = every;
      let found: Reach | undefined;

      for (const child of current.predicates) {
        const part = reachOf(child, sign);

        if (!part || (key !== undefined && part.key !== key)) {
          key = undefined;
          break;
        }

        key = part.key;
        below = every
          ? below && (part.bits & REACH_BELOW) !== 0
          : below || (part.bits & REACH_BELOW) !== 0;
        above = every
          ? above && (part.bits & REACH_ABOVE) !== 0
          : above || (part.bits & REACH_ABOVE) !== 0;
      }

      if (key !== undefined) {
        found = {
          key,
          bits:
            (below ? REACH_BELOW : MISS_BELOW) |
            (above ? REACH_ABOVE : MISS_ABOVE),
        };
      }

      let entry = groupReaches.get(current);

      if (!entry) {
        entry = [];
        groupReaches.set(current, entry);
      }

      entry[position] = found ?? null;

      return found;
    }
    case "between": {
      const key = operandKey(current.value);

      return key !== undefined && orderedNumber(sqlTypeOf(current.value))
        ? {
            key,
            bits: sign ? MISS_BELOW | MISS_ABOVE : REACH_BELOW | REACH_ABOVE,
          }
        : undefined;
    }
    case "membership": {
      const values = current.values;

      // rangeOf() reads a list of one value, termOf() one of one value
      // written more than once too.
      if (
        !Array.isArray(values) ||
        !values.length ||
        (!top && values.length !== 1)
      ) {
        return undefined;
      }

      const key = operandKey(current.value);

      return key !== undefined && orderedNumber(sqlTypeOf(current.value))
        ? {
            key,
            bits: reachOfOperator("=", current.negated ? !sign : sign),
          }
        : undefined;
    }
    case "comparison": {
      const opposed = OPPOSITES[current.operator];
      const operator = opposed ?? current.operator;
      const signed = opposed ? !sign : sign;
      // IS NOT DISTINCT FROM a number is `=` of the operand's JSON null as NULL.
      const distinct = operator === "IS NOT DISTINCT FROM";

      if (
        !(
          distinct ||
          operator === "<" ||
          operator === ">" ||
          operator === "="
        ) ||
        !orderedNumber(sqlTypeOf(current.left))
      ) {
        return undefined;
      }

      const key = operandKey(
        distinct ? (jsonNullInner(current.left) ?? current.left) : current.left,
      );

      return key === undefined
        ? undefined
        : { key, bits: reachOfOperator(distinct ? "=" : operator, signed) };
    }
    default:
      return undefined;
  }
};

/** At most this many conditions without groups are searched without reading them first. */
const FEW_TERMS = 8;

/** What a group's search can find at any values (see searchable()). */
type Searchable = {
  /** A pair: false when none can be, undefined when the terms do not tell. */
  readonly pairs: boolean | undefined;
  /** A range that decides the group. */
  readonly ranges: boolean;
};

/**
 * What a group's search can find at any values, read from the operators
 * alone before any key or range is built. A pair: where every term is a
 * group or a column compared with `<`, `>`, `<=`, `>=`, `=` or `<>`, only two
 * groups of both signs, or two terms of one operator and column with both
 * signs (for `=`, of one value written out, or a parameter), can make one;
 * other terms leave it open. A range: where terms of one operand admit
 * numbers that reach both ends (an OR's) or leave out numbers at both (an
 * AND's).
 */
const searchable = (
  operator: GroupDescription["operator"],
  terms: readonly PredicateDescription[],
  wholes: ReadonlySet<PredicateDescription>,
): Searchable => {
  const both = POSITIVE | NEGATIVE;
  const signs = new Map<string, number>();
  const [below, above] =
    operator === "OR" ? [REACH_BELOW, REACH_ABOVE] : [MISS_BELOW, MISS_ABOVE];
  const ends = new Map<string, number>();
  let pairs: boolean | undefined = false;
  let ranges = false;
  // The `=` terms of each column, by the value they compare with (undefined
  // for a parameter, or for a term that may have either sign) and sign.
  const equals = new Map<string, [string | undefined, number][]>();

  for (const description of terms) {
    const whole = wholes.has(description);

    // A term kept whole has the range of the terms it spreads into.
    if (!ranges && !whole) {
      const reach = reachOf(description, true, true);

      if (reach) {
        const reached =
          (ends.get(reach.key) ?? 0) |
          (reach.bits & below ? REACH_BELOW : 0) |
          (reach.bits & above ? REACH_ABOVE : 0);

        ranges = reached === (REACH_BELOW | REACH_ABOVE);
        ends.set(reach.key, reached);
      }
    }

    if (pairs !== false) {
      if (ranges) {
        break;
      }

      continue;
    }

    let current = written(description);
    let sign = true;

    while (current.kind === "not" || current.kind === "notTrue") {
      sign = !sign;
      current = written(current.predicate);
    }

    let family: string;
    let signed: number;

    if (whole || (current.kind === "group" && !jsonNullTested(current))) {
      family = "\u0003group";
      signed = sign ? POSITIVE : NEGATIVE;
    } else if (
      current.kind === "comparison" &&
      current.left.kind === "column" &&
      !current.nullableParameter &&
      (current.operator === "<" ||
        current.operator === ">" ||
        current.operator === "<=" ||
        current.operator === ">=" ||
        current.operator === "=" ||
        current.operator === "<>")
    ) {
      const opposed = OPPOSITES[current.operator];
      const positive = opposed ? !sign : sign;
      const normal = opposed ?? current.operator;
      const { right } = current;

      family = `${normal}${operandKey(current.left)}`;
      // `flag = false` is NOT `flag = true` (see comparisonTerm()).
      signed =
        normal === "=" &&
        (right.kind === "parameter"
          ? right.value === false
          : mayBindFalse(right) && right.kind !== "column")
          ? both
          : positive
            ? POSITIVE
            : NEGATIVE;
    } else {
      pairs = undefined;
      continue;
    }

    const kept = (signs.get(family) ?? 0) | signed;

    signs.set(family, kept);

    if (current.kind === "comparison" && family.startsWith("=")) {
      // Of `=` with values written out, only one value with both signs is a
      // pair; one a parameter binds may be any value.
      const value =
        current.right.kind === "placeholder" || signed === both
          ? undefined
          : valueKey(current.right, RANGELESS);
      const entry = equals.get(family);

      if (entry) {
        entry.push([value, signed]);
      } else {
        equals.set(family, [[value, signed]]);
      }
    } else if (kept === both) {
      pairs = true;
    }
  }

  if (pairs === false) {
    for (const [family, entries] of equals) {
      if (signs.get(family) !== both) {
        continue;
      }

      // A parameter or a value without a key may meet any of them.
      if (entries.some(([value]) => value === undefined)) {
        pairs = undefined;
        break;
      }

      const paired = new Map<string, number>();

      for (const [value, signed] of entries) {
        const kept = (paired.get(value!) ?? 0) | signed;

        if (kept === both) {
          pairs = true;
          break;
        }

        paired.set(value!, kept);
      }

      if (pairs) {
        break;
      }
    }
  }

  return { pairs, ranges };
};

/**
 * Whether the terms the bound values decide can, at some values, add a pair
 * or decide a range in a group's search: a fixed term of their key's family
 * with the other sign, two of them in one family that can have both signs,
 * or terms of one operand, with the fixed ones, whose numbers reach both ends
 * (an OR's) or leave out numbers at both (an AND's).
 */
const valuesDecide = (
  operator: GroupDescription["operator"],
  keyed: ReadonlyMap<string, Signs>,
  bounds: ReadonlyMap<string, Bounds>,
  live: readonly PredicateDescription[],
  ranged: readonly PredicateDescription[],
): boolean => {
  if (live.length) {
    const fixed = new Map<string, number>();
    const valued = new Map<string, { signs: number; count: number }>();

    for (const signs of keyed.values()) {
      for (const term of [signs.yes, signs.no]) {
        const family = term && termFamily(term);

        if (family !== undefined) {
          fixed.set(
            family,
            (fixed.get(family) ?? 0) | (term!.sign ? POSITIVE : NEGATIVE),
          );
        }
      }
    }

    for (const description of live) {
      valuedFamilies(description, true, (family, signs) => {
        const entry = valued.get(family);

        if (entry) {
          entry.signs |= signs;
          entry.count += 1;
        } else {
          valued.set(family, { signs, count: 1 });
        }
      });
    }

    for (const [family, { signs, count }] of valued) {
      if (
        ((fixed.get(family) ?? 0) & opposite(signs)) !== 0 ||
        (count > 1 && signs === (POSITIVE | NEGATIVE))
      ) {
        return true;
      }
    }
  }

  // What an AND's term leaves out reaches an end its numbers miss.
  const [below, above] =
    operator === "OR" ? [REACH_BELOW, REACH_ABOVE] : [MISS_BELOW, MISS_ABOVE];
  const ends = new Map<string, number>();

  for (const description of [...live, ...ranged]) {
    const reach = reachOf(description, true, true);

    if (reach) {
      const start = bounds.get(reach.key);
      const reached =
        (ends.get(reach.key) ??
          (start?.below ? REACH_BELOW : 0) | (start?.above ? REACH_ABOVE : 0)) |
        (reach.bits & below ? REACH_BELOW : 0) |
        (reach.bits & above ? REACH_ABOVE : 0);

      if (reached === (REACH_BELOW | REACH_ABOVE)) {
        return true;
      }

      ends.set(reach.key, reached);
    }
  }

  return false;
};

/**
 * The terms of a group (see termsOf()), filed by key: each key's two signs
 * and each operand's bounds are found in one pass, and terms without a key
 * are compared in full, up to COMPARED_TERMS comparisons. Terms the bound
 * values decide are set apart, for oppositionOf() to read with each
 * execution's values.
 */
export const indexOf = (group: GroupDescription): Index => {
  const cached = indexes.get(group);

  if (cached) {
    return cached;
  }

  // is(null) of a NOT NULL jsonb column is one condition.
  if (jsonNullTested(group)) {
    indexes.set(group, NO_INDEX);

    return NO_INDEX;
  }

  // A group of too many terms is collected up to the limit and then counted
  // in full, once, with the groups it spreads into: those are often too many
  // as well (a deep chain of not()s), and their counts spare them collecting
  // up to the limit again.
  const counted = termCounts.get(group)?.[group.operator === "OR" ? 2 : 0];
  const collected =
    counted !== undefined && counted > OPPOSED_TERMS
      ? undefined
      : termsOf(group, OPPOSED_TERMS);

  if (!collected) {
    termCount(group, group.operator, false);
    indexes.set(group, UNSEARCHED);

    return UNSEARCHED;
  }

  const { terms, wholes } = collected;

  // A few conditions without groups are searched as they are: reading
  // them first saves nothing.
  const found =
    terms.length < 2 || apart(terms)
      ? undefined
      : terms.length <= FEW_TERMS && !terms.some(grouped)
        ? { pairs: undefined, ranges: true }
        : searchable(group.operator, terms, wholes);

  if (!found || (found.pairs === false && !found.ranges)) {
    indexes.set(group, NO_INDEX);

    return NO_INDEX;
  }

  const keyed = new Map<string, Signs>();
  const bounds = new Map<string, Bounds>();
  const pairs: PredicateDescription[] = [];
  const ranges: ValueNode[] = [];
  // Terms without a key by sign and kind, in order: only opposite signs of
  // one kind are compared.
  const unkeyed = new Map<string, PredicateDescription[][]>();
  const live: PredicateDescription[] = [];
  const ranged: PredicateDescription[] = [];
  let comparisons = 0;
  let certain = false;
  // Terms of one key and sign that read NULL apart (see Index.covers), and
  // the families of the terms that decide where their values are NULL.
  let mixed = false;
  const nullDeciding = new Set<string>();
  // Ranges that cannot decide anything are not built.
  const reading = found.ranges ? UNBOUND : RANGELESS;

  for (const description of terms) {
    if (dependsOnValues(description)) {
      // An IS [NOT] DISTINCT FROM reads NULL by the value it binds.
      mixed ||= distinctComparison(description);
      live.push(description);
      continue;
    }

    const whole = wholes.has(description);
    const term = whole ? wholeTerm(description) : termOf(description, reading);

    if (!whole && reading === UNBOUND && rangedByValues(description)) {
      ranged.push(description);
    }

    if (term.key !== undefined) {
      if (signed(keyed, term, term.key)) {
        pairs.push(coreOf(term));
        certain ||= certainly(
          group.operator,
          term,
          keyed.get(term.key)![term.sign ? "no" : "yes"],
        );
      }

      mixed ||=
        keyed.get(term.key)![term.sign ? "yes" : "no"]!.onNull !== term.onNull;

      if (term.onNull !== undefined) {
        nullDeciding.add(termFamily(term)!);
      }
    } else {
      const core = coreOf(term);

      let kinds = unkeyed.get(core.kind);

      if (!kinds) {
        kinds = [[], []];
        unkeyed.set(core.kind, kinds);
      }

      for (const other of kinds[term.sign ? 0 : 1]!) {
        if (comparisons >= COMPARED_TERMS) {
          break;
        }

        comparisons += 1;

        if (sameExpression([other], [core])) {
          pairs.push(core);
          break;
        }
      }

      kinds[term.sign ? 1 : 0]!.push(core);
    }

    if (term.range) {
      bounded(group.operator, bounds, term.range);
    }
  }

  for (const entry of bounds.values()) {
    if (decided(group.operator, entry)) {
      ranges.push(entry.operand);
    }
  }

  // A term the values decide may take the key of one that decides where
  // its values are NULL.
  for (const description of mixed || !nullDeciding.size ? [] : live) {
    valuedFamilies(description, true, (family) => {
      mixed ||= nullDeciding.has(family);
    });
  }

  const consults =
    live.length || ranged.length
      ? [...live, ...ranged].map(placeholderOf).find((node) => node)
      : undefined;
  const index: Index = {
    fixed:
      pairs.length || ranges.length
        ? { pairs, ranges, ...(certain ? { certain: true as const } : {}) }
        : NO_OPPOSITION,
    keyed,
    bounds,
    live,
    ranged,
    covers: !mixed && comparisons < COMPARED_TERMS,
    changes:
      (live.length > 0 || ranged.length > 0) &&
      valuesDecide(group.operator, keyed, bounds, live, ranged),
    ...(consults ? { consults } : {}),
  };

  indexes.set(group, index);

  return index;
};

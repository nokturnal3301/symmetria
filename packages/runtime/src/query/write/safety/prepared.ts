import { type PredicateDescription, type ValueNode } from "../../expressions";
import { operandKey } from "./keys";
import {
  jsonNullInner,
  written,
  type Truth,
  type GroupDescription,
  combined,
  type Known,
  sameValue,
  known,
  isJsonNullText,
  castInner,
  inside,
  collapsed,
} from "./values";
import {
  jsonNullTested,
  merged,
  emptyOperand,
  matchesEveryText,
} from "./nulls";
import {
  INERT_OPERATORS,
  ANY_SENSE,
  collectedAt,
  hostBit,
  TRUE_HELPS,
  IN_TERMS,
  FRAME_OR,
  belowNot,
  FALSE_HELPS,
  unbound,
} from "./analysis";
import { type TableBinding, type SelectPlan } from "../../plan/types";
import { nullCheckOf } from "./bindings";
import { compared, sqlTypeOf, isJson } from "./comparison";
import { indexOf } from "./search";
import { replayOf } from "./opposites";
import { orderedNumber, exactNumber } from "./ranges";

/**
 * The comparisons of a filter whose prepared values decide nothing about
 * whether it holds for every row: a column compared with a parameter that is
 * never NULL (`id = $1`, `age < $2`), whose column no other part of the
 * filter compares or tests for NULL. Such a comparison depends on the data
 * whatever it binds, and has no opposite or range to meet in the filter, so
 * a prepared write needs no check at each execution for it.
 */
export const inertLeaves = (
  filter: PredicateDescription,
): ReadonlySet<PredicateDescription> => {
  const leaves: PredicateDescription[] = [];
  const operands = new Map<string, number>();
  const mention = (node: ValueNode) => {
    // NULLIF(column, 'null'::jsonb) compares the column too.
    const key = operandKey(jsonNullInner(node) ?? node);

    if (key !== undefined) {
      operands.set(key, (operands.get(key) ?? 0) + 1);
    }
  };
  const visit = (description: PredicateDescription): void => {
    const current = written(description);

    switch (current.kind) {
      case "group": {
        const value = jsonNullTested(current);

        if (value) {
          mention(value);
        } else {
          current.predicates.forEach(visit);
        }
        break;
      }
      case "not":
      case "notTrue":
        visit(current.predicate);
        break;
      case "comparison":
        leaves.push(current);
        mention(current.left);
        break;
      case "nullCheck":
        mention(current.value);
        break;
      case "membership":
      case "between":
        mention(current.value);
        break;
      default:
        break;
    }
  };

  visit(filter);

  return new Set(
    leaves.filter(
      (leaf) =>
        leaf.kind === "comparison" &&
        INERT_OPERATORS.has(leaf.operator) &&
        !leaf.nullableParameter &&
        leaf.left.kind === "column" &&
        leaf.right.kind === "placeholder" &&
        !leaf.right.nullable &&
        operands.get(operandKey(leaf.left)!) === 1,
    ),
  );
};

/**
 * The answers a condition may give at some values of a prepared write (see
 * mayHold()), as bits: TRUE, FALSE, NULL and unknown.
 */
const MAY_TRUE = 1;

const MAY_FALSE = 2;

const MAY_NULL = 4;

const MAY_UNKNOWN = 8;

const TRUTHS: readonly Truth[] = [true, false, null, undefined];

const truthBit = (value: Truth): number =>
  value === true
    ? MAY_TRUE
    : value === false
      ? MAY_FALSE
      : value === null
        ? MAY_NULL
        : MAY_UNKNOWN;

/** combined() of the answers two sides may give, by operator, for every pair of bits. */
const combinedAnswers = new Map<GroupDescription["operator"], Uint8Array>();

const combinedMay = (
  operator: GroupDescription["operator"],
  first: number,
  second: number,
): number => {
  let table = combinedAnswers.get(operator);

  if (!table) {
    table = new Uint8Array(256);

    for (let left = 0; left < 16; left += 1) {
      for (let right = 0; right < 16; right += 1) {
        let bits = 0;

        for (const one of TRUTHS) {
          for (const other of TRUTHS) {
            if (left & truthBit(one) && right & truthBit(other)) {
              bits |= truthBit(combined(operator, one, other));
            }
          }
        }

        table[left * 16 + right] = bits;
      }
    }

    combinedAnswers.set(operator, table);
  }

  return table[first * 16 + second]!;
};

const negatedMay = (bits: number): number =>
  (bits & MAY_TRUE ? MAY_FALSE : 0) |
  (bits & MAY_FALSE ? MAY_TRUE : 0) |
  (bits & (MAY_NULL | MAY_UNKNOWN));

/** A value that is not NULL, which one not known: what a parameter binds. */
const SOME_VALUE = Symbol("some value");

/** What known() may find for a node at some values; undefined for unknown. */
type Possible = readonly (Known | undefined)[];

const EVERY_KNOWN: Possible = [
  { value: null },
  { value: SOME_VALUE },
  { present: true },
  { count: true },
  undefined,
];

/**
 * The cases analyse() tries that mayHold() reads: the condition as it is,
 * and with every value it may test for NULL taken to be present, or NULL.
 */
type Case = 0 | 1 | 2;

const AS_IT_IS = 0;

const ALL_PRESENT = 1;

const ALL_NULL = 2;

/** One analysis of mayHold(): of the filter, or of a subquery's condition. */
type Level = {
  readonly roots: readonly TableBinding[];
  readonly inert?: ReadonlySet<PredicateDescription>;
  /**
   * The values its condition may test for NULL: by operand key (see
   * operandKey(), which sameValue() values share), and those without one.
   */
  readonly keys: ReadonlySet<string>;
  readonly others: readonly ValueNode[];
  /** Answers found, by condition and place. */
  readonly answers: Map<PredicateDescription, Map<number, number>>;
  readonly empties: Map<SelectPlan, boolean>;
};

/** The values a condition may test for NULL at some values (see nullTested()). */
const levelOf = (
  roots: readonly TableBinding[],
  description: PredicateDescription,
  inert?: ReadonlySet<PredicateDescription>,
): Level => {
  const keys = new Set<string>();
  const others: ValueNode[] = [];
  const seen = new Set<PredicateDescription>();
  const add = (value: ValueNode) => {
    if (value.kind === "parameter" || value.kind === "placeholder") {
      return;
    }

    const key = operandKey(value);

    if (key === undefined) {
      others.push(value);
    } else {
      keys.add(key);
    }
  };
  const visit = (current: PredicateDescription): void => {
    if (seen.has(current)) {
      return;
    }

    seen.add(current);

    switch (current.kind) {
      case "group":
        current.predicates.forEach(visit);
        break;
      case "not":
      case "notTrue":
        visit(current.predicate);
        break;
      case "comparison": {
        const condition = written(current);

        if (condition !== current) {
          visit(condition);
          break;
        }

        if (current.nullableParameter && current.right.kind === "placeholder") {
          visit(current.nullCheck ?? nullCheckOf(current.left));
        }

        if (
          current.operator === "IS DISTINCT FROM" ||
          current.operator === "IS NOT DISTINCT FROM"
        ) {
          add(current.left);
        }
        break;
      }
      case "nullCheck":
        add(current.value);
        break;
      default:
        break;
    }
  };

  visit(description);

  return {
    roots,
    ...(inert?.size ? { inert } : {}),
    keys,
    others,
    answers: new Map(),
    empties: new Map(),
  };
};

/** known() of a node at some values, in one case of a level. */
const possibly = (node: ValueNode, level: Level, at: Case): Possible => {
  const found = possibleBase(node, level, at);
  let tested = false;

  if (at !== AS_IT_IS && (level.keys.size || level.others.length)) {
    const key = operandKey(node);

    tested =
      key === undefined
        ? level.others.some((value) => sameValue(value, node))
        : level.keys.has(key);
  }

  return tested
    ? [...found, at === ALL_PRESENT ? { present: true } : { value: null }]
    : found;
};

/** possibly() of a node that is not taken to be present or NULL. */
const possibleBase = (node: ValueNode, level: Level, at: Case): Possible => {
  switch (node.kind) {
    case "parameter":
      return [{ value: node.value }];
    case "placeholder":
      // Bound to null, a JSON parameter that may not be null binds JSON null.
      return node.nullable ||
        node.sqlType === "jsonb" ||
        node.sqlType === "json"
        ? [{ value: SOME_VALUE }, { value: null }, undefined]
        : [{ value: SOME_VALUE }, undefined];
    case "column":
      return [known(node, { roots: level.roots })];
    case "arrayLength":
      return node.json
        ? [undefined]
        : possibly(node.value, level, at).map((value) =>
            !value
              ? undefined
              : "value" in value && value.value === null
                ? { value: null }
                : { count: true },
          );
    case "rowCount":
      return mayBeEmpty(node.query, level)
        ? [{ value: 0 }, { count: true }]
        : [{ count: true }];
    case "raw": {
      const json = jsonNullInner(node);

      if (json) {
        return possibly(json, level, at).flatMap((value) =>
          !value || !("value" in value)
            ? [undefined]
            : value.value === SOME_VALUE
              ? [value, { value: null }]
              : isJsonNullText(value.value)
                ? [{ value: null }]
                : [value],
        );
      }

      const cast = castInner(node, "text");

      if (cast) {
        return possibly(cast, level, at).map((value) =>
          !value
            ? undefined
            : "value" in value && value.value === null
              ? { value: null }
              : { present: true },
        );
      }

      const [text, subquery] = node.parts;

      if (
        !node.composed ||
        node.parts.length !== 2 ||
        text !== "EXISTS " ||
        typeof subquery !== "object" ||
        subquery.kind !== "subquery"
      ) {
        return [undefined];
      }

      return [
        ...(mayBeEmpty(subquery.query, level) ? [{ value: false }] : []),
        ...(maySingle(subquery.query) ? [{ value: true }] : []),
        undefined,
      ];
    }
    case "subquery":
    case "coalesce":
      return EVERY_KNOWN;
    default:
      return [undefined];
  }
};

/** compared() of every pair of what two sides may be. */
const comparedMay = (
  left: Possible,
  operator: string,
  right: Possible,
): number => {
  let bits = 0;

  for (const first of left) {
    for (const second of right) {
      if (!first || !second) {
        bits |= MAY_UNKNOWN;
        continue;
      }

      const some =
        "value" in first && first.value === SOME_VALUE
          ? second
          : "value" in second && second.value === SOME_VALUE
            ? first
            : undefined;

      // A value that is not NULL against NULL is as any such value is;
      // against a present value of no count it is unknown; else any.
      bits |= !some
        ? truthBit(compared(first, operator, second))
        : "value" in some && some.value === null
          ? truthBit(compared({ value: 0 }, operator, some))
          : "present" in some
            ? MAY_UNKNOWN
            : MAY_TRUE | MAY_FALSE | MAY_UNKNOWN;
    }
  }

  return bits;
};

/** A subquery that may return no row at some values (see empty()). */
const mayBeEmpty = (query: SelectPlan, level: Level): boolean => {
  let found = level.empties.get(query);

  if (found === undefined) {
    const { roots } = inside(query, { roots: level.roots });

    found =
      (query.limit !== undefined &&
        (typeof query.limit !== "number" || query.limit === 0)) ||
      query.having.some((description) => mayBeNever(description, roots)) ||
      (!collapsed(query) &&
        query.predicates.some((description) => mayBeNever(description, roots)));
    level.empties.set(query, found);
  }

  return found;
};

/** A subquery that may return exactly one row at some values (see single()). */
const maySingle = (query: SelectPlan): boolean =>
  collapsed(query) &&
  !query.having.length &&
  (typeof query.limit !== "number" || query.limit > 0) &&
  (typeof query.offset !== "number" || query.offset === 0);

/** A condition of a subquery that may pass no row at some values (see never()). */
const mayBeNever = (
  description: PredicateDescription,
  roots: readonly TableBinding[],
): boolean => {
  const level = levelOf(roots, description);
  const none = MAY_FALSE | MAY_NULL;

  return (
    (mayAnswer(description, level, AS_IT_IS) & none) !== 0 ||
    ((level.keys.size > 0 || level.others.length > 0) &&
      (mayAnswer(description, level, ALL_PRESENT) & none) !== 0 &&
      (mayAnswer(description, level, ALL_NULL) & none) !== 0)
  );
};

/** A group whose search may find a pair or a range at some values (see oppositionOf()). */
const mayOppose = (group: GroupDescription): boolean => {
  const index = indexOf(group);

  return (
    index.changes ||
    index.fixed.pairs.length > 0 ||
    index.fixed.ranges.length > 0 ||
    !!index.fixed.certain ||
    !!replayOf(group, index)
  );
};

/**
 * The answers evaluate() may give for a condition at some values of a
 * prepared write, in one case of a level: each value as it may be (a
 * parameter any value, NULL too where it may be NULL), and each group
 * searched where evaluate() searches it, finding a pair or a range wherever
 * mayOppose() says it may.
 */
const mayAnswer = (
  description: PredicateDescription,
  level: Level,
  at: Case,
  nested = false,
  cover = 0,
  sense = ANY_SENSE,
): number => {
  const place = (((at * 3 + sense) * 32 + cover) << 1) | (nested ? 1 : 0);
  let entry = level.answers.get(description);
  let bits = entry?.get(place);

  if (bits === undefined) {
    bits = newAnswer(description, level, at, nested, cover, sense);

    if (!entry) {
      entry = new Map();
      level.answers.set(description, entry);
    }

    entry.set(place, bits);
  }

  return bits;
};

/** mayAnswer() not found before. */
const newAnswer = (
  description: PredicateDescription,
  level: Level,
  at: Case,
  nested: boolean,
  cover: number,
  sense: number,
): number => {
  switch (description.kind) {
    case "group": {
      const { operator } = description;
      const jsonNull = !!jsonNullTested(description);
      const collected = collectedAt(description, cover, jsonNull);
      const searched =
        !nested &&
        !(collected && cover & hostBit(cover)) &&
        (sense === ANY_SENSE ||
          (operator === "OR") === (sense === TRUE_HELPS)) &&
        !jsonNull;
      const frame = collected
        ? cover
        : IN_TERMS | (operator === "OR" ? FRAME_OR : 0);
      const inner =
        searched && indexOf(description).covers
          ? frame | hostBit(frame)
          : frame;
      let bits = truthBit(operator === "AND");

      for (const child of description.predicates) {
        bits = combinedMay(
          operator,
          bits,
          mayAnswer(child, level, at, !!merged(child, operator), inner, sense),
        );
      }

      return bits & MAY_UNKNOWN && searched && mayOppose(description)
        ? bits | (operator === "OR" ? MAY_TRUE : MAY_FALSE)
        : bits;
    }
    case "not":
      return negatedMay(
        mayAnswer(
          description.predicate,
          level,
          at,
          false,
          belowNot(cover, description.predicate),
          sense === ANY_SENSE
            ? ANY_SENSE
            : sense === TRUE_HELPS
              ? FALSE_HELPS
              : TRUE_HELPS,
        ),
      );
    case "notTrue": {
      const inner = mayAnswer(description.predicate, level, at);

      return (
        (inner & MAY_UNKNOWN) |
        (inner & MAY_TRUE ? MAY_FALSE : 0) |
        (inner & (MAY_FALSE | MAY_NULL) ? MAY_TRUE : 0)
      );
    }
    case "membership": {
      if (!Array.isArray(description.values)) {
        return (
          (mayBeEmpty(description.values as SelectPlan, level)
            ? truthBit(description.negated)
            : 0) | MAY_UNKNOWN
        );
      }

      if (!description.values.length) {
        return truthBit(description.negated);
      }

      const value = possibly(description.value, level, at);
      let found = MAY_FALSE;

      for (const node of description.values as readonly ValueNode[]) {
        found = combinedMay(
          "OR",
          found,
          comparedMay(value, "=", possibly(node, level, at)),
        );
      }

      return description.negated ? negatedMay(found) : found;
    }
    case "exists":
      return (
        (mayBeEmpty(description.query, level)
          ? truthBit(description.negated)
          : 0) |
        (maySingle(description.query) ? truthBit(!description.negated) : 0) |
        MAY_UNKNOWN
      );
    case "comparison": {
      const condition = written(description);

      if (condition !== description) {
        return mayAnswer(condition, level, at, nested, cover, sense);
      }

      if (
        level.inert?.has(description) ||
        (at === AS_IT_IS && unbound(description))
      ) {
        return MAY_UNKNOWN;
      }

      let bits = 0;
      let right = possibly(description.right, level, at);

      // Bound to null, it is the null check (see boundToNull()).
      if (
        description.nullableParameter &&
        description.right.kind === "placeholder"
      ) {
        const check = description.nullCheck ?? nullCheckOf(description.left);

        bits |= mayAnswer(
          description.operator === "<>"
            ? { kind: "not", predicate: check }
            : check,
          level,
          at,
        );
        right = right.filter(
          (value) => !value || !("value" in value) || value.value !== null,
        );
      }

      const { operator } = description;
      const values = right.filter((value): value is Known => !!value);

      if (values.length < right.length) {
        bits |= MAY_UNKNOWN;
      }

      if (
        (operator === "@>" || operator === "&&") &&
        values.some((value) =>
          "value" in value && value.value === SOME_VALUE
            ? sqlTypeOf(description.left).endsWith("[]") ||
              isJson(description.left)
            : emptyOperand(description.left, value),
        )
      ) {
        bits |= truthBit(operator === "@>");
      }

      if (
        (operator === "LIKE" || operator === "ILIKE") &&
        values.some(
          (value) =>
            ("value" in value && value.value === SOME_VALUE) ||
            matchesEveryText(value),
        )
      ) {
        bits |= MAY_TRUE;
      }

      return (
        bits |
        comparedMay(possibly(description.left, level, at), operator, values)
      );
    }
    case "nullCheck": {
      let bits = 0;

      for (const value of possibly(description.value, level, at)) {
        bits |= !value
          ? MAY_UNKNOWN
          : "value" in value && value.value !== SOME_VALUE
            ? truthBit((value.value === null) !== description.negated)
            : truthBit(description.negated);
      }

      return bits;
    }
    case "between": {
      const value = possibly(description.value, level, at);
      const lower = possibly(description.lower, level, at);
      const upper = possibly(description.upper, level, at);
      let bits = combinedMay(
        "AND",
        comparedMay(value, ">=", lower),
        comparedMay(value, "<=", upper),
      );

      // From a bound above the other, NULL, FALSE or unknown.
      if (orderedNumber(sqlTypeOf(description.value))) {
        for (const from of lower) {
          for (const to of upper) {
            if (from && to && "value" in from && "value" in to) {
              const low =
                from.value === SOME_VALUE ? undefined : exactNumber(from.value);
              const high =
                to.value === SOME_VALUE ? undefined : exactNumber(to.value);

              if (
                from.value === SOME_VALUE ||
                to.value === SOME_VALUE ||
                (low !== undefined && high !== undefined && low > high)
              ) {
                bits |= MAY_NULL | MAY_FALSE | MAY_UNKNOWN;
              }
            }
          }
        }
      }

      return bits;
    }
    default:
      return MAY_UNKNOWN;
  }
};

/**
 * Whether some values of a prepared write may make its filter hold for
 * every row: truth() with those values answers TRUE only where evaluate()
 * does as the filter is, or in every case analyse() tries, among them the
 * one where the values it tests for NULL are present and the one where they
 * are NULL. A filter where none of these can be TRUE at any values
 * (`or(id.is(a), age.is(b))`, `posts.some((post) => post.views.isNot(b))`
 * with `b` nullable) needs no check at its executions.
 */
export const mayHold = (
  filter: PredicateDescription,
  root: TableBinding,
  inert: ReadonlySet<PredicateDescription>,
): boolean => {
  const current = written(filter);
  const whole = current.kind === "group" && current.operator === "AND";
  const level = levelOf([root], current, inert);
  const holds = (at: Case) =>
    (mayAnswer(current, level, at, whole, 0, TRUE_HELPS) & MAY_TRUE) !== 0;

  return (
    holds(AS_IT_IS) ||
    ((level.keys.size > 0 || level.others.length > 0) &&
      holds(ALL_PRESENT) &&
      holds(ALL_NULL))
  );
};

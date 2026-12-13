import { type ValueNode, type PredicateDescription } from "../../expressions";
import {
  type Known,
  type Analysis,
  type GroupDescription,
  sameValue,
  written,
  known,
} from "./values";
import { sqlTypeOf, isJson } from "./comparison";

/**
 * An empty array, or an empty JSON object or array: what `contains()` and
 * `overlaps()` compare with once request values emptied the list.
 */
export const emptyOperand = (
  left: ValueNode,
  right: Known | undefined,
): boolean => {
  if (!right || !("value" in right)) {
    return false;
  }

  const { value } = right;

  if (sqlTypeOf(left).endsWith("[]")) {
    return Array.isArray(value) && !value.length;
  }

  return (
    isJson(left) &&
    (value === "{}" ||
      value === "[]" ||
      (Array.isArray(value) && !value.length) ||
      (!!value &&
        typeof value === "object" &&
        Object.getPrototypeOf(value) === Object.prototype &&
        !Object.keys(value).length))
  );
};

/** A LIKE pattern of only `%`, which every text matches: an emptied `like(prefix + "%")`. */
export const matchesEveryText = (right: Known | undefined): boolean =>
  !!right &&
  "value" in right &&
  typeof right.value === "string" &&
  /^%+$/.test(right.value);

/**
 * A comparison with a nullable parameter bound to null, as the statement
 * runs it: `is(p)` is the null check and `isNot(p)` its negation.
 */
export const boundToNull = (
  description: PredicateDescription,
  analysis: Analysis,
): PredicateDescription | undefined => {
  if (
    description.kind !== "comparison" ||
    !description.nullableParameter ||
    description.right.kind !== "placeholder" ||
    analysis.bound?.(description.right)?.value !== null
  ) {
    return undefined;
  }

  const check: PredicateDescription = description.nullCheck ?? {
    kind: "nullCheck",
    value: description.left,
    negated: false,
  };

  return description.operator === "<>"
    ? { kind: "not", predicate: check }
    : check;
};

/** `'null'::jsonb`, which is(null) of a NOT NULL jsonb column compares with. */
const isJsonNullLiteral = (node: ValueNode): boolean =>
  node.kind === "raw" &&
  node.parts.length === 1 &&
  node.parts[0] === "'null'::jsonb";

/**
 * The value that is(null) (`x IS NULL OR x = 'null'::jsonb`) or isNot(null)
 * (`x IS NOT NULL AND x <> 'null'::jsonb`) of a NOT NULL jsonb column tests:
 * one condition, never NULL, that counts JSON null as null.
 */
export const jsonNullTested = (
  group: GroupDescription,
): ValueNode | undefined => {
  const [check, comparison] = group.predicates;
  const negative = group.operator === "AND";

  return group.predicates.length === 2 &&
    check?.kind === "nullCheck" &&
    check.negated === negative &&
    comparison?.kind === "comparison" &&
    comparison.operator === (negative ? "<>" : "=") &&
    isJsonNullLiteral(comparison.right) &&
    sameValue(check.value, comparison.left)
    ? check.value
    : undefined;
};

/**
 * The group of `operator` a term is (not is(null) of a NOT NULL jsonb
 * column), whose terms a group of that operator searches as its own;
 * undefined otherwise.
 */
export const merged = (
  description: PredicateDescription,
  operator: GroupDescription["operator"],
): GroupDescription | undefined => {
  const current = written(description);

  return current.kind === "group" &&
    current.operator === operator &&
    !jsonNullTested(current)
    ? current
    : undefined;
};

/** Never NULL and not JSON, whose null reads as SQL NULL below a not(). */
export const definite = (node: ValueNode, analysis: Analysis): boolean => {
  const entry = known(node, analysis);

  return (
    !!entry && !("value" in entry && entry.value === null) && !isJson(node)
  );
};

/** A condition that is TRUE or FALSE for every row, never NULL. */
export const twoValued = (
  description: PredicateDescription,
  analysis: Analysis,
): boolean => {
  switch (description.kind) {
    case "nullCheck":
    case "exists":
    case "notTrue":
      return true;
    case "not":
      return twoValued(description.predicate, analysis);
    case "group":
      return (
        !!jsonNullTested(description) ||
        description.predicates.every((child) => twoValued(child, analysis))
      );
    case "comparison": {
      const condition = written(description);

      if (condition !== description) {
        return twoValued(condition, analysis);
      }

      // Bound to null, a nullable parameter's comparison is a null check.
      const nulled = boundToNull(description, analysis);

      if (nulled) {
        return twoValued(nulled, analysis);
      }

      return (
        description.operator === "IS NOT DISTINCT FROM" ||
        description.operator === "IS DISTINCT FROM" ||
        (definite(description.left, analysis) &&
          definite(description.right, analysis))
      );
    }
    case "membership":
      return (
        Array.isArray(description.values) &&
        definite(description.value, analysis) &&
        description.values.every((node: ValueNode) => definite(node, analysis))
      );
    case "between":
      return (
        definite(description.value, analysis) &&
        definite(description.lower, analysis) &&
        definite(description.upper, analysis)
      );
    default:
      return false;
  }
};

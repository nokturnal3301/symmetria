import { type GroupDescription, written, type Analysis } from "./values";
import {
  type PredicateDescription,
  type ValueNode,
  type PlaceholderNode,
} from "../../expressions";
import { RANGE_TERMS, dual, type Comparison } from "./terms";
import { jsonNullTested } from "./nulls";
import { boundNode, literalKey, identity } from "./keys";
import { isDeepStrictEqual } from "node:util";
import { type TableBinding, type SelectPlan } from "../../plan/types";

/** rangedByValues() of groups, found once. */
const rangedGroups = new WeakMap<GroupDescription, boolean>();

/**
 * A group of conditions of one operand read as one range (see groupRange())
 * whose numbers the values a prepared write binds decide.
 */
export const rangedByValues = (description: PredicateDescription): boolean => {
  const current = written(description);

  if (current.kind === "not" || current.kind === "notTrue") {
    return rangedByValues(current.predicate);
  }

  if (current.kind !== "group") {
    return false;
  }

  let ranged = rangedGroups.get(current);

  if (ranged === undefined) {
    ranged =
      current.predicates.length <= RANGE_TERMS &&
      !jsonNullTested(current) &&
      current.predicates.some(
        (child) => dependsOnValues(child) || rangedByValues(child),
      );
    rangedGroups.set(current, ranged);
  }

  return ranged;
};

/** A term whose form depends on the values a prepared write binds. */
export const dependsOnValues = (description: PredicateDescription): boolean => {
  const current = written(description);

  switch (current.kind) {
    case "not":
    case "notTrue":
      return dependsOnValues(current.predicate);
    case "comparison":
      return boundNode(current.right)?.kind === "placeholder";
    case "membership":
      return (
        Array.isArray(current.values) &&
        (current.values as readonly ValueNode[]).some(
          (node) => node.kind === "placeholder",
        )
      );
    case "between":
      return (
        current.lower.kind === "placeholder" ||
        current.upper.kind === "placeholder"
      );
    default:
      return false;
  }
};

/**
 * Fields that sameExpression() compares by identity, or that hold no
 * parameter it compares: a parameter inside them changes no comparison.
 */
const OPAQUE_FIELDS = new Set([
  "binding",
  "bindings",
  "root",
  "from",
  "scope",
  "codec",
  "column",
  "failure",
  "locking",
]);

/** placeholderIn() of conditions, nodes and subqueries, found once (null for none). */
const placeholdersIn = new WeakMap<object, PlaceholderNode | null>();

/**
 * A prepared parameter that a condition, value or subquery holds where
 * sameExpression() compares it: in its subqueries too, not in their tables.
 */
export const placeholderIn = (value: unknown): PlaceholderNode | undefined => {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  let found = placeholdersIn.get(value);

  if (found === undefined) {
    found = null;

    if ((value as { kind?: unknown }).kind === "placeholder") {
      found = value as PlaceholderNode;
    } else if (Array.isArray(value)) {
      for (const item of value) {
        found = placeholderIn(item) ?? null;

        if (found) {
          break;
        }
      }
    } else {
      for (const field in value) {
        found = OPAQUE_FIELDS.has(field)
          ? null
          : (placeholderIn((value as Record<string, unknown>)[field]) ?? null);

        if (found) {
          break;
        }
      }
    }

    placeholdersIn.set(value, found);
  }

  return found ?? undefined;
};

/**
 * `isNot(null)` as written (see nullPredicate()), from the is(null) that a
 * comparison with a nullable parameter keeps: a negated null check, and
 * for a NOT NULL jsonb column `x IS NOT NULL AND x <> 'null'::jsonb`.
 */
const negatedCheck = (check: PredicateDescription): PredicateDescription => {
  if (check.kind === "nullCheck") {
    return { ...check, negated: !check.negated };
  }

  const [test, comparison] =
    check.kind === "group" ? check.predicates : ([] as const);

  return check.kind === "group" &&
    check.predicates.length === 2 &&
    test?.kind === "nullCheck" &&
    comparison?.kind === "comparison"
    ? {
        kind: "group",
        operator: dual(check.operator),
        predicates: [
          { ...test, negated: !test.negated },
          {
            ...comparison,
            operator: comparison.operator === "=" ? "<>" : "=",
          },
        ],
      }
    : { kind: "not", predicate: check };
};

/** Compares as two parameters compare in sameExpression(). */
const sameParameter = (first: unknown, second: unknown): boolean => {
  if (!isDeepStrictEqual(first, second)) {
    return false;
  }

  if (first === null || typeof first !== "object") {
    return true;
  }

  const representation = (_key: string, value: unknown): unknown =>
    typeof value === "bigint" ? String(value) : value;

  try {
    return (
      JSON.stringify(first, representation) ===
      JSON.stringify(second, representation)
    );
  } catch {
    return false;
  }
};

/** sameUnder() at any values: whether some values can make two conditions the same. */
export const ANY_VALUES: Analysis = Object.freeze({ roots: [] });

/** A comparison with a parameter that may be null, which binds as is(null) or isNot(null) there. */
const nullableComparison = (value: object): value is Comparison =>
  (value as { kind?: unknown }).kind === "comparison" &&
  !!(value as Comparison).nullableParameter &&
  (value as Comparison).right.kind === "placeholder";

/** Conditions a comparison bound to null can be the same as. */
const NULL_FORMS = new Set(["comparison", "nullCheck", "group", "not"]);

/**
 * sameExpression() of two conditions or values as the same filter written
 * with this analysis's values compares them: a parameter as the literal its
 * value writes (valueNode()), or as itself where it is not known; a
 * comparison with a nullable parameter bound to null as is(null) or
 * isNot(null); a LIMIT or OFFSET as its number. With ANY_VALUES, whether
 * some values make them the same: a parameter matches any literal or
 * parameter, and a comparison with a nullable one any comparison, null
 * check, group or not().
 */
export const sameUnder = (
  left: unknown,
  right: unknown,
  analysis: Analysis,
): boolean => {
  const wild = analysis === ANY_VALUES;
  const literal = (node: PlaceholderNode): ValueNode => {
    const bound = analysis.bound?.(node);

    if (!bound) {
      return node;
    }

    const cast = node.codec?.parameterCast;
    const sqlType = node.codec?.sqlType;

    return cast
      ? sqlType
        ? { kind: "parameter", value: bound.value, cast, sqlType }
        : { kind: "parameter", value: bound.value, cast }
      : sqlType
        ? { kind: "parameter", value: bound.value, sqlType }
        : { kind: "parameter", value: bound.value };
  };
  const placeholder = (value: unknown): value is PlaceholderNode =>
    !!value &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === "placeholder";
  const amount = (value: unknown): unknown => {
    if (!placeholder(value)) {
      return value;
    }

    const bound = analysis.bound?.(value)?.value;

    return typeof bound === "number" ? bound : value;
  };
  const equivalent = (
    first: unknown,
    second: unknown,
    field?: string,
    correspondence?: ReadonlyMap<TableBinding, TableBinding>,
  ): boolean => {
    if (first === second) {
      return true;
    }

    if (field === "binding" || field === "root" || field === "from") {
      return correspondence?.get(first as TableBinding) === second;
    }

    if (field === "limit" || field === "offset") {
      if (wild && (placeholder(first) || placeholder(second))) {
        return (
          (placeholder(first) || typeof first === "number") &&
          (placeholder(second) || typeof second === "number")
        );
      }

      const from = amount(first);
      const to = amount(second);

      if (from !== first || to !== second) {
        return from === to || equivalent(from, to, undefined, correspondence);
      }
    }

    if (field === "scope" || field === "codec") {
      return false;
    }

    if (
      !first ||
      !second ||
      typeof first !== "object" ||
      typeof second !== "object"
    ) {
      return false;
    }

    if (wild) {
      const bound = (value: object) =>
        placeholder(value) ||
        (value as { kind?: unknown }).kind === "parameter";

      if (
        (placeholder(first) || placeholder(second)) &&
        bound(first) &&
        bound(second)
      ) {
        return true;
      }

      if (nullableComparison(first) || nullableComparison(second)) {
        return (
          NULL_FORMS.has((first as { kind?: string }).kind ?? "") &&
          NULL_FORMS.has((second as { kind?: string }).kind ?? "")
        );
      }
    } else {
      const resolve = (value: object): unknown =>
        placeholder(value)
          ? literal(value)
          : nullableComparison(value) &&
              analysis.bound?.(value.right as PlaceholderNode)?.value === null
            ? value.operator === "<>"
              ? negatedCheck(value.nullCheck ?? nullCheckOf(value.left))
              : (value.nullCheck ?? nullCheckOf(value.left))
            : value;
      const from = resolve(first);
      const to = resolve(second);

      if (from !== first || to !== second) {
        return equivalent(from, to, field, correspondence);
      }
    }

    // As sameExpression() compares the rest.
    if ("kind" in first && first.kind === "parameter") {
      const parameter = first as Extract<ValueNode, { kind: "parameter" }>;
      const other = second as Partial<typeof parameter>;

      return (
        other.kind === "parameter" &&
        parameter.cast === other.cast &&
        parameter.sqlType === other.sqlType &&
        sameParameter(parameter.value, other.value)
      );
    }

    if (
      "kind" in first &&
      first.kind === "select" &&
      "kind" in second &&
      second.kind === "select"
    ) {
      const firstQuery = first as SelectPlan;
      const secondQuery = second as SelectPlan;
      const aliases = Object.keys(firstQuery.bindings);
      const localBindings = new Map(correspondence);

      if (aliases.length !== Object.keys(secondQuery.bindings).length) {
        return false;
      }

      for (const alias of aliases) {
        const firstBinding = firstQuery.bindings[alias]!;
        const secondBinding = secondQuery.bindings[alias];

        if (
          !secondBinding ||
          firstBinding.table !== secondBinding.table ||
          firstBinding.alias !== secondBinding.alias ||
          firstBinding.derived !== secondBinding.derived ||
          firstBinding.cte !== secondBinding.cte ||
          firstBinding.cteReference !== secondBinding.cteReference
        ) {
          return false;
        }

        localBindings.set(firstBinding, secondBinding);
      }

      return (
        Object.keys(firstQuery).length === Object.keys(secondQuery).length &&
        Object.keys(firstQuery).every(
          (name) =>
            Object.hasOwn(secondQuery, name) &&
            (name === "bindings" ||
              equivalent(
                firstQuery[name as keyof SelectPlan],
                secondQuery[name as keyof SelectPlan],
                name,
                localBindings,
              )),
        )
      );
    }

    const fields = Object.keys(first);

    return (
      fields.length === Object.keys(second).length &&
      fields.every(
        (name) =>
          Object.hasOwn(second, name) &&
          equivalent(
            (first as Record<string, unknown>)[name],
            (second as Record<string, unknown>)[name],
            name,
            correspondence,
          ),
      )
    );
  };

  return equivalent(left, right);
};

/** The null check boundToNull() reads a comparison without one as. */
export const nullCheckOf = (value: ValueNode): PredicateDescription => ({
  kind: "nullCheck",
  value,
  negated: false,
});

/**
 * The literals and parameters a condition holds, as sameUnder() reads them
 * with this analysis's values, sorted: two conditions that it finds the
 * same hold the same ones, so two that differ here need no comparison.
 */
export const boundPrint = (
  description: PredicateDescription,
  analysis: Analysis,
): string => {
  const keys: string[] = [];
  const key = (value: unknown, cast?: string, sqlType?: string) =>
    `${cast ?? ""}\u0001${sqlType ?? ""}\u0001${literalKey(value, undefined) ?? "?"}`;
  const visit = (value: unknown, field?: string): void => {
    if (
      !value ||
      typeof value !== "object" ||
      (field !== undefined &&
        (OPAQUE_FIELDS.has(field) || field === "limit" || field === "offset"))
    ) {
      return;
    }

    const node = value as { kind?: unknown };

    if (node.kind === "placeholder") {
      const placeholder = value as PlaceholderNode;
      const bound = analysis.bound?.(placeholder);

      keys.push(
        bound
          ? key(
              bound.value,
              placeholder.codec?.parameterCast,
              placeholder.codec?.sqlType,
            )
          : `$${identity(placeholder.scope)}\u0001${placeholder.name}`,
      );
    } else if (node.kind === "parameter") {
      const parameter = value as Extract<ValueNode, { kind: "parameter" }>;

      keys.push(key(parameter.value, parameter.cast, parameter.sqlType));
    } else if (
      nullableComparison(value) &&
      analysis.bound?.(value.right as PlaceholderNode)?.value === null
    ) {
      visit(value.nullCheck ?? nullCheckOf(value.left));
    } else if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
    } else {
      for (const name in value) {
        visit((value as Record<string, unknown>)[name], name);
      }
    }
  };

  visit(description);

  return keys.sort().join("\u0002");
};

import {
  type MutationPlan,
  type TableBinding,
  type SelectPlan,
  type CompiledQuery,
} from "../../plan/types";
import {
  type PredicateDescription,
  type PlaceholderNode,
} from "../../expressions";
import {
  type BoundValue,
  type Analysis,
  written,
  known,
  type Residuals,
} from "./values";
import { emptyOperand, matchesEveryText } from "./nulls";
import { throwDataErrors } from "../../codecs/deferred";
import { encodeValue } from "../../codecs";
import { inertLeaves, mayHold } from "./prepared";
import { truth } from "./analysis";
import { type PreparedQuery, type PreparedKind } from "../../select/prepared";

/** Refusals of a filter that holds for every row; a later where() that adds a condition lifts them. */
export const everyRowErrors = new WeakSet<object>();

/**
 * What made a filter hold for every row that holds a value: contains() of an
 * empty list or object, or like() of a pattern of only `%`.
 */
type Emptied = "contains" | "like";

/**
 * The refusal of a filter that holds for every row. One that holds because
 * contains() was given an empty list or object, or like() a pattern of only
 * `%`, says so: it is not every row of the table, but every row that holds a
 * value.
 */
export const everyRowRefusal = (
  kind: MutationPlan["kind"],
  emptied?: Emptied,
): Error =>
  new Error(
    emptied === "contains"
      ? `symmetria: ${kind}() where() leaves no condition: contains() of an empty list or object matches every row that holds a value, as notIn([]) matches every row; use isNot(null) for the rows that hold one, or call .all() to ${kind} every row`
      : emptied === "like"
        ? `symmetria: ${kind}() where() leaves no condition: like() or ilike() of a pattern of only % (an empty prefix) matches every row that holds a text, as notIn([]) matches every row; use isNot(null) for the rows that hold one, or call .all() to ${kind} every row`
        : `symmetria: ${kind}() where() leaves no condition (an empty list, and() or notIn([]) holds for every row); call .all() to ${kind} every row`,
  );

/**
 * Whether a condition has a contains() of an empty list or object, or a
 * like() of only `%`, in its subqueries too.
 */
export const emptiedBy = (
  description: PredicateDescription,
  root: TableBinding,
  bound?: BoundValue,
): Emptied | undefined => {
  const analysis: Analysis = { roots: [root], ...(bound ? { bound } : {}) };
  const first = (
    descriptions: readonly PredicateDescription[],
  ): Emptied | undefined => {
    for (const current of descriptions) {
      const found = visit(current);

      if (found) {
        return found;
      }
    }

    return undefined;
  };
  const visit = (current: PredicateDescription): Emptied | undefined => {
    switch (current.kind) {
      case "group":
        return first(current.predicates);
      case "not":
      case "notTrue":
        return visit(current.predicate);
      case "comparison": {
        const condition = written(current);

        if (condition !== current) {
          return visit(condition);
        }

        const right = known(current.right, analysis);

        return current.operator === "@>" && emptyOperand(current.left, right)
          ? "contains"
          : (current.operator === "LIKE" || current.operator === "ILIKE") &&
              matchesEveryText(right)
            ? "like"
            : undefined;
      }
      case "exists":
        return first([...current.query.predicates, ...current.query.having]);
      case "membership":
        return Array.isArray(current.values)
          ? undefined
          : first((current.values as SelectPlan).predicates);
      default:
        return undefined;
    }
  };

  return visit(description);
};

/**
 * The values of one execution of a prepared query, as it binds them: null
 * binds SQL null to a parameter that may be null and JSON null to a JSON one
 * that may not; other values are encoded as a literal of the same value
 * would be. A missing value, or one it refuses to bind, is unknown here;
 * binding fails the execution.
 */
const boundValues = (values: unknown): BoundValue | undefined => {
  if (!values || typeof values !== "object") {
    return undefined;
  }

  // The checks ask for one parameter several times: each is encoded once.
  const encoded = new Map<
    PlaceholderNode,
    { readonly value: unknown } | undefined
  >();
  const encode = (node: PlaceholderNode) => {
    const value = Object.hasOwn(values, node.name)
      ? (values as Record<string, unknown>)[node.name]
      : undefined;

    if (value === undefined) {
      return undefined;
    }

    try {
      return throwDataErrors(() =>
        value !== null
          ? { value: encodeValue(value, node.codec) }
          : node.nullable
            ? { value: null }
            : node.sqlType === "jsonb" || node.sqlType === "json"
              ? {
                  value: node.codec ? node.codec.encode(null as never) : "null",
                }
              : undefined,
      );
    } catch {
      return undefined;
    }
  };

  return (node) => {
    let found = encoded.get(node);

    if (found === undefined && !encoded.has(node)) {
      found = encode(node);
      encoded.set(node, found);
    }

    return found;
  };
};

/** A where() filter of a prepared write, checked again at each execution. */
type PreparedFilter = {
  readonly filter: PredicateDescription;
  readonly inert: ReadonlySet<PredicateDescription>;
  readonly residuals: Residuals;
};

/**
 * Comparisons of a column with a parameter that no value makes hold for
 * every row. A LIKE pattern can be `%`.
 */
const PINNED_OPERATORS = new Set(["=", "<>", "<", "<=", ">", ">="]);

/**
 * A condition no bound value makes hold for every row: a column compared
 * with a parameter (`id = $1`), or an AND with such a part. `isNot(p)` of a
 * parameter that may be null is not one: bound to null it is `isNot(null)`.
 */
const pinned = (description: PredicateDescription): boolean =>
  description.kind === "group"
    ? description.operator === "AND" && description.predicates.some(pinned)
    : description.kind === "comparison" &&
      description.left.kind === "column" &&
      description.right.kind === "placeholder" &&
      PINNED_OPERATORS.has(description.operator) &&
      !(description.nullableParameter && description.operator === "<>");

export const prepareGuard = (
  root: TableBinding,
  movedFilters: WeakMap<PredicateDescription, PredicateDescription>,
) => {
  /**
   * The where() filters of a prepared UPDATE or DELETE whose parameters
   * decide whether they hold for every row; undefined when no value can make
   * the whole filter do so (a condition no parameter reaches, `.all()`).
   */
  const parameterFilters = (
    state: MutationPlan,
  ): readonly PreparedFilter[] | undefined => {
    if (state.kind === "insert" || state.unrestricted || state.failure) {
      return undefined;
    }

    let consulted = false;
    const unknown: BoundValue = () => {
      consulted = true;

      return undefined;
    };
    const filters: PreparedFilter[] = [];

    for (const description of state.predicates) {
      if (description.kind === "scope") {
        continue;
      }

      const filter = movedFilters.get(description) ?? description;

      // A lookup's key or `where: id = $1`: a condition whatever the values.
      if (pinned(filter)) {
        return undefined;
      }

      const inert = inertLeaves(filter);
      // Split at this first analysis, which no bound value takes part in.
      const residuals: Residuals = new Map();

      consulted = false;

      if (truth(filter, root, { bound: unknown, inert, residuals }) !== true) {
        // One that consults no value, or that no values can make hold for
        // every row, makes the whole filter hold for no values either.
        if (!consulted || !mayHold(filter, root, inert)) {
          return undefined;
        }

        filters.push({ filter, inert, residuals });
      }
    }

    return filters.length ? filters : undefined;
  };

  /**
   * A prepared write refuses, at each execution, values that make its filter
   * hold for every row (`isNot(p)` of a NOT NULL column bound to null,
   * `count().atLeast(p)` bound to 0), as the same filter written with those
   * values is refused.
   */
  const checkedPrepared = (
    state: MutationPlan,
    prepared: PreparedQuery<unknown, Record<string, unknown>, PreparedKind>,
  ) => {
    const filters = parameterFilters(state);

    if (!filters) {
      return prepared;
    }

    const run = prepared as unknown as (
      values?: Record<string, unknown>,
    ) => Promise<unknown>;
    const check = (values: unknown) => {
      const bound = boundValues(values);

      if (
        bound &&
        filters.every(
          ({ filter, inert, residuals }) =>
            truth(filter, root, { bound, inert, residuals }) === true,
        )
      ) {
        throw everyRowRefusal(
          state.kind,
          filters
            .map(({ filter }) => emptiedBy(filter, root, bound))
            .find((emptied) => emptied),
        );
      }
    };
    const execute = async (values?: Record<string, unknown>) => {
      check(values);

      return run(values);
    };

    return Object.freeze(
      Object.assign(execute, {
        execute,
        toSQL: (values?: Record<string, unknown>) => {
          check(values);

          return (
            prepared.toSQL as unknown as (
              values?: Record<string, unknown>,
            ) => CompiledQuery
          )(values);
        },
      }),
    );
  };
  return checkedPrepared;
};

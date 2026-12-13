import { type ValueNode, type PredicateDescription } from "../../expressions";
import {
  sameValue,
  type Analysis,
  written,
  type GroupDescription,
  type Residual,
  type Truth,
  combined,
  allOf,
  anyOf,
  negated,
  empty,
  known,
  single,
  type BoundValue,
  type Residuals,
} from "./values";
import {
  boundToNull,
  merged,
  jsonNullTested,
  emptyOperand,
  matchesEveryText,
  definite,
} from "./nulls";
import { type Comparison } from "./terms";
import { indexOf } from "./search";
import { opposed } from "./opposites";
import { type SelectPlan, type TableBinding } from "../../plan/types";
import { comparedAs, compared, sqlTypeOf } from "./comparison";
import { orderedNumber, exactNumber } from "./ranges";

/** At most this many values whose NULL a condition tests are tried both ways. */
const TRIED_VALUES = 3;

/** Keeps a value a condition tests for NULL, once, up to TRIED_VALUES. */
const testedValue = (found: ValueNode[], value: ValueNode): void => {
  if (
    found.length < TRIED_VALUES &&
    value.kind !== "parameter" &&
    value.kind !== "placeholder" &&
    !found.some((other) => sameValue(other, value))
  ) {
    found.push(value);
  }
};

/**
 * The values whose NULL a condition tests (`x IS NULL`, `x IS DISTINCT FROM
 * 2`), outside its subqueries.
 */
const nullTested = (
  description: PredicateDescription,
  analysis: Analysis,
  found: ValueNode[] = [],
): ValueNode[] => {
  const tested = (value: ValueNode) => testedValue(found, value);

  if (found.length >= TRIED_VALUES) {
    return found;
  }

  switch (description.kind) {
    case "group": {
      // The values each child tests are the same wherever it sits.
      const residual = analysis.assumed
        ? undefined
        : analysis.residuals?.get(description)?.find(Boolean);
      const { predicates } = description;

      for (let position = 0; position < predicates.length; position += 1) {
        const values = residual?.tested[position];

        if (values) {
          values.forEach(tested);
        } else {
          nullTested(predicates[position]!, analysis, found);
        }
      }
      break;
    }
    case "not":
    case "notTrue":
      nullTested(description.predicate, analysis, found);
      break;
    case "comparison": {
      const condition = written(description);

      if (condition !== description) {
        nullTested(condition, analysis, found);
        break;
      }

      const nulled = boundToNull(description, analysis);

      if (nulled) {
        nullTested(nulled, analysis, found);
      } else if (
        description.operator === "IS DISTINCT FROM" ||
        description.operator === "IS NOT DISTINCT FROM"
      ) {
        tested(description.left);
      }
      break;
    }
    case "nullCheck":
      tested(description.value);
      break;
    default:
      break;
  }

  return found;
};

/**
 * Splits a group of a prepared write's filter into the children that consult
 * no bound value, answered once, and the others; with the group's answer at
 * this analysis. Its children sit at `cover` and are read with `sense` (see
 * evaluate()); the groups among them are split too, once per place.
 */
const residualOf = (
  group: GroupDescription,
  analysis: Analysis,
  cover: number,
  sense: number,
): { readonly residual: Residual; readonly value: Truth } => {
  let consulted = false;
  const tracking: Analysis = {
    ...analysis,
    bound: (node) => {
      consulted = true;

      return analysis.bound?.(node);
    },
  };
  const values: Truth[] = [];
  const tested: (readonly ValueNode[] | undefined)[] = [];
  const live: PredicateDescription[] = [];
  let value: Truth = group.operator === "AND";

  for (const child of group.predicates) {
    consulted = false;

    const answer = evaluate(
      child,
      tracking,
      !!merged(child, group.operator),
      cover,
      sense,
    );

    value = combined(group.operator, value, answer);

    // A condition that tests a bound value for NULL consults it when read.
    const found = consulted ? undefined : nullTested(child, tracking);

    if (consulted) {
      live.push(child);
      tested.push(undefined);
    } else {
      values.push(answer);
      tested.push(found);
    }
  }

  return {
    residual: {
      fixed: group.operator === "AND" ? allOf(values) : anyOf(values),
      tested,
      live,
    },
    value,
  };
};

/**
 * Where a condition sits among the terms an AND or OR collects as its own
 * (see termsOf()), as bits of a number, 0 outside any: IN_TERMS inside one;
 * FRAME_OR when that group (the frame: the outermost group of the chain that
 * collects it) is an OR; NEGATED below an odd number of not()s inside the
 * frame; and the host bit of a sign (hostBit()) when a group searched above
 * it, below not()s of the same sign (an even number between them), covers
 * its search (see Index.covers) and so collects every term it does. A group
 * collected there needs no search of its own: it would find nothing the
 * searched one does not.
 */
export const IN_TERMS = 16;

export const FRAME_OR = 8;

const NEGATED = 4;

/** The host bit of a place's sign: 1 below an even number of not()s, 2 below an odd one. */
export const hostBit = (cover: number): number => (cover & NEGATED ? 2 : 1);

/** Whether a group is collected where it sits, its conditions with it. */
export const collectedAt = (
  group: GroupDescription,
  cover: number,
  jsonNull = !!jsonNullTested(group),
): boolean =>
  cover !== 0 &&
  (group.operator === "OR") ===
    (((cover & FRAME_OR) !== 0) !== ((cover & NEGATED) !== 0)) &&
  !jsonNull;

/** Where the condition below a not() at `cover` sits. */
export const belowNot = (
  cover: number,
  predicate: PredicateDescription,
): number => {
  if (cover === 0) {
    return 0;
  }

  // Below two not()s, a condition is collected as written.
  if (cover & NEGATED) {
    return cover & ~NEGATED;
  }

  const inner = written(predicate);

  return inner.kind === "group" && collectedAt(inner, cover | NEGATED)
    ? cover | NEGATED
    : 0;
};

/**
 * Which answer of a part helps the whole condition hold for every row, the
 * only answer truth() asks for: TRUE below an even number of not()s, FALSE
 * below an odd one; any below an `IS NOT TRUE` (which reads NULL as FALSE
 * too) and where every answer counts (never()). Through AND, OR and NOT,
 * the FALSE of a part below an even number of not()s (the TRUE of one below
 * an odd number) never makes the whole TRUE where an unknown would not: so
 * the search of such an AND (such an OR), which can only find it FALSE
 * (TRUE), is not needed.
 */
export const ANY_SENSE = 0;

export const TRUE_HELPS = 1;

export const FALSE_HELPS = 2;

/**
 * A column compared with a parameter that is never NULL (`id = $1`, `age <
 * $2`): unknown for every value it binds, except where the cases tried take
 * the column to be NULL. Its pairs and ranges are the searches' to find.
 */
export const unbound = (description: Comparison): boolean =>
  description.right.kind === "placeholder" &&
  !description.right.nullable &&
  !description.nullableParameter &&
  description.left.kind === "column" &&
  INERT_OPERATORS.has(description.operator);

/** One case of a condition: TRUE, FALSE, NULL or unknown for every row. */
const evaluate = (
  description: PredicateDescription,
  analysis: Analysis,
  nested = false,
  cover = 0,
  sense = ANY_SENSE,
): Truth => {
  switch (description.kind) {
    case "group": {
      const { operator } = description;
      // is(null) of a NOT NULL jsonb column is one condition.
      const jsonNull = !!jsonNullTested(description);
      const collected = collectedAt(description, cover, jsonNull);
      // A group directly inside one of the same operator is not searched on
      // its own: its terms are among that one's (`nested`), also where that
      // one is not searched or does not cover it (see Index.covers). Nor is
      // one collected where a group searched above covers it (its host bit),
      // or one whose answer, if the search finds it, would not help the
      // condition hold for every row (see ANY_SENSE).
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
      let value: Truth;

      if (analysis.residuals && !analysis.assumed) {
        const slot = (inner & (IN_TERMS - 1)) + IN_TERMS * sense;
        const residual = analysis.residuals.get(description)?.[slot];

        if (residual) {
          // The children no bound value changes answer as at the first
          // analysis. Each of the others is read, even once the answer is
          // known, as a prepared write learns from the reads which values
          // the group consults.
          value = residual.fixed;

          for (const child of residual.live) {
            value = combined(
              operator,
              value,
              evaluate(
                child,
                analysis,
                !!merged(child, operator),
                inner,
                sense,
              ),
            );
          }
        } else {
          const split = residualOf(description, analysis, inner, sense);
          let entry = analysis.residuals.get(description);

          if (!entry) {
            entry = [];
            analysis.residuals.set(description, entry);
          }

          entry[slot] = split.residual;
          value = split.value;
        }
      } else {
        value = operator === "AND";

        for (const child of description.predicates) {
          value = combined(
            operator,
            value,
            evaluate(child, analysis, !!merged(child, operator), inner, sense),
          );
        }
      }

      // P OR NOT P holds for every row and P AND NOT P for none, when P is
      // never NULL.
      return value === undefined && searched && opposed(description, analysis)
        ? operator === "OR"
        : value;
    }
    case "not":
      return negated(
        evaluate(
          description.predicate,
          analysis,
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
      const value = evaluate(description.predicate, analysis);

      return value === undefined ? undefined : value !== true;
    }
    case "membership": {
      if (!Array.isArray(description.values)) {
        // `x IN (no rows)` is FALSE even for a NULL x, `NOT IN` TRUE.
        return empty(description.values as SelectPlan, analysis)
          ? description.negated
          : undefined;
      }

      // In a $scope(), an emptied list is the condition it asks for.
      if (!description.values.length) {
        return analysis.scope ? undefined : description.negated;
      }

      const value = known(description.value, analysis);
      const kind = comparedAs([description.value, ...description.values]);
      const found = anyOf(
        description.values.map((node: ValueNode) =>
          compared(value, "=", known(node, analysis), kind),
        ),
      );

      return description.negated ? negated(found) : found;
    }
    case "exists":
      return empty(description.query, analysis)
        ? description.negated
        : single(description.query, analysis)
          ? !description.negated
          : undefined;
    case "comparison": {
      const condition = written(description);

      if (condition !== description) {
        return evaluate(condition, analysis, nested, cover, sense);
      }

      // Outside the cases tried, a column compared with a parameter that is
      // never NULL depends on the data whatever it binds: one that a group's
      // search needs consults it there.
      if (
        analysis.inert?.has(description) ||
        (!analysis.assumed && unbound(description))
      ) {
        return undefined;
      }

      const nulled = boundToNull(description, analysis);

      if (nulled) {
        return evaluate(nulled, analysis);
      }

      const { operator } = description;
      const right = known(description.right, analysis);

      // An empty list asks for nothing, as notIn([]) does: every value
      // contains it and none overlaps it. In a write, contains() of one is
      // no condition (TRUE, even on a nullable column) and overlaps() FALSE;
      // in a $scope(), both are the condition they ask for.
      if (
        (operator === "@>" || operator === "&&") &&
        emptyOperand(description.left, right)
      ) {
        return analysis.scope ? undefined : operator === "@>";
      }

      // A pattern of only `%` matches every text. In a write an emptied
      // prefix counts as no condition, even on a nullable column (the
      // refusal says it matches every row that holds a text); in a $scope(),
      // it holds for every row only where the text is never NULL.
      if (
        (operator === "LIKE" || operator === "ILIKE") &&
        matchesEveryText(right)
      ) {
        const text = known(description.left, analysis);

        return !analysis.scope
          ? true
          : !text
            ? undefined
            : "value" in text && text.value === null
              ? null
              : true;
      }

      // Against a value not known, a comparison depends on the data.
      return (
        right &&
        compared(
          known(description.left, analysis),
          operator,
          right,
          comparedAs(
            [description.left, description.right],
            Boolean(description.nullableParameter) &&
              description.right.kind === "placeholder",
          ),
        )
      );
    }
    case "nullCheck": {
      const value = known(description.value, analysis);

      return !value
        ? undefined
        : "value" in value
          ? (value.value === null) !== description.negated
          : description.negated;
    }
    case "between": {
      const value = known(description.value, analysis);
      const lower = known(description.lower, analysis);
      const upper = known(description.upper, analysis);

      // From a bound above the other, BETWEEN holds for no number.
      if (
        lower &&
        upper &&
        "value" in lower &&
        "value" in upper &&
        orderedNumber(sqlTypeOf(description.value))
      ) {
        const from = exactNumber(lower.value);
        const to = exactNumber(upper.value);

        if (from !== undefined && to !== undefined && from > to) {
          return value && "value" in value && value.value === null
            ? null
            : definite(description.value, analysis)
              ? false
              : undefined;
        }
      }

      const kind = comparedAs([
        description.value,
        description.lower,
        description.upper,
      ]);

      return allOf([
        compared(value, ">=", lower, kind),
        compared(value, "<=", upper, kind),
      ]);
    }
    default:
      return undefined;
  }
};

/**
 * A condition whatever the data. When that depends on whether values it
 * tests for NULL are NULL, each case is tried: `or(x.is(null), x.above(0),
 * x.atMost(0))` holds in both.
 */
export const analyse = (
  description: PredicateDescription,
  analysis: Analysis,
  // What the caller asks: TRUE for every row, or no row (FALSE or NULL).
  goal: boolean,
): Truth => {
  // An AND holds for every row only where each of its terms does: a term
  // with its opposite makes it FALSE, which answers the same, so the
  // outermost AND is not searched for them (TRUE_HELPS alone skips it too).
  const current = goal ? written(description) : description;
  const whole = goal && current.kind === "group" && current.operator === "AND";
  // Only a search that can make the condition TRUE is needed.
  const sense = goal ? TRUE_HELPS : ANY_SENSE;
  const value = evaluate(current, analysis, whole, 0, sense);

  if (value !== undefined || analysis.assumed) {
    return value;
  }

  const values = nullTested(current, analysis);

  if (!values.length) {
    return undefined;
  }

  const outcomes = new Set<Truth>();

  for (let mask = 0; mask < 1 << values.length; mask += 1) {
    const outcome = evaluate(
      current,
      {
        ...analysis,
        assumed: values.map((node, position) => [
          node,
          (mask & (1 << position)) !== 0,
        ]),
      },
      whole,
      0,
      sense,
    );

    // A case that already answers otherwise ends the search.
    if (outcome === undefined || (goal ? outcome !== true : outcome === true)) {
      return undefined;
    }

    outcomes.add(outcome);
  }

  // Every row is one of the cases; FALSE and NULL alike pass no row.
  return outcomes.size === 1
    ? [...outcomes][0]
    : outcomes.size === 2 && outcomes.has(false) && outcomes.has(null)
      ? null
      : undefined;
};

/** How a condition is analysed besides the written table. */
type TruthOptions = {
  /** The values of one execution of a prepared write; unknown without it. */
  readonly bound?: BoundValue;
  /** A `$scope()` filter, where an emptied list is a condition. */
  readonly scope?: true;
  /** Comparisons whose bound values decide nothing, from `inertLeaves()`. */
  readonly inert?: ReadonlySet<PredicateDescription>;
  /** Where a prepared write keeps the parts of its filter no value changes. */
  readonly residuals?: Residuals;
};

/**
 * What a condition answers whatever the data, for the rows of the written
 * table `root`. These hold for every row:
 *
 * - a list that filtered down to nothing (`[userId && …]` without a user),
 *   `and()`, `not(or())`;
 * - `notIn([])`, `not(overlaps([]))`, `contains()` of an empty array or
 *   object and `like()` of only `%` (in a write, also on a nullable column),
 *   `notIn()` or `notExists()` of a query that finds nothing (an emptied
 *   `in([])`, `limit: 0`), a relation quantifier over such a condition
 *   (`every(() => [skipped])`, `none((post) => post.id.in([]))`), an
 *   aggregate of such a relation (`count().is(0)`);
 * - `exists()` of an aggregate without grouping, a count or a `length()`
 *   compared with what every count passes (`count().atLeast(0)`),
 *   `isNot(null)` of a NOT NULL column or of a `coalesce()` with a value that
 *   is never NULL, `not(between(5, 1))` of a NOT NULL number column;
 * - a condition together with its opposite where neither can be NULL
 *   (`or(id.notIn([2]), id.is(2))`, `or(flag.is(true), flag.is(false))` and
 *   `or(name.atLeast("m"), name.below("m"))` of NOT NULL columns, a column
 *   compared with another both ways, `or(posts.some(), posts.none())`,
 *   `exists()` beside `notExists()` of the same query, a condition beside its
 *   own not()), and pairs that hold where the value is NULL too
 *   (`or(x.is(null), x.isNot(null))`, `or(x.isDistinctFrom(2), x.is(2))`);
 * - comparisons of one NOT NULL number column with numbers that together
 *   cover every value (`or(id.atLeast(5), id.below(6))`,
 *   `or(id.below(5), id.is(5), id.above(5))`, `or(id.isNot(5), id.atLeast(5))`,
 *   between() as a piece, groups below a not() read by De Morgan), also of a
 *   nullable one beside its NULL check (`or(x.is(null), x.above(0),
 *   x.atMost(0))`, by trying both cases);
 * - any of these alone in a `sql<boolean>` template, in parentheses or with
 *   `= true` / `IS TRUE`.
 *
 * In a `$scope()` (`options.scope`), an emptied list is a condition. Only
 * TRUE is certain: a condition that holds for no row may read as unknown,
 * and the search is no proof.
 */
export const truth = (
  description: PredicateDescription,
  root: TableBinding,
  options?: TruthOptions,
): Truth =>
  analyse(
    description,
    options
      ? {
          roots: [root],
          ...(options.bound
            ? { bound: options.bound, oppositions: new Map() }
            : {}),
          ...(options.scope ? { scope: true as const } : {}),
          ...(options.inert?.size ? { inert: options.inert } : {}),
          ...(options.residuals ? { residuals: options.residuals } : {}),
        }
      : { roots: [root] },
    true,
  );

/**
 * Operators whose comparison of a column with a value that is never NULL
 * holds for some rows and not others, whatever the value (unlike LIKE with
 * `%`, or `@>` with an empty list).
 */
export const INERT_OPERATORS = new Set(["=", "<>", "<", "<=", ">", ">="]);

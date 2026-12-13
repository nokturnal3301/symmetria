import {
  type PlaceholderNode,
  type PredicateDescription,
  type ValueNode,
} from "../../expressions";
import { type TableBinding, type SelectPlan } from "../../plan/types";
import { analyse } from "./analysis";
import { childNodes } from "../../plan/traverse";
import { sameExpression } from "../../plan/equivalence";
import { freeze } from "../../plan/freeze";

/** TRUE, FALSE or NULL for every row whatever the data; undefined when it depends on the data. */
export type Truth = boolean | null | undefined;

/**
 * The value a prepared parameter binds at one execution, encoded as a literal
 * of the same value would be; undefined when it is not known.
 */
export type BoundValue = (
  node: PlaceholderNode,
) => { readonly value: unknown } | undefined;

export type GroupDescription = Extract<PredicateDescription, { kind: "group" }>;

/**
 * What the terms of an AND or OR say together when their values are never
 * NULL: conditions it holds with both signs (P and NOT P), and operands whose
 * ranges cover every value (`id >= 5 OR id < 6`) or, in an AND, none.
 */
export type Opposition = {
  readonly pairs: readonly PredicateDescription[];
  readonly ranges: readonly ValueNode[];
  /**
   * A pair that decides the group even where its values are NULL: one of
   * them is `IS DISTINCT FROM` a value (TRUE there) in an OR, or `IS NOT
   * DISTINCT FROM` one (FALSE there) in an AND.
   */
  readonly certain?: true;
};

/** What the analysis of a condition knows besides the condition itself. */
export type Analysis = {
  /**
   * Bindings whose rows are never NULL-extended: the written table and the
   * roots of the subqueries the condition sits in.
   */
  readonly roots: readonly TableBinding[];
  readonly bound?: BoundValue;
  /** Values taken to be NULL (true) or not (false) while each case is tried. */
  readonly assumed?: readonly (readonly [ValueNode, boolean])[];
  /**
   * A `$scope()` filter: an emptied list (`notIn([])`, `contains([])`) is the
   * condition it asks for, as an empty denylist admits every row on purpose.
   */
  readonly scope?: true;
  /** The oppositions bound values decide, found once for all the cases tried. */
  readonly oppositions?: Map<GroupDescription, Opposition>;
  /**
   * Comparisons of a prepared write that no bound value decides anything
   * for (see `inertLeaves()`): read as unknown without binding them.
   */
  readonly inert?: ReadonlySet<PredicateDescription>;
  /** A prepared write's groups, split once into what bound values decide and the rest. */
  readonly residuals?: Residuals;
};

/**
 * A group of a prepared write's filter, split at its first analysis: the
 * answer of the children no bound value changes, the values each of them
 * tests for NULL (by position), and the children each execution's values
 * decide (their entry in `tested` is undefined).
 */
export type Residual = {
  readonly fixed: Truth;
  readonly tested: readonly (readonly ValueNode[] | undefined)[];
  readonly live: readonly PredicateDescription[];
};

/**
 * A prepared write's groups split, each once per place: where its children
 * sit among the terms of a searched group and which answer helps (see
 * evaluate() and ANY_SENSE), as both decide which nested groups are searched,
 * and so the answers of the children no bound value changes.
 */
export type Residuals = Map<GroupDescription, (Residual | undefined)[]>;

/** Kleene AND: FALSE wins, then an unknown, then NULL. */
export const allOf = (values: readonly Truth[]): Truth =>
  values.includes(false)
    ? false
    : values.includes(undefined)
      ? undefined
      : values.includes(null)
        ? null
        : true;

/** Kleene OR: TRUE wins, then an unknown, then NULL. */
export const anyOf = (values: readonly Truth[]): Truth =>
  values.includes(true)
    ? true
    : values.includes(undefined)
      ? undefined
      : values.includes(null)
        ? null
        : false;

/**
 * Kleene AND or OR of values added one at a time: the value that wins (FALSE
 * or TRUE), then an unknown, then NULL.
 */
export const combined = (
  operator: GroupDescription["operator"],
  current: Truth,
  value: Truth,
): Truth => {
  const wins = operator === "OR";

  return current === wins || value === wins
    ? wins
    : current === undefined || value === undefined
      ? undefined
      : current === null || value === null
        ? null
        : !wins;
};

export const negated = (value: Truth): Truth =>
  value === undefined || value === null ? value : !value;

/** No row passes: FALSE and NULL both filter every row out. */
const never = (
  description: PredicateDescription,
  analysis: Analysis,
): boolean => {
  const value = analyse(description, analysis, false);

  return value === false || value === null;
};

/** An aggregate that collapses the rows into one, not one under a window. */
const aggregates = (node: ValueNode): boolean =>
  node.kind === "aggregate" ||
  (node.kind !== "window" && childNodes(node).some(aggregates));

/** Aggregates without grouping: one row even over no rows. */
export const collapsed = (query: SelectPlan): boolean =>
  !query.grouping.length &&
  query.selection.some((expression) => aggregates(expression.node));

/** A LIMIT or OFFSET as a number: undefined when absent, NaN for a parameter of unknown value. */
const amount = (
  value: number | PlaceholderNode | undefined,
  analysis: Analysis,
): number | undefined => {
  if (value === undefined || typeof value === "number") {
    return value;
  }

  const bound = analysis.bound?.(value)?.value;

  return typeof bound === "number" ? bound : Number.NaN;
};

/**
 * The analysis of a subquery's own conditions: the rows of its root are not
 * NULL-extended either, unless a RIGHT or FULL join extends them. The cases
 * tried for values outside it say nothing about its rows, and a prepared
 * write's inert comparisons and residuals are those of the outer filter.
 */
export const inside = (query: SelectPlan, analysis: Analysis): Analysis => {
  const { root } = query;
  const plain =
    !query.rootless &&
    !root.derived &&
    !root.cte &&
    !root.cteReference &&
    !root.projection &&
    !query.joins.some((join) => join.kind === "RIGHT" || join.kind === "FULL");

  return {
    roots: plain ? [...analysis.roots, root] : analysis.roots,
    ...(analysis.bound ? { bound: analysis.bound } : {}),
    ...(analysis.scope ? { scope: true as const } : {}),
    ...(analysis.oppositions ? { oppositions: analysis.oppositions } : {}),
  };
};

/**
 * A subquery that returns no row whatever the data: `EXISTS` of it is false
 * and `IN` it is false. A filter no row passes still leaves the one row of an
 * aggregate without grouping (`count()` is 0).
 */
export const empty = (query: SelectPlan, analysis: Analysis): boolean => {
  const within = inside(query, analysis);

  return (
    amount(query.limit, analysis) === 0 ||
    query.having.some((description) => never(description, within)) ||
    (query.predicates.some((description) => never(description, within)) &&
      !collapsed(query))
  );
};

/** A subquery that returns exactly one row whatever the data: an aggregate without grouping. */
export const single = (query: SelectPlan, analysis: Analysis): boolean => {
  const limit = amount(query.limit, analysis);
  const offset = amount(query.offset, analysis);

  return (
    collapsed(query) &&
    !query.having.length &&
    (limit === undefined || limit > 0) &&
    (offset === undefined || offset === 0)
  );
};

/**
 * What a node is for every row: a known value; a count, an integer of at
 * least 0 that is never NULL; or present, never NULL.
 */
export type Known =
  | { readonly value: unknown }
  | { readonly count: true }
  | { readonly present: true };

/** The same value: one node, one column of one binding, or nodes of the same shape. */
export const sameValue = (first: ValueNode, second: ValueNode): boolean =>
  first === second ||
  (first.kind === "column" && second.kind === "column"
    ? first.description.binding === second.description.binding &&
      first.description.column === second.description.column
    : first.kind === second.kind &&
      first.kind !== "parameter" &&
      first.kind !== "placeholder" &&
      sameExpression(first, second));

/** The text JSON null binds as, in a jsonb literal or parameter. */
export const isJsonNullText = (value: unknown): boolean =>
  typeof value === "string" && value.trim() === "null";

/** The value `(value)::type` casts, as castNode() writes it; undefined otherwise. */
export const castInner = (
  node: ValueNode,
  type: string,
): ValueNode | undefined =>
  node.kind === "raw" &&
  node.parts.length === 3 &&
  node.parts[0] === "(" &&
  node.parts[2] === `)::${type}` &&
  typeof node.parts[1] === "object"
    ? node.parts[1]
    : undefined;

/**
 * The operand of `NULLIF(operand, 'null'::jsonb)`, which reads JSON null as
 * SQL NULL (a json operand through its cast to jsonb); undefined otherwise.
 */
export const jsonNullInner = (node: ValueNode): ValueNode | undefined => {
  if (node.kind !== "raw" || node.parts.length !== 3) {
    return undefined;
  }

  const [open, inner, close] = node.parts;

  if (typeof inner !== "object") {
    return undefined;
  }

  if (open === "NULLIF((" && close === ")::jsonb, 'null'::jsonb)") {
    return inner;
  }

  return open === "NULLIF(" && close === ", 'null'::jsonb)"
    ? (castInner(inner, "jsonb") ?? inner)
    : undefined;
};

export const known = (
  node: ValueNode,
  analysis: Analysis,
): Known | undefined => {
  const { assumed } = analysis;

  if (assumed) {
    for (let index = 0; index < assumed.length; index += 1) {
      const [value, isNull] = assumed[index]!;

      if (sameValue(value, node)) {
        return isNull ? { value: null } : { present: true };
      }
    }
  }

  switch (node.kind) {
    case "parameter":
      return { value: node.value };
    case "placeholder":
      return analysis.bound?.(node);
    case "column":
      // A NOT NULL column of the written table or of a subquery's root: its
      // rows are never outer-joined.
      return analysis.roots.includes(node.description.binding) &&
        !node.description.binding.projection &&
        node.description.column.notNull
        ? { present: true }
        : undefined;
    case "arrayLength": {
      // cardinality() of an array: a whole number of at least 0, NULL only
      // for a NULL array.
      const value = node.json ? undefined : known(node.value, analysis);

      return !value
        ? undefined
        : "value" in value && value.value === null
          ? { value: null }
          : { count: true };
    }
    case "rowCount":
      return empty(node.query, analysis) ? { value: 0 } : { count: true };
    case "subquery": {
      const { query } = node;

      // A scalar subquery without a row is NULL.
      if (empty(query, analysis)) {
        return { value: null };
      }

      const selected = query.selection[0]?.node;

      if (
        query.selection.length !== 1 ||
        selected?.kind !== "aggregate" ||
        query.grouping.length
      ) {
        return undefined;
      }

      const within = inside(query, analysis);

      // One row over no rows: COUNT is 0, every other aggregate NULL.
      if (query.predicates.some((description) => never(description, within))) {
        return { value: selected.name === "COUNT" ? 0 : null };
      }

      return selected.name === "COUNT" && single(query, analysis)
        ? { count: true }
        : undefined;
    }
    case "raw": {
      // NULLIF(value, 'null'::jsonb): NULL where the value is JSON null, the
      // value otherwise.
      const json = jsonNullInner(node);

      if (json) {
        const value = known(json, analysis);

        return !value || !("value" in value)
          ? undefined
          : isJsonNullText(value.value)
            ? { value: null }
            : value;
      }

      // A value cast to text is NULL only where the value is.
      const cast = castInner(node, "text");

      if (cast) {
        const value = known(cast, analysis);

        return !value
          ? undefined
          : "value" in value && value.value === null
            ? { value: null }
            : { present: true };
      }

      // A relation's exists(): `EXISTS (subquery)`.
      const [text, subquery] = node.parts;

      if (
        !node.composed ||
        node.parts.length !== 2 ||
        text !== "EXISTS " ||
        typeof subquery !== "object" ||
        subquery.kind !== "subquery"
      ) {
        return undefined;
      }

      return empty(subquery.query, analysis)
        ? { value: false }
        : single(subquery.query, analysis)
          ? { value: true }
          : undefined;
    }
    case "coalesce": {
      // The first value that is not NULL; after one that may be NULL, a value
      // that never is still makes the whole never NULL.
      let unknown = false;

      for (const value of node.values) {
        const entry = known(value, analysis);

        if (!entry) {
          unknown = true;
        } else if (!("value" in entry) || entry.value !== null) {
          return unknown ? { present: true } : entry;
        }
      }

      return unknown ? undefined : { value: null };
    }
    default:
      return undefined;
  }
};

/** `TRUE`, which sql<boolean>`…` is compared with as a condition. */
const isTrueLiteral = (node: ValueNode): boolean =>
  node.kind === "raw" && node.parts.length === 1 && node.parts[0] === "TRUE";

/** `= true` after a condition, which leaves it as it is, NULL too. */
const EQUALS_TRUE = /^=\s*true(?![\w$])/i;

/** `IS TRUE` after a condition, which reads its NULL as FALSE. */
const IS_TRUE = /^is\s+true(?![\w$])/i;

/**
 * How the text around a condition reads it: as it is (parentheses around
 * it, `= true` after it), as `IS TRUE` (also with those), or otherwise
 * (undefined).
 */
const redundant = (
  before: string,
  after: string,
): "as is" | "is true" | undefined => {
  const opening = before.replace(/\s+/g, "");

  if (!/^\(*$/.test(opening)) {
    return undefined;
  }

  let depth = opening.length;
  let rest = after.trim();
  let reading: "as is" | "is true" = "as is";

  while (rest) {
    if (rest.startsWith(")")) {
      if (!depth) {
        return undefined;
      }

      depth -= 1;
      rest = rest.slice(1).trimStart();
      continue;
    }

    const equals = EQUALS_TRUE.exec(rest);
    const truth = equals ?? IS_TRUE.exec(rest);

    if (!truth) {
      return undefined;
    }

    if (!equals) {
      reading = "is true";
    }

    rest = rest.slice(truth[0].length).trimStart();
  }

  return depth ? undefined : reading;
};

/** `P IS TRUE` as the checks read it, one per template. */
const truthForms = new WeakMap<PredicateDescription, PredicateDescription>();

/**
 * The condition that `sql<boolean>\`${condition}\`` interpolates alone and
 * compares with TRUE, also in parentheses and with `= true` after it: the
 * checks read the template as that condition. With `IS TRUE` after it, they
 * read `NOT (condition IS NOT TRUE)`, which is FALSE, not NULL, where the
 * condition is NULL, so below a not() it holds there. Other SQL around it is
 * opaque.
 */
export const written = (
  description: PredicateDescription,
): PredicateDescription => {
  if (
    description.kind !== "comparison" ||
    description.operator !== "=" ||
    description.left.kind !== "raw" ||
    !isTrueLiteral(description.right)
  ) {
    return description;
  }

  let condition: PredicateDescription | undefined;
  let before = "";
  let after = "";

  for (const part of description.left.parts) {
    if (typeof part === "string") {
      if (condition) {
        after += part;
      } else {
        before += part;
      }
    } else if (part.kind === "condition" && !condition) {
      condition = part.predicate;
    } else {
      return description;
    }
  }

  const reading = condition && redundant(before, after);

  if (!reading) {
    return description;
  }

  if (reading === "as is") {
    return written(condition!);
  }

  let form = truthForms.get(description);

  if (!form) {
    form = freeze({
      kind: "not",
      predicate: freeze({ kind: "notTrue", predicate: written(condition!) }),
    });
    truthForms.set(description, form);
  }

  return form;
};

/** UNBOUND for terms read for their keys alone, without ranges. */
export const RANGELESS: Analysis = Object.freeze({ roots: [] });

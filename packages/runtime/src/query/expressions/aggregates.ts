/**
 * Plan analysis for aggregates: shared and grouped aggregate detection, correlated-subquery checks and root-first pagination.
 */
import type { ExpressionDescription, PredicateDescription, ValueNode } from ".";
import { freeze } from "../plan/freeze";
import { reboundExpression } from "../plan/occurrence";
import type { SelectPlan, TableBinding } from "../plan/types";
import { sameExpression } from "../plan/equivalence";
import { containsNode } from "../plan/traverse";
import { valueSqlType } from "../plan/metadata";
import { quoteIdentifier } from "../compile/state";
import { rowsHidden } from "../../schema/row-security";
import {
  conjuncts,
  joinsFollowRows,
  joinsKeepRows,
  readsOf,
  referencesKey,
} from "../plan/joined-rows";

type AggregateQuery = Extract<ValueNode, { kind: "subquery" }>;

/**
 * Aggregates over one relation with one filter: `orders.count()` and
 * `orders.sum.total` read the same rows, so one subquery computes both.
 */
export type SharedAggregate = {
  /** The subquery with every distinct aggregate of the group selected. */
  readonly query: SelectPlan;
  /** Each replaced node and the column of `query` it reads. */
  readonly references: ReadonlyMap<ValueNode, string>;
};

/**
 * Aggregates of one relation computed for every parent in one pass:
 * `LEFT JOIN (SELECT key, COUNT(*), SUM(…) … GROUP BY key)`. A correlated
 * subquery reads the relation through its index once per parent; when every
 * parent is returned and one of the aggregates reads all of a parent's rows
 * anyway, reading the relation once costs less.
 */
export type GroupedAggregate = {
  /** One row per parent that has rows: the key they hold and the aggregates. */
  readonly query: SelectPlan;
  /** The column of `query` that holds the key. */
  readonly key: string;
  /** The parent's column the key equals. */
  readonly parent: ValueNode;
  /**
   * Each replaced node and the column of `query` it reads. `zero`: a parent
   * without rows has no row in `query` and reads 0, as its COUNT did.
   */
  readonly references: ReadonlyMap<
    ValueNode,
    { readonly column: string; readonly zero: boolean }
  >;
};

export type SharedAggregates = {
  /** Joined before WHERE: a filter reads them, or no LIMIT trims the rows. */
  readonly inner: readonly SharedAggregate[];
  /** Joined to the page a root-first pagination has already cut. */
  readonly outer: readonly SharedAggregate[];
  /** Joined once for all parents: every row of the root is returned. */
  readonly grouped: readonly GroupedAggregate[];
};

type AggregateGroup = {
  first: AggregateQuery;
  columns: { expression: ExpressionDescription; name: string }[];
  references: Map<ValueNode, string>;
  filtered: boolean;
};

const NONE: SharedAggregates = Object.freeze({
  inner: [],
  outer: [],
  grouped: [],
});

const atomicValue = (node: ValueNode): boolean =>
  node.kind === "column" ||
  node.kind === "parameter" ||
  node.kind === "placeholder";

/** Whether the value is the same wherever and however often it is computed: no raw SQL, window or nested query. */
const deterministic = (value: unknown): boolean => {
  if (!value || typeof value !== "object") {
    return true;
  }

  if (
    "kind" in value &&
    ["column", "parameter", "placeholder"].includes(String(value.kind))
  ) {
    return true;
  }

  if ("kind" in value && value.kind === "jsonPath") {
    return deterministic(
      (value as Extract<ValueNode, { kind: "jsonPath" }>).value,
    );
  }

  if ("kind" in value && value.kind === "scope") {
    return deterministic(
      (value as Extract<PredicateDescription, { kind: "scope" }>).predicate,
    );
  }

  if (
    "kind" in value &&
    [
      "raw",
      "window",
      "relativeWindow",
      "subquery",
      "rowCount",
      "jsonRows",
      "exists",
    ].includes(String(value.kind))
  ) {
    return false;
  }

  return Object.values(value).every(deterministic);
};

/** Only deterministic, single-row aggregates can be shared across query clauses. */
const shareable = (node: AggregateQuery): boolean => {
  const query = node.query;

  if (
    query.root.derived ||
    query.root.cte ||
    query.root.cteReference ||
    query.joins.length ||
    query.grouping.length ||
    query.having.length ||
    query.ordering.length ||
    query.limit !== undefined ||
    query.offset !== undefined ||
    query.locking ||
    query.distinct ||
    query.selection.length !== 1 ||
    query.selection[0]!.node.kind !== "aggregate"
  ) {
    return false;
  }

  return (
    deterministic(query.selection[0]!.node) && deterministic(query.predicates)
  );
};

const subquery = (node: ValueNode): boolean => node.kind === "subquery";

type ColumnNode = Extract<ValueNode, { kind: "column" }>;
type AggregateNode = Extract<ValueNode, { kind: "aggregate" }>;

/** One aggregate of a relation that could be computed for all parents at once. */
type GroupMember = {
  readonly node: AggregateQuery;
  readonly plan: SelectPlan;
  readonly aggregate: ExpressionDescription & { readonly node: AggregateNode };
  /** The column of the subquery's root that holds the parent's key. */
  readonly key: ColumnNode;
  /** The parent's column it is compared with. */
  readonly parent: ColumnNode;
  /** What else the subquery asks of its rows. */
  readonly filters: readonly PredicateDescription[];
};

/** The key column of a grouped subquery; no aggregate is named like it. */
const GROUP_KEY = "__symmetria_key";
const NO_PREDICATES: readonly PredicateDescription[] = Object.freeze([]);
const NO_GROUPS: readonly GroupedAggregate[] = Object.freeze([]);
const ONE: ValueNode = freeze({
  kind: "raw",
  composed: true,
  parts: freeze(["1"]),
});
const TRUE: ValueNode = freeze({
  kind: "raw",
  composed: true,
  parts: freeze(["TRUE"]),
});

/**
 * A relation aggregate as `sources` correlate it: its first condition
 * compares a foreign key of its root with the key of one of them, and
 * nothing else in it reads a source outside itself, so its rows can be
 * grouped by that key in a subquery of their own.
 */
const groupMember = (
  node: AggregateQuery,
  sources: ReadonlySet<TableBinding>,
): GroupMember | undefined => {
  const plan = node.query;
  const aggregate = plan.selection[0];

  if (
    plan.rootless ||
    plan.root.derived ||
    plan.root.cte ||
    plan.root.cteReference ||
    plan.grouping.length ||
    plan.having.length ||
    plan.ordering.length ||
    plan.limit !== undefined ||
    plan.offset !== undefined ||
    plan.locking ||
    plan.distinct ||
    plan.selection.length !== 1 ||
    aggregate!.node.kind !== "aggregate" ||
    plan.joins.some(
      (join) =>
        (join.kind !== "INNER" && join.kind !== "LEFT") ||
        !join.condition ||
        join.binding.derived ||
        join.binding.cte ||
        join.binding.cteReference,
    )
  ) {
    return undefined;
  }

  const [correlation, ...filters] = plan.predicates.flatMap(conjuncts);

  if (
    correlation?.kind !== "comparison" ||
    correlation.operator !== "=" ||
    correlation.bareJson ||
    correlation.nullableParameter ||
    correlation.left.kind !== "column" ||
    correlation.right.kind !== "column"
  ) {
    return undefined;
  }

  const [key, parent] =
    correlation.left.description.binding === plan.root
      ? [correlation.left, correlation.right]
      : [correlation.right, correlation.left];

  // A declared foreign key: both columns have one type, which groups and
  // joins. Grouping pays when every parent is read, which a schema that
  // says policies hide rows of the parents' table rules out.
  if (
    key.description.binding !== plan.root ||
    !sources.has(parent.description.binding) ||
    rowsHidden(parent.description.binding.table) ||
    !referencesKey(key.description, parent.description)
  ) {
    return undefined;
  }

  const conditions = plan.joins.map((join) => join.condition!);

  if (
    !deterministic(aggregate!.node) ||
    !deterministic(filters) ||
    !deterministic(conditions)
  ) {
    return undefined;
  }

  const own = new Set([plan.root, ...plan.joins.map((join) => join.binding)]);

  for (const binding of readsOf(aggregate!.node, filters, conditions)
    .bindings) {
    if (!own.has(binding)) {
      return undefined;
    }
  }

  return {
    node,
    plan,
    aggregate: aggregate as GroupMember["aggregate"],
    key,
    parent,
    filters,
  };
};

/** The sources of one member's subquery as those of another, position by position. */
const correspondence = (
  from: SelectPlan,
  to: SelectPlan,
): Map<TableBinding, TableBinding> =>
  new Map([
    [from.root, to.root],
    ...from.joins.map(
      (join, position) => [join.binding, to.joins[position]!.binding] as const,
    ),
  ]);

/** Whether two members read the same rows before their own filters: one table, key, parent and JOINs. */
const sameRows = (one: GroupMember, other: GroupMember): boolean => {
  if (
    one.plan.root.table !== other.plan.root.table ||
    one.key.description.column !== other.key.description.column ||
    one.plan.joins.length !== other.plan.joins.length ||
    !sameExpression(one.parent, other.parent)
  ) {
    return false;
  }

  const sources = correspondence(one.plan, other.plan);

  return one.plan.joins.every((join, position) => {
    const counterpart = other.plan.joins[position]!;

    return (
      join.kind === counterpart.kind &&
      join.binding.table === counterpart.binding.table &&
      sameExpression([join.condition!], [counterpart.condition!], sources)
    );
  });
};

/** Whether a `$scope()` filter is among the conditions or inside one. */
const scoped = (value: unknown): boolean =>
  !!value &&
  typeof value === "object" &&
  (("kind" in value && value.kind === "scope") ||
    Object.entries(value).some(
      ([field, child]) => field !== "codec" && scoped(child),
    ));

/** The type `aggregateSql()` reads to tell a float, a column's by its codec. */
const valueType = (node: ValueNode): string => {
  const codec =
    node.kind === "column"
      ? node.description.binding.codecs[node.description.column.name]
      : undefined;

  return valueSqlType({
    node,
    outputName: "value",
    ...(codec ? { codec } : {}),
  });
};

/**
 * The aggregate over the rows its own filter admits, among rows other
 * aggregates read too: its value where the filter holds and NULL elsewhere.
 * COUNT, SUM, AVG, MIN, MAX, BOOL_AND and BOOL_OR all skip NULL, so each
 * returns what it returned with the filter in WHERE.
 */
const filteredAggregate = (
  aggregate: AggregateNode,
  filters: readonly PredicateDescription[],
): AggregateNode =>
  freeze({
    ...aggregate,
    value: freeze({
      kind: "case",
      value: freeze({
        kind: "condition",
        predicate:
          filters.length === 1
            ? filters[0]!
            : freeze({ kind: "group", operator: "AND", predicates: filters }),
      }),
      branches: freeze([freeze({ when: TRUE, then: aggregate.value ?? ONE })]),
      sqlType: aggregate.value ? valueType(aggregate.value) : "integer",
    }),
  });

/**
 * Whether a declared index could hand the member's correlated subquery fewer
 * rows than its parent has. A COUNT, SUM or AVG without a filter reads them
 * all, whatever the indexes. A MIN or MAX of a column reads one row from an
 * index on the key and then that column, and a filtered aggregate may read
 * only its rows from an index that starts with the key and goes on, with
 * further keys or a condition of its own (a composite primary key counts as
 * such an index). A scan of the whole relation would not beat those.
 */
const narrowed = ({ aggregate, filters, key }: GroupMember): boolean => {
  const { name, value } = aggregate.node;
  const extreme = name === "MIN" || name === "MAX";

  if (!filters.length && !extreme) {
    return false;
  }

  const { table } = key.description.binding;
  const first = quoteIdentifier(key.description.column.sqlName);
  // The column an index must continue with: any for a filter or an
  // expression, the aggregated one for a MIN or MAX of a column.
  const next =
    !filters.length &&
    value?.kind === "column" &&
    value.description.binding === key.description.binding
      ? quoteIdentifier(value.description.column.sqlName)
      : undefined;
  const leads = (indexKey: string | undefined, column: string): boolean =>
    indexKey === column || !!indexKey?.startsWith(`${column} `);
  const primary =
    table.primaryKey?.map(quoteIdentifier) ??
    table.columns
      .filter((column) => column.primaryKey)
      .map((column) => quoteIdentifier(column.sqlName));

  return [{ keys: primary, where: undefined }, ...(table.indexes ?? [])].some(
    (index) =>
      leads(index.keys[0], first) &&
      (index.where !== undefined ||
        (index.keys.length > 1 &&
          (next === undefined || leads(index.keys[1], next)))),
  );
};

/**
 * The relation aggregates to compute for all parents in one grouped subquery
 * each. A relation qualifies when the correlated form reads every row of
 * every parent anyway: one of its aggregates is not one an index could
 * answer from fewer (see `narrowed`). Its other aggregates are then computed
 * in the same pass, each over the rows of its own filter.
 */
const groupedAggregates = (
  query: SelectPlan,
  nodes: readonly AggregateQuery[],
): readonly GroupedAggregate[] => {
  const sources = new Set([
    query.root,
    ...query.joins.map((join) => join.binding),
  ]);
  const relations: GroupMember[][] = [];

  for (const node of new Set(nodes)) {
    const member = groupMember(node, sources);

    if (member) {
      const relation = relations.find(([first]) => sameRows(first!, member));

      if (relation) {
        relation.push(member);
      } else {
        relations.push([member]);
      }
    }
  }

  return relations.flatMap((relation): GroupedAggregate[] => {
    const first = relation[0]!;

    if (relation.every(narrowed)) {
      return [];
    }

    // Read from the group's own sources, so equal aggregates compare equal.
    const members = relation.map((member) => {
      if (member === first) {
        return member;
      }

      const sources = correspondence(member.plan, first.plan);

      return {
        node: member.node,
        aggregate: reboundExpression(
          member.aggregate,
          sources,
        ) as GroupMember["aggregate"],
        filters: member.filters.map(
          (predicate) =>
            (
              reboundExpression(
                {
                  outputName: "filter",
                  node: { kind: "condition", predicate },
                },
                sources,
              ).node as Extract<ValueNode, { kind: "condition" }>
            ).predicate,
        ),
      };
    });
    const among = (
      filters: readonly PredicateDescription[],
      filter: PredicateDescription,
    ): boolean => filters.some((other) => sameExpression([other], [filter]));
    // What all of them ask stays in WHERE, where an index can serve it, as
    // a `$scope()` of the relation does; the rest of each filter selects
    // its rows among those. These are the first member's own conditions,
    // not copies: an execution finds its `$scope()` filters by identity.
    const common = first.filters.filter((filter) =>
      members.every(({ filters }) => among(filters, filter)),
    );
    const columns: { expression: ExpressionDescription; name: string }[] = [];
    const references = new Map<ValueNode, { column: string; zero: boolean }>();

    for (const { node, aggregate, filters } of members) {
      const own = filters.filter((filter) => !among(common, filter));

      // MIN and MAX of a type without them carry a filter of their own, and
      // a `$scope()` filter is no condition to copy: such an aggregate stays
      // a subquery of its own.
      if (own.length && (aggregate.node.element || scoped(own))) {
        continue;
      }

      const expression: ExpressionDescription = own.length
        ? { ...aggregate, node: filteredAggregate(aggregate.node, own) }
        : aggregate;
      let column = columns.find((existing) =>
        sameExpression(existing.expression.node, expression.node),
      );

      if (!column) {
        const taken = columns.some(
          (existing) => existing.name === expression.outputName,
        );

        column = {
          expression,
          name: taken
            ? `${expression.outputName}_${columns.length}`
            : expression.outputName,
        };
        columns.push(column);
      }

      references.set(node, {
        column: column.name,
        zero: aggregate.node.name === "COUNT",
      });
    }

    const key: ExpressionDescription = freeze({
      outputName: GROUP_KEY,
      node: first.key,
    });

    return [
      {
        query: freeze({
          ...first.plan,
          predicates: common.length ? freeze(common) : NO_PREDICATES,
          grouping: freeze([key]),
          selection: freeze([
            key,
            ...columns.map(({ expression, name }) =>
              freeze({ ...expression, outputName: name }),
            ),
          ]),
        }),
        key: GROUP_KEY,
        parent: first.parent,
        references,
      },
    ];
  });
};

/**
 * The aggregates of a SELECT to compute outside its field list. `statement`:
 * the plan is the statement itself, not a CTE, a derived table or a
 * subquery, whose rows the query around it may still filter or cut.
 */
export const sharedAggregates = (
  query: SelectPlan,
  statement = false,
): SharedAggregates => {
  if (
    query.rootless ||
    query.grouping.length ||
    query.having.length ||
    query.distinct ||
    query.locking
  ) {
    return NONE;
  }

  // Every row of the root is returned, each once: no filter, no page, and no
  // JOIN that removes or multiplies rows. A row-level security policy is a
  // filter the plan does not show: where it leaves one parent in a hundred,
  // grouping the related rows of all of them costs more than reading those
  // of the parents returned. The rows are the same either way, so a schema
  // that says nothing is taken to have no such policy, and one declared with
  // `rowSecurity: true` gets the per-parent form.
  const whole =
    statement &&
    !query.predicates.length &&
    query.limit === undefined &&
    query.offset === undefined &&
    !rowsHidden(query.root.table) &&
    joinsKeepRows(query);

  // Aggregates shared in a LATERAL subquery read the root alone.
  if (query.joins.length && !whole) {
    return NONE;
  }

  // Most queries stop here: sharing needs two aggregates, or one that a
  // filter repeats; grouping needs one.
  const filters = !query.predicates.every(
    (predicate) =>
      predicate.kind === "scope" ||
      (predicate.kind === "comparison" &&
        atomicValue(predicate.left) &&
        atomicValue(predicate.right)),
  );

  if (
    !filters &&
    query.selection.reduce(
      (count, expression) =>
        count + (containsNode(expression.node, subquery) ? 1 : 0),
      0,
    ) +
      (query.ordering.some((ordering) =>
        containsNode(ordering.expression.node, subquery),
      )
        ? 1
        : 0) <
      (whole ? 1 : 2)
  ) {
    return NONE;
  }

  const found: { node: AggregateQuery; filtered: boolean }[] = [];

  const visit = (value: unknown, filtered: boolean): void => {
    if (!value || typeof value !== "object") {
      return;
    }

    if (Array.isArray(value)) {
      for (const child of value) {
        visit(child, filtered);
      }

      return;
    }

    if ("kind" in value) {
      const node = value as ValueNode | PredicateDescription;

      if (node.kind === "comparison" || node.kind === "binary") {
        visit(node.left, filtered);
        visit(node.right, filtered);

        return;
      }

      if (node.kind === "jsonPath") {
        visit(node.value, filtered);

        return;
      }

      if (node.kind === "subquery") {
        found.push({ node, filtered });

        return;
      }

      // $scope() filters are re-rendered per execution, so nothing inside
      // them may be shared with another clause.
      if (
        [
          "column",
          "parameter",
          "placeholder",
          "rowCount",
          "jsonRows",
          "exists",
          "raw",
          "scope",
        ].includes(node.kind)
      ) {
        return;
      }

      if (node.kind === "membership") {
        visit(node.value, filtered);

        if (Array.isArray(node.values)) {
          visit(node.values, filtered);
        }

        return;
      }
    }

    for (const [field, child] of Object.entries(value)) {
      if (field !== "codec") {
        visit(child, filtered);
      }
    }
  };

  visit(query.predicates, true);
  visit(query.selection, false);
  visit(query.ordering, false);

  const grouped = whole
    ? groupedAggregates(
        query,
        found.map(({ node }) => node),
      )
    : NO_GROUPS;
  const groups: AggregateGroup[] = [];

  for (const { node, filtered } of query.joins.length ? [] : found) {
    if (
      grouped.some(({ references }) => references.has(node)) ||
      !shareable(node)
    ) {
      continue;
    }

    let group = groups.find(({ first }) => {
      const one = first.query;
      const other = node.query;

      return (
        one.root.table === other.root.table &&
        sameExpression(
          one.predicates,
          other.predicates,
          new Map([[one.root, other.root]]),
        )
      );
    });

    if (!group) {
      group = { first: node, columns: [], references: new Map(), filtered };
      groups.push(group);
    }

    // Read from the group's own source, so equal aggregates compare equal.
    const expression =
      group.first === node
        ? node.query.selection[0]!
        : reboundExpression(
            node.query.selection[0]!,
            new Map([[node.query.root, group.first.query.root]]),
          );
    let column = group.columns.find((existing) =>
      sameExpression(existing.expression.node, expression.node),
    );

    if (!column) {
      const taken = group.columns.some(
        (existing) => existing.name === expression.outputName,
      );

      column = {
        expression,
        name: taken
          ? `${expression.outputName}_${group.columns.length}`
          : expression.outputName,
      };
      group.columns.push(column);
    }

    group.references.set(node, column.name);
    group.filtered ||= filtered;
  }

  const repeated = groups.filter((group) => group.references.size > 1);

  if (!repeated.length) {
    return grouped.length ? { inner: [], outer: [], grouped } : NONE;
  }

  const shared = (group: AggregateGroup): SharedAggregate => ({
    query: freeze({
      ...group.first.query,
      selection: freeze(
        group.columns.map(({ expression, name }) =>
          freeze({ ...expression, outputName: name }),
        ),
      ),
    }),
    references: group.references,
  });

  // Without LIMIT every row is returned, so each of its aggregates runs anyway.
  if (query.limit === undefined && query.offset === undefined) {
    return { inner: repeated.map(shared), outer: [], grouped };
  }

  const filtered = repeated.filter((group) => group.filtered);

  // A filter needs its aggregate before LIMIT, for every candidate row.
  if (filtered.length) {
    return { inner: filtered.map(shared), outer: [], grouped };
  }

  // Otherwise only the rows of the page may pay for a subquery.
  return paginatesRootFirst(query)
    ? { inner: [], outer: repeated.map(shared), grouped }
    : NONE;
};

/** Subqueries evaluated once per outer row: nested collections, aggregates, EXISTS. */
const containsCorrelatedSubquery = (node: ValueNode): boolean =>
  containsNode(
    node,
    (candidate) =>
      candidate.kind === "subquery" ||
      candidate.kind === "rowCount" ||
      candidate.kind === "jsonRows",
  );

/** Raw SQL may hide windows, aggregates or volatile ordering; keep its scope intact. */
const blocksRootPagination = (node: ValueNode): boolean =>
  containsNode(
    node,
    (candidate) =>
      candidate.kind === "window" ||
      candidate.kind === "relativeWindow" ||
      candidate.kind === "aggregate" ||
      (candidate.kind === "raw" && !candidate.composed),
  );

/**
 * A paginated SELECT whose projection runs correlated subqueries can restrict
 * its root rows first, so PostgreSQL evaluates those subqueries only for the
 * rows that survive LIMIT/OFFSET instead of for every scanned row. JOINs that
 * neither remove nor multiply rows, and that no filter or ordering reads,
 * follow the page the same way: PostgreSQL would join the rows an OFFSET
 * skips, so a page with such JOINs and an OFFSET is cut first as well.
 */
export const paginatesRootFirst = (query: SelectPlan): boolean =>
  (query.limit !== undefined || query.offset !== undefined) &&
  !query.distinct &&
  !query.grouping.length &&
  !query.having.length &&
  !query.locking &&
  (query.selection.some((expression) =>
    containsCorrelatedSubquery(expression.node),
  ) ||
    (query.joins.length > 0 &&
      query.offset !== undefined &&
      query.offset !== 0)) &&
  !query.selection.some((expression) =>
    blocksRootPagination(expression.node),
  ) &&
  !query.ordering.some(
    (ordering) =>
      blocksRootPagination(ordering.expression.node) ||
      containsCorrelatedSubquery(ordering.expression.node),
  ) &&
  joinsFollowRows(query);

/**
 * Renders SELECT plans: FROM/JOIN clauses, nested JSON projections, pagination and locking.
 */
import {
  paginatesRootFirst,
  sharedAggregates,
  type SharedAggregates,
} from "../expressions/aggregates";
import type { PredicateDescription, ValueNode } from "../expressions";
import {
  byDistance,
  distanceMetric,
  exactDistanceOrder,
  isDistance,
  projectedNode,
} from "../plan/distance";
import { containsNode } from "../plan/traverse";
import { sameExpression } from "../plan/equivalence";
import {
  namedColumns,
  searchable,
  spelled,
  withoutUnreadJoins,
} from "../plan/joined-rows";
import {
  containsBinding,
  mergeBindings,
  numberedAlias,
  type SelectPlan,
  type TableBinding,
} from "../plan/types";
import {
  aliasOf,
  aliasSql,
  keyAlias,
  quoteIdentifier,
  type Bindings,
  type Compilation,
  type PageCut,
} from "./state";
import { outputSql, orderingSql, projectionSql, valueSql } from "./values";
import { predicateSql } from "./predicates";
import { terminalJson } from "./output";

export const tableSql = (
  compilation: Compilation,
  binding: TableBinding,
  ancestors: Bindings = {},
): string => {
  if (
    binding.cte &&
    compilation.commonTables.get(binding.cte.name) !== binding.cte
  ) {
    throw new Error(
      `symmetria: internal error, CTE "${binding.cte.name}" was not collected before rendering`,
    );
  }

  const source = binding.derived;
  const derived = (query: SelectPlan): string =>
    selectSql(
      compilation,
      compilation.outputSources?.get(query) ?? query,
      ancestors,
    );
  // A cursor page's branches: `(SELECT …) UNION ALL (SELECT …)`.
  const rows =
    source && binding.unionAll?.length
      ? [source, ...binding.unionAll]
          .map((query) => `(${derived(query)})`)
          .join("\nUNION ALL\n")
      : source && derived(source);

  const alias = aliasOf(compilation, binding);

  compilation.readable?.declare(alias, binding);

  if (rows) {
    return `(${rows}) AS ${quoteIdentifier(alias)}`;
  }

  const name = binding.cteReference?.name ?? binding.table.sqlName;

  // A table read under its own name needs no alias: `FROM "tasks"`.
  return name === alias && !compilation.reservedAliases
    ? quoteIdentifier(name)
    : `${quoteIdentifier(name)} AS ${quoteIdentifier(alias)}`;
};

export const selectSql = (
  compilation: Compilation,
  plan: SelectPlan,
  outerBindings: Bindings,
  jsonValues = false,
  jsonOutput = false,
): string => {
  // A data error found while building this query or one it embeds.
  if (plan.failure) {
    throw plan.failure.error;
  }

  // A JOIN that nothing reads and that changes no row is not rendered. A
  // shape keeps every JOIN, the form earlier versions sent, so page cursors
  // they issued stay valid; and so does a statement with hand-written SQL,
  // which may read a JOIN by any name.
  const query =
    compilation.shapeOnly || compilation.handwritten
      ? plan
      : withoutUnreadJoins(plan);
  // The statement itself, whose rows nothing else filters or cuts.
  const statement = plan === compilation.plan;

  if (query !== plan && compilation.singleScan?.has(plan)) {
    compilation.singleScan.add(query);
  }

  const names = compilation.readable;

  if (
    !query.joins.length &&
    !Object.keys(outerBindings).length &&
    !compilation.aliasNames.has(query.root) &&
    (names === undefined || query.root.readable === undefined)
  ) {
    return renderSelect(
      compilation,
      query,
      outerBindings,
      jsonValues,
      jsonOutput,
      statement,
    );
  }

  const occupied = new Set(
    Object.values(outerBindings).map(
      (binding) => compilation.aliasNames.get(binding) ?? binding.alias,
    ),
  );
  const previousAliases = new Map<TableBinding, string | undefined>();

  try {
    for (const binding of [
      query.root,
      ...query.joins.map((join) => join.binding),
    ]) {
      if (containsBinding(outerBindings, binding)) {
        throw new Error(
          "symmetria: nested queries require a distinct source occurrence",
        );
      }

      previousAliases.set(binding, compilation.aliasNames.get(binding));
      // A readable name is no other source's anywhere in the statement.
      let alias = names?.name(binding);

      if (alias === undefined) {
        let ordinal = 2;
        alias = binding.alias;

        while (occupied.has(alias) || names?.isGiven(alias)) {
          alias = numberedAlias(binding.alias, ordinal++);
        }
      }

      occupied.add(alias);
      compilation.aliasNames.set(binding, alias);
    }

    return renderSelect(
      compilation,
      query,
      outerBindings,
      jsonValues,
      jsonOutput,
      statement,
    );
  } finally {
    for (const [binding, alias] of previousAliases) {
      if (alias === undefined) {
        compilation.aliasNames.delete(binding);
      } else {
        compilation.aliasNames.set(binding, alias);
      }
    }
  }
};

/**
 * A condition for "the nearest N rows": true, and it reads no column, so
 * PostgreSQL evaluates it once, before the scan it guards. pgvector's HNSW
 * index hands back `hnsw.ef_search` rows (40 unless set) and meets the other
 * filters only afterwards, so a filtered query or a LIMIT above that would
 * come up short without an error. For this statement the index returns as many rows as are
 * asked for (1000 is its ceiling) and, from pgvector 0.8, keeps scanning until
 * enough rows pass the filters, with as much memory as that takes (up to
 * pgvector's limit of 1000 × work_mem). `set_config(…, true)` lasts for the
 * transaction, which outside `$transaction()` is this one statement.
 */
const nearestScanSql = (query: SelectPlan, relaxed: boolean): string => {
  const rows =
    typeof query.limit === "number"
      ? query.limit + (typeof query.offset === "number" ? query.offset : 0)
      : 0;
  const setting = (name: string, value: string) =>
    `CASE WHEN current_setting('${name}', true) IS NULL THEN '' ELSE set_config('${name}', ${value}, true) END`;

  return `(SELECT ${[
    ...(rows > 40
      ? [
          setting(
            "hnsw.ef_search",
            `greatest(current_setting('hnsw.ef_search')::integer, ${Math.min(rows, 1000)})::text`,
          ),
        ]
      : []),
    setting("hnsw.iterative_scan", "'strict_order'"),
    setting("hnsw.max_scan_tuples", "'2147483647'"),
    // The scan also stops at work_mem × this multiplier (1 unless set):
    // about 23,000 index tuples at 4MB, after which rows further away that
    // pass the filters would be lost without an error.
    setting("hnsw.scan_mem_multiplier", "'1000'"),
    ...(relaxed ? [setting("ivfflat.iterative_scan", "'relaxed_order'")] : []),
  ].join(" || ")}) IS NOT NULL`;
};

/** Neither pgvector index stores NULL. A nearest scan of a nullable
 * column needs a filter excluding those rows, as table.search() supplies. */
const includesNullVectors = (
  compilation: Compilation,
  query: SelectPlan,
  value = query.ordering[0]!.expression.node,
): boolean => {
  const column = value.kind === "binary" ? value.left : value;
  if (column.kind !== "column") {
    return false;
  }
  const { binding, column: field } = column.description;
  const outer = query.joins.some(
    (join) =>
      join.kind === "FULL" ||
      (join.binding === binding ? join.kind === "LEFT" : join.kind === "RIGHT"),
  );
  if (field.notNull && !outer) {
    return false;
  }
  const excludesNull = (predicate: PredicateDescription): boolean => {
    if (predicate.kind === "scope") {
      return excludesNull(
        compilation.scopeValues?.get(predicate) ?? predicate.predicate,
      );
    }
    if (predicate.kind === "group") {
      return predicate.operator === "AND"
        ? predicate.predicates.some(excludesNull)
        : predicate.predicates.every(excludesNull);
    }
    return (
      predicate.kind === "nullCheck" &&
      predicate.negated &&
      sameExpression(predicate.value, column)
    );
  };
  if (query.predicates.some(excludesNull)) {
    return false;
  }

  // A derived table can already have filtered its input. Check predicates
  // against each occurrence before following its projection to the next one.
  const source = binding.derived ?? binding.cte?.query;
  const projected = binding.projection?.[field.name];
  return (
    outer ||
    !source ||
    !projected ||
    !!binding.cte?.recursive ||
    includesNullVectors(compilation, source, projected.node)
  );
};

/**
 * IVFFlat reading past its nearest lists returns rows only roughly in
 * order. Cosine indexes skip zeros, and even an exhaustive HNSW scan can
 * run out of reachable neighbours, particularly with many equal vectors.
 */
const distanceIndexes = (query: SelectPlan) => {
  const first = query.ordering[0]?.expression.node;
  const node = first && projectedNode(first);
  if (node?.kind !== "binary") {
    return;
  }
  const column = projectedNode(node.left);
  if (column.kind !== "column") {
    return;
  }
  const { binding, column: field } = column.description;
  const metric = distanceMetric(node);
  const indexes = (binding.table.indexes ?? []).filter(
    (index) =>
      index.keys[0]?.startsWith(quoteIdentifier(field.sqlName)) &&
      index.opclasses?.[0]?.endsWith(`_${metric}_ops`),
  );
  return {
    ivfflat: indexes.some((index) => index.method === "ivfflat"),
    retry: indexes.some(
      (index) =>
        index.method === "hnsw" ||
        (index.method === "ivfflat" && metric === "cosine"),
    ),
  };
};

/** A table's columns as a page taken first hands them on under one alias. */
type CarriedColumns = {
  /** `alias."column" AS "column"` for each column, in the table's order. */
  readonly items: readonly string[];
  /** All of them: what earlier versions carried. */
  readonly all: string;
  /** Each column's name as hand-written SQL holds it (see `spelled`). */
  readonly names: readonly string[];
};

const NO_COLUMNS: readonly boolean[] = [];

const carriedLists = new WeakMap<
  TableBinding["table"],
  Map<string, CarriedColumns>
>();

const carriedList = (root: TableBinding, alias: string): CarriedColumns => {
  let lists = carriedLists.get(root.table);

  if (!lists) {
    carriedLists.set(root.table, (lists = new Map()));
  }

  let list = lists.get(alias);

  if (list === undefined) {
    const items = root.table.columns.map((column) => {
      const name = quoteIdentifier(column.sqlName);

      return `${alias}.${name} AS ${name}`;
    });

    list = {
      items,
      all: items.join(", "),
      names: root.table.columns.map((column) => spelled(column.sqlName)),
    };

    // A table is read under a handful of aliases; generated ones stay bounded.
    if (lists.size < 64) {
      lists.set(alias, list);
    }
  }

  return list;
};

/**
 * The columns of the root that a page taken first hands to the rest of the
 * statement, each under its own name: the ones the rest reads, so the
 * statement names no column it would not name without the cut (a role may
 * hold SELECT on some columns only). The rest is the field list with its
 * nested queries, the JOINs after the page and the outer ORDER BY, and the
 * cut has recorded the columns of the root written while those were
 * rendered: no second pass over the plan or the text.
 *
 * Hand-written SQL in the rest can read a column that no one wrote. The cut
 * holds the sql`` templates rendered there (none in most statements), and
 * `namedColumns` says what they may read: a column whose name one of them
 * holds is carried too, and every column where one holds the root's own
 * name or a name that cannot be searched for, as before.
 */
const carriedColumns = (
  compilation: Compilation,
  { binding: root, read, written }: PageCut,
): string => {
  const alias = aliasSql(compilation, root);
  const { items, all, names } = carriedList(root, alias);
  const { columns } = root.table;
  const named = written
    ? namedColumns(
        searchable(written),
        [root.alias, aliasOf(compilation, root)],
        names,
      )
    : NO_COLUMNS;
  let list = named ? "" : all;

  if (named) {
    for (let position = 0; position < columns.length; position++) {
      if (read.includes(columns[position]!) || named[position]) {
        list += list ? `, ${items[position]}` : items[position];
      }
    }
  }

  // A derived root can be read by a column it does not declare: the stored
  // JSON that a validated object's decoder reads beside the object (`carry`
  // in output.ts adds it to the derived table).
  if (root.derived || root.cte) {
    const added: string[] = [];

    for (const column of read) {
      if (!columns.includes(column) && !added.includes(column.sqlName)) {
        const name = quoteIdentifier(column.sqlName);

        added.push(column.sqlName);
        list += `${list ? ", " : ""}${alias}.${name} AS ${name}`;
      }
    }
  }

  // The rest may read no column at all: the page is still its rows.
  return list || "1";
};

const NO_SHARED_AGGREGATES: SharedAggregates = {
  inner: [],
  outer: [],
  grouped: [],
};

const renderSelect = (
  compilation: Compilation,
  plan: SelectPlan,
  outerBindings: Bindings,
  jsonValues: boolean,
  jsonOutput: boolean,
  statement: boolean,
): string => {
  // A key fixed by WHERE can disappear from the physical order, promoting a
  // later distance to an unwidened index scan. Only a leading distance can
  // use our nearest-N path. IVFFlat's relaxed scan is out of order until the
  // outer sort, too late for a window that already assigned positions.
  const groupedDistances =
    !compilation.shapeOnly &&
    (plan.grouping.some(({ node }) => isDistance(node)) ||
      (plan.distinct && plan.selection.some(({ node }) => isDistance(node))));
  const nearestOrder =
    !compilation.shapeOnly &&
    !plan.distinct &&
    !plan.grouping.length &&
    plan.limit !== undefined &&
    plan.ordering[0]?.direction === "ASC" &&
    byDistance(plan.ordering[0]) &&
    !includesNullVectors(compilation, plan);
  // Whether LIMIT and OFFSET cut the root's rows before the JOINs and the
  // correlated subqueries. Three plans with JOINs keep them inside, as
  // before JOINs could follow a page: a shape, so the page cursors earlier
  // versions issued stay valid; an ordering by a vector distance, whose scan
  // of the nearest rows and its fallback are built around the whole
  // statement; and a statement with hand-written SQL, whose filter may name
  // a joined table's column and would not find it inside the page.
  const joinsInside =
    plan.joins.length > 0 &&
    (compilation.shapeOnly ||
      compilation.handwritten ||
      plan.ordering.some(byDistance));
  const cutsRootFirst = (candidate: SelectPlan): boolean =>
    !joinsInside && paginatesRootFirst(candidate);
  const indexes = nearestOrder ? distanceIndexes(plan) : undefined;
  const ivfflat = !!indexes?.ivfflat;
  const retry = !!indexes?.retry;
  // A window (including one hidden in sql``) may need rows the index
  // never returns. Its own ORDER BY must stay exact on a retry, too.
  const needsFullInput = (part: ValueNode) =>
    (part.kind === "raw" && !part.composed && !part.ranking) ||
    (part.kind === "window" &&
      (ivfflat ||
        retry ||
        part.expression.kind !== "raw" ||
        !part.expression.ranking));
  const useIndex =
    nearestOrder &&
    !(retry && (compilation.singleScan?.has(plan) || cutsRootFirst(plan))) &&
    !plan.selection.some(({ node }) => containsNode(node, needsFullInput)) &&
    !plan.ordering.some(({ expression }) =>
      containsNode(expression.node, needsFullInput),
    );
  const query =
    !compilation.shapeOnly && !groupedDistances && !useIndex
      ? exactDistanceOrder(plan)
      : plan;

  if (!query.selection.length) {
    throw new Error(
      "symmetria: select fields in a shape before compiling or executing a query",
    );
  }

  const bindings =
    query.joins.length || Object.keys(outerBindings).length
      ? mergeBindings(outerBindings, {
          ...Object.fromEntries(
            query.joins.map((join) => [join.binding.alias, join.binding]),
          ),
          ...query.bindings,
        })
      : query.bindings;

  // DISTINCT must compare the original values, before the text casts for
  // JSON: numeric 1.0 and 1.00 are equal, their texts are not. Keep the old
  // unordered shape for cursor fingerprints.
  if (
    (jsonValues || jsonOutput) &&
    query.distinct &&
    (query.ordering.length || !compilation.shapeOnly) &&
    query.selection.some(
      (expression) =>
        outputSql(compilation, expression, "", jsonValues, jsonOutput) !== "",
    )
  ) {
    const fields = query.ordering.map((ordering) =>
      query.selection.find((expression) =>
        sameExpression(expression.node, ordering.expression.node),
      ),
    );

    if (fields.every(Boolean)) {
      const field = (name: string) =>
        `"__symmetria_distinct".${quoteIdentifier(keyAlias(name))}`;
      const order = query.ordering
        .map(
          (ordering, position) =>
            `${field(fields[position]!.outputName)} ${ordering.direction}${ordering.nulls ? ` NULLS ${ordering.nulls}` : ""}`,
        )
        .join(", ");

      return [
        `SELECT ${query.selection
          .map(
            (expression) =>
              `${outputSql(compilation, expression, field(expression.outputName), jsonValues, jsonOutput)} AS ${quoteIdentifier(keyAlias(expression.outputName))}`,
          )
          .join(", ")}`,
        `FROM (${renderSelect(compilation, query, outerBindings, false, false, false)}) AS "__symmetria_distinct"`,
        ...(order ? [`ORDER BY ${order}`] : []),
      ].join("\n");
    }
  }

  // A grouped or distinct query must repeat an expression as the same text.
  // An ordering by a selected field repeats it too: with the same text and
  // parameters PostgreSQL computes the expression once, not once per clause.
  const repeatsText = !!query.grouping.length || query.distinct;
  // A shape identifies the query across releases (page cursors), so it is
  // rendered plainly, without the rewrites that only make a statement faster.
  const ordersBySelected =
    !repeatsText &&
    !compilation.shapeOnly &&
    query.ordering.some(
      ({ expression }) =>
        expression.node.kind !== "column" &&
        query.selection.some((selected) =>
          sameExpression(selected.node, expression.node),
        ),
    );

  if (repeatsText || ordersBySelected || (useIndex && (ivfflat || retry))) {
    (compilation.expressionCaches ??= new Map()).set(bindings, []);
  }

  // Grouped for every parent, a relation's aggregates are one more source
  // of the statement, whose columns (`count`, `sum`) hand-written SQL could
  // then mean by a bare name: such a statement keeps them per row.
  const aggregates = compilation.shapeOnly
    ? NO_SHARED_AGGREGATES
    : sharedAggregates(query, statement && !compilation.handwritten);
  const shared = {
    inner: [] as { alias: string; query: SelectPlan }[],
    outer: [] as { alias: string; query: SelectPlan }[],
  };
  const grouped: { alias: string; key: string; parent: ValueNode }[] = [];
  const lateral = (placement: "inner" | "outer") =>
    shared[placement].map(
      ({ alias, query: aggregate }) =>
        `LEFT JOIN LATERAL (${selectSql(compilation, aggregate, bindings)}) AS ${quoteIdentifier(alias)} ON TRUE`,
    );

  if (
    aggregates.inner.length ||
    aggregates.outer.length ||
    aggregates.grouped.length
  ) {
    const sharedReferences = new Map<ValueNode, string>();
    const occupied = new Set(
      Object.values(bindings).map(
        (binding) => compilation.aliasNames.get(binding) ?? binding.alias,
      ),
    );
    let position = 0;

    aggregates.grouped.forEach((group, ordinal) => {
      let alias = `__symmetria_grouped_${ordinal}`;

      while (occupied.has(alias)) {
        alias += "_";
      }

      occupied.add(alias);

      for (const [node, { column, zero }] of group.references) {
        const value = `${quoteIdentifier(alias)}.${quoteIdentifier(column)}`;

        // A parent without rows has no group: its COUNT is 0, not NULL.
        sharedReferences.set(node, zero ? `COALESCE(${value}, 0)` : value);
      }

      grouped.push({ alias, key: group.key, parent: group.parent });
    });

    for (const placement of ["inner", "outer"] as const) {
      for (const group of aggregates[placement]) {
        let alias = `__symmetria_shared_${position++}`;

        while (occupied.has(alias)) {
          alias += "_";
        }

        occupied.add(alias);

        for (const [node, column] of group.references) {
          sharedReferences.set(
            node,
            `${quoteIdentifier(alias)}.${quoteIdentifier(column)}`,
          );
        }

        shared[placement].push({ alias, query: group.query });
      }
    }

    (compilation.aggregateReferences ??= new Map()).set(
      bindings,
      sharedReferences,
    );
  }

  const terminalJSON = jsonOutput && terminalJson(query);

  if (groupedDistances) {
    (compilation.groupedDistances ??= new Set()).add(bindings);
  } else {
    compilation.groupedDistances?.delete(bindings);
  }

  const relaxed = ivfflat && useIndex;
  const nearest = useIndex ? nearestScanSql(query, relaxed) : undefined;

  if (nearest) {
    (compilation.nearestOrders ??= new Map()).set(
      bindings,
      query.ordering[0]!.expression.node,
    );
  } else {
    compilation.nearestOrders?.delete(bindings);
  }

  // A page taken first hands on the columns of its root that are written
  // outside it, from the field list to the end of this SELECT. A shape
  // keeps the form earlier versions sent, with every column.
  const rootFirst =
    !query.rootless && !aggregates.inner.length && cutsRootFirst(query);
  const cut: PageCut | undefined =
    rootFirst && !compilation.shapeOnly
      ? { binding: query.root, inside: false, read: [], written: undefined }
      : undefined;
  // Text rendered once and written in two clauses (`expressionCaches`) may
  // be rendered inside the page and repeated outside it: such a page hands
  // on whatever its SELECT writes.
  const inside = !!cut && !compilation.expressionCaches?.has(bindings);

  if (cut) {
    (compilation.cuts ??= []).push(cut);
  }

  const projection = `SELECT ${query.distinct ? "DISTINCT " : ""}${projectionSql(compilation, query.selection, bindings, jsonValues, terminalJSON, jsonOutput)}`;
  if (query.rootless) {
    return projection;
  }

  if (cut) {
    cut.inside = inside;
  }

  const source = `FROM ${tableSql(compilation, query.root, outerBindings)}`;
  const fragments: string[] = [];

  const joined = (): string[] => {
    const joins: string[] = [];
    let joinedBindings: Bindings = mergeBindings(outerBindings, {
      [query.root.alias]: query.root,
    });

    for (const join of query.joins) {
      joinedBindings = mergeBindings(joinedBindings, {
        [join.binding.alias]: join.binding,
      });
      joins.push(
        `${join.kind} JOIN ${tableSql(compilation, join.binding)}${join.condition ? ` ON ${predicateSql(compilation, join.condition, joinedBindings)}` : ""}`,
      );
    }

    return joins;
  };

  // The JOINs of a page that is cut first follow it, joined to its rows.
  if (!rootFirst) {
    fragments.push(...joined());
  }

  // One row per parent, computed in one pass over the relation. The subquery
  // reads no outer row, so its sources are named without regard to them.
  for (const [position, { alias, key, parent }] of grouped.entries()) {
    fragments.push(
      `LEFT JOIN (${selectSql(compilation, aggregates.grouped[position]!.query, {})}) AS ${quoteIdentifier(alias)} ON ${quoteIdentifier(alias)}.${quoteIdentifier(key)} = ${valueSql(compilation, parent, bindings)}`,
    );
  }

  fragments.push(...lateral("inner"));

  const whereAt = fragments.length;
  const filters = query.predicates.map((description) =>
    predicateSql(compilation, description, bindings),
  );
  if (filters.length || nearest) {
    fragments.push(
      `WHERE ${(nearest ? [nearest, ...filters] : filters).join(" AND ")}`,
    );
  }

  if (query.grouping.length) {
    fragments.push(
      `GROUP BY ${query.grouping.map((expression) => valueSql(compilation, expression.node, bindings)).join(", ")}`,
    );
  }

  if (query.having.length) {
    fragments.push(
      `HAVING ${query.having.map((description) => predicateSql(compilation, description, bindings)).join(" AND ")}`,
    );
  }

  // The ORDER BY of a page taken first is written inside it and after it.
  if (cut) {
    cut.inside = false;
  }

  const orderBy = query.ordering.length
    ? `ORDER BY ${query.ordering.map((ordering) => orderingSql(compilation, ordering, bindings)).join(", ")}`
    : undefined;

  if (cut) {
    cut.inside = inside;
  }

  const body = fragments.splice(0);

  if (orderBy) {
    fragments.push(orderBy);
  }

  const count = (value: number | ValueNode | undefined) =>
    value === undefined
      ? undefined
      : typeof value === "number"
        ? String(value)
        : valueSql(compilation, value, bindings);

  const limit = count(query.limit);
  const offset = count(query.offset);
  // Re-sort the whole prefix before discarding an offset. An out-of-order
  // candidate (or a NaN) before the page can change which rows belong to it.
  const outerOffset =
    nearest && (relaxed || retry) && !cutsRootFirst(query) ? offset : undefined;
  const take = outerOffset
    ? `(${limit}::bigint + ${outerOffset}::bigint)`
    : limit;
  fragments.push(
    ...compilation.renderer.limitOffset(take, outerOffset ? undefined : offset),
  );

  if (query.locking) {
    // PostgreSQL cannot lock the nullable side of an outer join and refuses a
    // lock that names no tables there. A relation path adds such a JOIN by
    // itself (`post.editor.name`), so the lock then names the tables it can
    // reach: the root and the inner-joined ones.
    const outer = query.joins.some((join) => join.kind === "LEFT");
    const reachable =
      !query.locking.of &&
      outer &&
      query.joins.every((join) => join.kind !== "RIGHT" && join.kind !== "FULL")
        ? [
            query.root,
            ...query.joins
              .filter(
                (join) =>
                  join.kind !== "LEFT" &&
                  !join.binding.cte &&
                  !join.binding.cteReference,
              )
              .map((join) => join.binding),
          ].map((binding) => aliasSql(compilation, binding))
        : undefined;
    const lock = compilation.renderer.rowLock({
      mode: query.locking.mode,
      of:
        reachable ??
        query.locking.of?.map((alias) =>
          aliasSql(compilation, query.bindings[alias]!),
        ),
      noWait: !!query.locking.noWait,
      skipLocked: !!query.locking.skipLocked,
    });

    fragments.push(lock);
  }

  if (!rootFirst) {
    if (!nearest || (!relaxed && !retry)) {
      return [projection, source, ...body, ...fragments].join("\n");
    }

    // A row lock stays on the inner statement; the outer one only sorts.
    // The ordering keys travel as extra columns, named like no selected
    // field. PostgreSQL trusts the inner ORDER BY, so the first key is sorted
    // as `key + 0`, an order it has to establish itself.
    const columns = query.selection.map((expression) =>
      quoteIdentifier(keyAlias(expression.outputName)),
    );
    const values = query.ordering.map(({ expression }) =>
      valueSql(compilation, expression.node, bindings),
    );
    const fields = [projection];
    const names = query.ordering.map(({ expression }, position) => {
      // A selected distance (in particular search()'s rank) can serve
      // directly as the sort key without a second copy of the vector.
      if (!position) {
        const selected = query.selection.findIndex((field) =>
          sameExpression(field.node, expression.node),
        );
        if (selected >= 0) {
          return columns[selected]!;
        }
      }
      let name = quoteIdentifier(`__symmetria_order_${position}`);

      while (columns.includes(name)) {
        name = `${name.slice(0, -1)}_"`;
      }

      fields.push(`${values[position]} AS ${name}`);
      return name;
    });
    const select = fields.join(", ");
    let inner = [select, source, ...body, ...fragments].join("\n");
    if (retry) {
      // If the index ran out or returned undefined distances, take
      // the page in exact order (NaN last).
      // LIMIT 0 keeps the fallback scan entirely idle on a full page.
      let prefix = "__symmetria_prefix";
      let ordinal = 2;
      while (inner.includes(quoteIdentifier(prefix))) {
        prefix = numberedAlias("__symmetria_prefix", ordinal++);
      }
      const name = quoteIdentifier(prefix);
      const full = `(SELECT count(*) FROM ${name} WHERE ${names[0]} < 'NaN'::float8) = ${take}`;
      const exactOrder = query.ordering.map(
        (ordering, position) =>
          `${byDistance(ordering) ? `${values[position]} + 0` : names[position]} ${ordering.direction}${ordering.nulls ? ` NULLS ${ordering.nulls}` : ""}`,
      );
      // Reuse the rendered filters and their parameters, without running
      // the index settings again in the exact branch.
      body.splice(
        whereAt,
        1,
        ...(filters.length ? [`WHERE ${filters.join(" AND ")}`] : []),
      );
      inner = [
        `WITH ${name} AS MATERIALIZED (${inner})`,
        `SELECT * FROM ${name} WHERE ${full}`,
        `UNION ALL (${select}`,
        source,
        ...body,
        `ORDER BY ${exactOrder.join(", ")}`,
        ...compilation.renderer.limitOffset(
          `CASE WHEN ${full} THEN 0 ELSE ${take} END`,
          undefined,
        ),
        ")",
      ].join("\n");
    }

    return [
      `SELECT ${columns.join(", ")}`,
      `FROM (${inner}) AS "__symmetria_nearest"`,
      `ORDER BY ${query.ordering
        .map(
          (ordering, position) =>
            `${names[position]}${position ? "" : " + 0"} ${ordering.direction}${ordering.nulls ? ` NULLS ${ordering.nulls}` : ""}`,
        )
        .join(", ")}`,
      ...compilation.renderer.limitOffset(undefined, outerOffset),
    ].join("\n");
  }

  // What reads the page from outside it, rendered before the page's own
  // column list, which names what this reads.
  if (cut) {
    cut.inside = false;
  }

  const after = [...joined(), ...lateral("outer")];

  if (orderBy) {
    after.push(orderBy);
  }

  if (cut) {
    compilation.cuts!.pop();
  }

  const carried = cut
    ? carriedColumns(compilation, cut)
    : carriedList(query.root, aliasSql(compilation, query.root)).all;
  const inner = [`SELECT ${carried}`, source, ...body, ...fragments].join("\n");

  return [
    projection,
    `FROM (${inner}) AS ${aliasSql(compilation, query.root)}`,
    ...after,
  ].join("\n");
};

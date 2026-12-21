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
  containsBinding,
  mergeBindings,
  numberedAlias,
  type SelectPlan,
  type TableBinding,
} from "../plan/types";
import {
  aliasSql,
  keyAlias,
  quoteIdentifier,
  type Bindings,
  type Compilation,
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
  return `${source ? `(${selectSql(compilation, compilation.outputSources?.get(source) ?? source, ancestors)})` : quoteIdentifier(binding.cteReference?.name ?? binding.table.sqlName)} AS ${aliasSql(compilation, binding)}`;
};

export const selectSql = (
  compilation: Compilation,
  query: SelectPlan,
  outerBindings: Bindings,
  jsonValues = false,
  jsonOutput = false,
): string => {
  // A data error found while building this query or one it embeds.
  if (query.failure) {
    throw query.failure.error;
  }

  if (
    !query.joins.length &&
    !Object.keys(outerBindings).length &&
    !compilation.aliasNames.has(query.root)
  ) {
    return renderSelect(
      compilation,
      query,
      outerBindings,
      jsonValues,
      jsonOutput,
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
      let alias = binding.alias;
      let ordinal = 2;

      while (occupied.has(alias)) {
        alias = numberedAlias(binding.alias, ordinal++);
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

const carriedLists = new WeakMap<TableBinding["table"], Map<string, string>>();

/** Every column of the root under its own name, for a page taken before its nested rows. */
const carriedColumns = (root: TableBinding, alias: string): string => {
  let lists = carriedLists.get(root.table);

  if (!lists) {
    carriedLists.set(root.table, (lists = new Map()));
  }

  let list = lists.get(alias);

  if (list === undefined) {
    list = root.table.columns
      .map(
        (column) =>
          `${alias}.${quoteIdentifier(column.sqlName)} AS ${quoteIdentifier(column.sqlName)}`,
      )
      .join(", ");

    // A table is read under a handful of aliases; generated ones stay bounded.
    if (lists.size < 64) {
      lists.set(alias, list);
    }
  }

  return list;
};

const NO_SHARED_AGGREGATES: SharedAggregates = { inner: [], outer: [] };

const renderSelect = (
  compilation: Compilation,
  plan: SelectPlan,
  outerBindings: Bindings,
  jsonValues: boolean,
  jsonOutput: boolean,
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
    !(
      retry &&
      (compilation.singleScan?.has(plan) || paginatesRootFirst(plan))
    ) &&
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
        `FROM (${renderSelect(compilation, query, outerBindings, false, false)}) AS "__symmetria_distinct"`,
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

  const aggregates = compilation.shapeOnly
    ? NO_SHARED_AGGREGATES
    : sharedAggregates(query);
  const shared = {
    inner: [] as { alias: string; query: SelectPlan }[],
    outer: [] as { alias: string; query: SelectPlan }[],
  };
  const lateral = (placement: "inner" | "outer") =>
    shared[placement].map(
      ({ alias, query: aggregate }) =>
        `LEFT JOIN LATERAL (${selectSql(compilation, aggregate, bindings)}) AS ${quoteIdentifier(alias)} ON TRUE`,
    );

  if (aggregates.inner.length || aggregates.outer.length) {
    const sharedReferences = new Map<ValueNode, string>();
    const occupied = new Set(
      Object.values(bindings).map(
        (binding) => compilation.aliasNames.get(binding) ?? binding.alias,
      ),
    );
    let position = 0;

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

  const projection = `SELECT ${query.distinct ? "DISTINCT " : ""}${projectionSql(compilation, query.selection, bindings, jsonValues, terminalJSON, jsonOutput)}`;
  if (query.rootless) {
    return projection;
  }

  const source = `FROM ${tableSql(compilation, query.root, outerBindings)}`;
  const fragments: string[] = [];

  if (query.joins.length) {
    let joinedBindings: Bindings = mergeBindings(outerBindings, {
      [query.root.alias]: query.root,
    });

    for (const join of query.joins) {
      joinedBindings = mergeBindings(joinedBindings, {
        [join.binding.alias]: join.binding,
      });
      fragments.push(
        `${join.kind} JOIN ${tableSql(compilation, join.binding)}${join.condition ? ` ON ${predicateSql(compilation, join.condition, joinedBindings)}` : ""}`,
      );
    }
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

  const orderBy = query.ordering.length
    ? `ORDER BY ${query.ordering.map((ordering) => orderingSql(compilation, ordering, bindings)).join(", ")}`
    : undefined;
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
    nearest && (relaxed || retry) && !paginatesRootFirst(query)
      ? offset
      : undefined;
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

  if (aggregates.inner.length || !paginatesRootFirst(query)) {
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

  const carried = carriedColumns(query.root, aliasSql(compilation, query.root));
  const inner = [`SELECT ${carried}`, source, ...body, ...fragments].join("\n");

  return [
    projection,
    `FROM (${inner}) AS ${aliasSql(compilation, query.root)}`,
    ...lateral("outer"),
    ...(orderBy ? [orderBy] : []),
  ].join("\n");
};

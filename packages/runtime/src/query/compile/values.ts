/**
 * Renders value expressions, operands, orderings and projections to SQL with the right codecs and casts.
 */
import { bigintCodec, numericCodec, cloneParameter } from "../codecs";
import { expressionSqlType, valueSqlType } from "../plan/metadata";
import { byDistance, exactDistance, isDistance } from "../plan/distance";
import { sameExpression } from "../plan/equivalence";
import { containsNode } from "../plan/traverse";
import { closedRawSql } from "../expressions/raw-text";
import { isFloatType } from "../expressions/functions";
import type {
  ExpressionDescription,
  SearchMode,
  ValueNode,
  WindowBoundary,
} from "../expressions";
import type { JsonRowsShape } from "./postgres/types";
import {
  containsBinding,
  sourceName,
  type OrderingDescription,
} from "../plan/types";
import {
  aliasSql,
  keyAlias,
  parameter,
  quoteIdentifier,
  readOutsidePage,
  renderContext,
  writtenOutsidePage,
  type Bindings,
  type Compilation,
} from "./state";
import {
  searchHeadlineSql,
  headlineOptionsText,
  isJsonType,
  searchRankSql,
  searchTextSql,
  searchValueType,
  searchVectorSql,
  tsquerySql,
  tsvectorSql,
} from "./postgres/search";
import { predicateSql } from "./predicates";
import { ROW_ALIAS } from "./aliases";

const BARE_PARAMETER = /^\(*\$\d+\)*$/;

/**
 * bigint and numeric values travel as text inside JSON to keep their precision,
 * by any of their names (`int8`, `DECIMAL(30,10)`) and as a customType's base.
 */
export const jsonPrecisionSql = (
  compilation: Compilation,
  expression: ExpressionDescription,
  value: string,
): string => {
  const sqlType = expressionSqlType(expression);
  // A page cursor's fingerprint keeps the casts chosen by the declared
  // spelling, the form earlier versions sent, so their cursors stay valid.
  const type = compilation.shapeOnly ? sqlType : valueSqlType(expression);
  const array =
    type.endsWith("[]") || expression.codec?.parameterCast?.endsWith("[]");
  const codec = array ? expression.codec?.element : expression.codec;
  const scalarType = compilation.shapeOnly
    ? array
      ? sqlType.slice(0, -2)
      : sqlType
    : type.endsWith("[]")
      ? type.slice(0, -2)
      : type;

  const parameter =
    (expression.node.kind === "placeholder" ||
      expression.node.kind === "parameter") &&
    sqlType !== "derived";
  const typed = (): string =>
    compilation.renderer.cast(value, {
      kind: "typed",
      type: sqlType === "enum" ? "text" : sqlType,
    });

  if (
    codec !== bigintCodec &&
    codec !== numericCodec &&
    scalarType !== "bigint" &&
    !scalarType.startsWith("numeric")
  ) {
    // Polymorphic JSON constructors cannot infer a bare placeholder's type.
    return parameter ? typed() : value;
  }

  // Preserve the array shape and NULL elements while stringifying each number.
  // A bare `$1` cast to text alone would be a text parameter and come back as
  // the text that was bound (`1e3`, ` 2.50 `, a bigint out of range), so it
  // is a value of its type first, as at the top level. A page cursor's
  // fingerprint keeps the single cast, the form earlier versions sent.
  return compilation.renderer.cast(
    parameter && !compilation.shapeOnly && BARE_PARAMETER.test(value)
      ? typed()
      : value,
    { kind: "text", array: !!array },
  );
};

/** Drivers parse both SQL NULL and the JSON document null as JS null.
 * Only the latter must be passed through a Standard Schema. Keep the JSON
 * text until decoding, and only on the way out, never in a CTE or filter. */
export const outputSql = (
  compilation: Compilation,
  expression: ExpressionDescription,
  value: string,
  jsonValues: boolean,
  output: boolean,
): string =>
  output &&
  !compilation.shapeOnly &&
  (expression.codec?.storedJson || expression.codec?.element?.storedJson)
    ? compilation.renderer.cast(value, {
        kind: "text",
        array: !!expression.codec.element,
      })
    : jsonValues
      ? jsonPrecisionSql(compilation, expression, value)
      : value;

const buildsJson = (node: ValueNode): boolean =>
  node.kind === "jsonObject" || node.kind === "jsonRows";

/**
 * How many JSON paths and array positions a compilation has rendered. Their
 * keys and positions are written into the statement's text, escaped for SQL
 * and not for the inside of a comment or quoted text, so a sql`` template
 * that holds one there is refused, as it was when every key bound a
 * parameter (see `enclosedRawSql`).
 */
const writtenPaths = new WeakMap<Compilation, number>();
/** Cached expressions whose SQL holds such a path. */
const pathEntries = new WeakSet<object>();

const pathsWritten = (compilation: Compilation): number =>
  writtenPaths.get(compilation) ?? 0;

const pathWritten = (compilation: Compilation): void => {
  writtenPaths.set(compilation, pathsWritten(compilation) + 1);
};

export const valueSql = (
  compilation: Compilation,
  node: ValueNode,
  bindings: Bindings,
  jsonOutput = false,
): string => {
  const aggregate =
    node.kind === "subquery"
      ? compilation.aggregateReferences?.get(bindings)?.get(node)
      : undefined;

  if (aggregate) {
    return aggregate;
  }

  const cache =
    node.kind !== "column" &&
    node.kind !== "parameter" &&
    node.kind !== "placeholder"
      ? compilation.expressionCaches?.get(bindings)
      : undefined;
  // Only JSON builders render differently as the statement's own output.
  const existing = cache?.find(
    (entry) =>
      sameExpression(entry.node, node) &&
      (entry.jsonOutput === jsonOutput ||
        (!compilation.shapeOnly && !containsNode(node, buildsJson))),
  );

  if (existing) {
    if (pathEntries.has(existing)) {
      pathWritten(compilation);
    }

    return existing.sql;
  }

  const paths = cache ? pathsWritten(compilation) : 0;
  const rendered = renderValue(compilation, node, bindings, jsonOutput);
  // Protect every occurrence, including references inside an expression or
  // HAVING: PostgreSQL must recognize them as the same grouping key.
  const sql =
    compilation.groupedDistances?.has(bindings) && isDistance(node)
      ? `(${rendered} + 0)`
      : rendered;

  // A bare `$1` takes its type from where it stands, so two clauses that
  // shared one could give it two types; each keeps a parameter of its own.
  if (cache && !BARE_PARAMETER.test(sql)) {
    const entry = { node, sql, jsonOutput };

    if (pathsWritten(compilation) !== paths) {
      pathEntries.add(entry);
    }

    cache.push(entry);
  }

  return sql;
};

/** Raw SQL is opaque: parenthesize it wherever an operator could bind into it. */
export const operandSql = (
  compilation: Compilation,
  node: ValueNode,
  bindings: Bindings,
): string => {
  const sql = valueSql(compilation, node, bindings);

  return node.kind === "raw" && !node.delimited ? `(${sql})` : sql;
};

/** One ORDER BY key with its direction and optional NULLS position. */
export const orderingSql = (
  compilation: Compilation,
  ordering: OrderingDescription,
  bindings: Bindings,
): string => {
  const node = ordering.expression.node;
  const sql = valueSql(compilation, node, bindings);
  const nulls = ordering.nulls;

  return `${sql} ${ordering.direction}${nulls ? ` NULLS ${nulls}` : ""}`;
};

/** A value as the text a full-text function reads; schema DDL reads it the same way. */
const searchTextOf = (node: ValueNode, sql: string): string =>
  searchTextSql(searchValueType(node), sql);

const isJsonValue = (node: ValueNode): boolean =>
  isJsonType(searchValueType(node));

/** The document side of a full-text match; multi-part documents are parenthesized before `@@`. */
export const searchVector = (
  compilation: Compilation,
  node: ValueNode,
  bindings: Bindings,
  language: string,
): string => {
  const rendered = searchVectorSql(
    searchTextOf(node, valueSql(compilation, node, bindings)),
    language,
    expressionSqlType({ node, outputName: "value" }) === "tsvector",
  );

  return node.kind === "tsvector" && node.parts.length > 1
    ? `(${rendered})`
    : rendered;
};

/**
 * The question of a rank or a headline, which PostgreSQL computes for every
 * row: a bound question is parsed once per statement, `(SELECT to_tsquery(…))`.
 * Under a generic plan, which a prepared statement may switch to from its
 * sixth run, `to_tsquery(cfg, $1)` is no constant and would be parsed again
 * for every row. A match (`@@`) keeps the call, so that a custom plan sees the
 * question when it estimates the rows. A page cursor's fingerprint keeps the
 * bare call, the form earlier versions sent, so their cursors stay valid.
 */
const rowQuerySql = (
  compilation: Compilation,
  node: ValueNode,
  bindings: Bindings,
  language: string,
  mode: SearchMode,
): string => {
  const query = tsquerySql(
    valueSql(compilation, node, bindings),
    language,
    mode,
  );

  return !compilation.shapeOnly &&
    (node.kind === "parameter" || node.kind === "placeholder")
    ? `(SELECT ${query})`
    : query;
};

/**
 * An aggregate call: its argument renders first, and a window's OVER clause,
 * if any, is added right after the call. MIN and MAX of a type
 * without them take the first element of the aggregated one-element arrays,
 * which order by the type's comparison, skipping NULL and JSON null.
 *
 * SUM and AVG of a real or a double precision are floats, and PostgreSQL's
 * cast of a float to numeric keeps 6 significant digits of a real and 15 of a
 * double precision, fewer than the float holds. Its text is the shortest
 * decimal that reads back as the same float, so the decimal is read from the
 * text. A page cursor's fingerprint keeps the plain cast, the form earlier
 * versions sent, so their cursors stay valid.
 */
const aggregateSql = (
  compilation: Compilation,
  node: Extract<ValueNode, { kind: "aggregate" }>,
  bindings: Bindings,
): ((over?: string) => string) => {
  const value = node.value ? valueSql(compilation, node.value, bindings) : "*";
  const float =
    !!node.numeric &&
    !!node.value &&
    !compilation.shapeOnly &&
    isFloatType(searchValueType(node.value));

  return (over = "") => {
    if (node.element) {
      const present =
        node.element === "json"
          ? `${value} <> 'null'::jsonb`
          : `${value} IS NOT NULL`;

      return `(${node.name}(ARRAY[${value}]) FILTER (WHERE ${present})${over})[1]`;
    }

    // PostgreSQL can implement MIN(distance) as ORDER BY distance LIMIT 1.
    // An approximate scan can find no matching row, or the wrong minimum.
    const argument =
      !compilation.shapeOnly &&
      node.name === "MIN" &&
      node.value &&
      isDistance(node.value) &&
      !compilation.groupedDistances?.has(bindings)
        ? `(${value} + 0)`
        : value;
    const aggregate = `${node.name}(${argument})${over}`;

    return node.numeric
      ? compilation.renderer.cast(
          float
            ? compilation.renderer.cast(aggregate, {
                kind: "text",
                array: false,
              })
            : aggregate,
          { kind: "numeric" },
        )
      : aggregate;
  };
};

/** A template can put a distance in MIN or a window's ORDER BY without
 * exposing either to the planner. Only a known nearest-N order may use
 * the approximate scan. Keep the original SQL for cursor shapes and DDL. */
const rawOperandSql = (
  compilation: Compilation,
  node: Extract<ValueNode, { kind: "raw" }>,
  part: ValueNode,
  bindings: Bindings,
): string => {
  const sql = operandSql(compilation, part, bindings);

  return node.template &&
    !compilation.shapeOnly &&
    !compilation.groupedDistances?.has(bindings) &&
    isDistance(part)
    ? `(${sql} + 0)`
    : sql;
};

/**
 * A sql`` template with values inside a comment or quoted text, where
 * PostgreSQL reads no parameter: such a value must bind none, and must not
 * end the comment or text early, which would leave the fragment open. A
 * JSON path or an array position is refused there too: its key is written
 * as a literal of its own, which would end the text it stands in.
 */
const enclosedRawSql = (
  compilation: Compilation,
  node: Extract<ValueNode, { kind: "raw" }>,
  bindings: Bindings,
): string =>
  closedRawSql(
    node.parts
      .map((part, position) => {
        if (typeof part === "string") {
          return part;
        }

        const bound = compilation.parameters.length;
        const paths = pathsWritten(compilation);
        const sql = rawOperandSql(compilation, node, part, bindings);

        if (
          node.enclosed!.includes(position) &&
          (compilation.parameters.length !== bound ||
            pathsWritten(compilation) !== paths)
        ) {
          throw new Error(
            "symmetria: a sql`` template interpolates a value inside a comment or quoted text, where PostgreSQL reads no parameter; move it out (a pattern is '%' || ${value} || '%')",
          );
        }

        return sql;
      })
      .join(""),
  );

const renderValue = (
  compilation: Compilation,
  node: ValueNode,
  bindings: Bindings,
  jsonOutput: boolean,
): string => {
  const { renderer } = compilation;

  switch (node.kind) {
    case "placeholder": {
      if (!compilation.placeholder) {
        throw new Error(
          `symmetria: bind parameter "${node.name}" with prepare()`,
        );
      }

      const bound = parameter(compilation, compilation.placeholder(node));

      return node.codec?.parameterCast
        ? renderer.cast(bound, {
            kind: "parameter",
            type: node.codec.parameterCast,
          })
        : bound;
    }
    case "column": {
      const { binding, column } = node.description;

      if (!containsBinding(bindings, binding)) {
        throw new Error(
          `symmetria: column "${sourceName(binding)}.${column.name}" belongs to another query scope; use a distinct alias for correlated queries`,
        );
      }

      // This is the one place a column of a source is written: a page taken
      // first hands on the columns written outside it.
      if (compilation.cuts !== undefined) {
        readOutsidePage(compilation.cuts, binding, column);
      }

      return `${aliasSql(compilation, binding)}.${quoteIdentifier(column.sqlName)}`;
    }
    case "jsonPath":
      pathWritten(compilation);

      return renderer.jsonPath(
        valueSql(compilation, node.value, bindings),
        node.path,
        { scalarType: node.scalarType },
        renderContext(compilation, bindings),
      );
    case "arrayIndex":
      pathWritten(compilation);

      return renderer.arrayIndex(
        valueSql(compilation, node.value, bindings),
        node.position,
        renderContext(compilation, bindings),
      );
    case "jsonObject":
      return renderer.jsonObject(
        node.selection.map((expression) => ({
          key: expression.outputName,
          value: outputSql(
            compilation,
            expression,
            valueSql(compilation, expression.node, bindings, jsonOutput),
            true,
            jsonOutput,
          ),
        })),
        jsonOutput,
      );
    case "parameter": {
      // A key of the path a set() writes to: written as a read of the same
      // path writes it, and counted as one, so that a sql`` template holding
      // it inside a comment or quoted text is refused.
      if (node.pathKey) {
        pathWritten(compilation);

        return renderer.pathKey(
          String(node.value),
          renderContext(compilation, bindings),
        );
      }

      const bound = parameter(compilation, cloneParameter(node.value));

      return node.cast
        ? renderer.cast(bound, { kind: "parameter", type: node.cast })
        : bound;
    }
    case "raw":
      // A page cursor's fingerprint keeps the value bare, without the
      // read-once subquery or the JSON null wrapper, the form earlier
      // versions sent, so their cursors stay valid.
      if ((node.readOnce || node.wraps) && compilation.shapeOnly) {
        return operandSql(compilation, node.parts[1] as ValueNode, bindings);
      }

      // Hand-written SQL can name tables and aliases of its own: readable
      // source names are checked against it, and so are the columns a page
      // taken first hands on.
      if (node.template) {
        compilation.readable?.wrote(node);

        if (compilation.cuts !== undefined) {
          writtenOutsidePage(compilation.cuts, node);
        }
      }

      if (node.enclosed) {
        return enclosedRawSql(compilation, node, bindings);
      }

      return node.parts
        .map((part) =>
          typeof part === "string"
            ? part
            : rawOperandSql(compilation, node, part, bindings),
        )
        .join("");
    case "condition":
      return `(${predicateSql(compilation, node.predicate, bindings)})`;
    case "binary":
      return `(${operandSql(compilation, node.left, bindings)} ${node.operator} ${operandSql(compilation, node.right, bindings)})`;
    case "aggregate":
      return aggregateSql(compilation, node, bindings)();
    case "case":
      return `(CASE ${valueSql(compilation, node.value, bindings)} ${node.branches.map((branch) => `WHEN ${valueSql(compilation, branch.when, bindings)} THEN ${valueSql(compilation, branch.then, bindings)}`).join(" ")} END)`;
    case "coalesce":
      return `COALESCE(${node.values.map((value) => valueSql(compilation, value, bindings)).join(", ")})`;
    case "tuple":
      return `(${node.values.map((value) => valueSql(compilation, value, bindings)).join(", ")})`;
    case "relativeWindow":
      return `${node.name.toUpperCase()}(${[node.value, node.offset, ...(node.fallback ? [node.fallback] : [])].map((value) => valueSql(compilation, value, bindings)).join(", ")})`;
    case "window": {
      // The expression renders first, so its parameters precede the frame's.
      const aggregate =
        node.expression.kind === "aggregate"
          ? aggregateSql(compilation, node.expression, bindings)
          : undefined;
      const expressionSQL = aggregate
        ? ""
        : valueSql(compilation, node.expression, bindings);
      const fragments: string[] = [];

      if (node.partitionBy.length) {
        const partition = node.partitionBy.map((value) => {
          const sql = valueSql(compilation, value, bindings);

          return !compilation.shapeOnly && isDistance(value)
            ? `(${sql} + 0)`
            : sql;
        });
        fragments.push(`PARTITION BY ${partition.join(", ")}`);
      }

      if (node.orderBy.length) {
        // A window sorts its input independently of the final ORDER BY.
        // Only a matching nearest-N scan (as in table.search) is widened.
        const nearest = compilation.nearestOrders?.get(bindings);
        const keys = node.orderBy.map((ordering) => {
          const exact =
            !compilation.shapeOnly &&
            byDistance(ordering) &&
            !(nearest && sameExpression(nearest, ordering.expression.node));

          return orderingSql(
            compilation,
            exact
              ? { ...ordering, expression: exactDistance(ordering.expression) }
              : ordering,
            bindings,
          );
        });

        fragments.push(`ORDER BY ${keys.join(", ")}`);
      }

      if (node.rows) {
        const boundary = (value: WindowBoundary) =>
          typeof value === "string"
            ? value.toUpperCase()
            : "preceding" in value
              ? `${parameter(compilation, value.preceding)} PRECEDING`
              : `${parameter(compilation, value.following)} FOLLOWING`;

        fragments.push(
          `ROWS BETWEEN ${boundary(node.rows[0])} AND ${boundary(node.rows[1])}`,
        );
      }

      const suffix = ` OVER (${fragments.join(" ")})`;

      // OVER follows the aggregate call, inside its numeric cast or element access.
      return aggregate ? aggregate(suffix) : `${expressionSQL}${suffix}`;
    }
    case "subquery":
      return `(${compilation.selectSql(node.query, bindings)})`;
    case "searchRank":
      return searchRankSql(
        searchVector(compilation, node.value, bindings, node.language),
        rowQuerySql(
          compilation,
          node.query,
          bindings,
          node.language,
          node.mode,
        ),
        {
          ...(node.weights ? { weights: node.weights } : {}),
          ...(node.normalization === undefined
            ? {}
            : { normalization: node.normalization }),
          coverDensity: !!node.coverDensity,
        },
      );
    case "searchHeadline": {
      const value = searchTextOf(
        node.value,
        valueSql(compilation, node.value, bindings),
      );
      const query = rowQuerySql(
        compilation,
        node.query,
        bindings,
        node.language,
        node.mode,
      );
      const options = headlineOptionsText(node.options);

      return searchHeadlineSql(
        node.language,
        value,
        query,
        options === undefined ? undefined : parameter(compilation, options),
      );
    }
    case "tsvector":
      return tsvectorSql(
        node.parts.map((part) => ({
          value: searchTextOf(
            part.value,
            valueSql(compilation, part.value, bindings),
          ),
          ...(part.weight ? { weight: part.weight } : {}),
          ...(isJsonValue(part.value) ? { isJson: true } : {}),
          isVector:
            expressionSqlType({ node: part.value, outputName: "value" }) ===
            "tsvector",
        })),
        node.language,
      );
    case "arrayLength":
      return renderer.arrayLength(
        valueSql(compilation, node.value, bindings),
        !!node.json,
      );
    case "rowCount":
      return `(SELECT COUNT(*) FROM (${compilation.selectSql(node.query, bindings)}) AS "__symmetria_count")`;
    case "jsonRows":
      return renderer.jsonRows(
        compilation.selectSql(node.query, bindings, true, jsonOutput),
        node.many,
        jsonOutput,
        compilation.reservedAliases
          ? nestedRow(node.query.selection)
          : readableRow(node.query.selection),
      );
  }
};

const QUOTED_ROW = quoteIdentifier(ROW_ALIAS);

/**
 * Nested rows under their readable alias, read as `"row".*`. Qualified, the
 * name stands for a source and nothing else, the nearest one first, which is
 * the rows themselves: no column called `row` is read in their place,
 * whichever query around them has one and whether or not the schema declares
 * it. Unqualified, PostgreSQL would look for such a column first.
 */
const WHOLE_ROW: JsonRowsShape = Object.freeze({
  alias: QUOTED_ROW,
  whole: `${QUOTED_ROW}.*`,
});

/**
 * How nested rows become JSON under readable names: whole, or field by field
 * when a key was written under a shorter alias (`keyAlias`).
 */
const readableRow = (
  selection: readonly ExpressionDescription[],
): JsonRowsShape => {
  if (!selection.some(({ outputName }) => outputName.length > 21)) {
    return WHOLE_ROW;
  }

  const columns = selection.map(({ outputName }) => keyAlias(outputName));

  return columns.every(
    (column, position) => column === selection[position]!.outputName,
  )
    ? WHOLE_ROW
    : {
        alias: QUOTED_ROW,
        fields: selection.map(({ outputName }, position) => ({
          key: outputName,
          value: `${QUOTED_ROW}.${quoteIdentifier(columns[position]!)}`,
        })),
      };
};

const RESERVED_ROW_ALIAS = "__symmetria_row";

/**
 * How nested rows become JSON under reserved names when the plain form would
 * not do: a field named like the rows' alias would stand for the row, so the
 * alias changes, and a key written under a shorter alias (`keyAlias`) is
 * rebuilt under the key.
 */
const nestedRow = (
  selection: readonly ExpressionDescription[],
): JsonRowsShape | undefined => {
  if (
    !selection.some(
      ({ outputName }) =>
        outputName.length > 21 || outputName === RESERVED_ROW_ALIAS,
    )
  ) {
    return undefined;
  }

  const columns = selection.map(({ outputName }) => keyAlias(outputName));
  let alias = RESERVED_ROW_ALIAS;

  while (columns.includes(alias)) {
    alias += "_";
  }

  const row = quoteIdentifier(alias);

  return columns.every(
    (column, position) => column === selection[position]!.outputName,
  )
    ? { alias: row }
    : {
        alias: row,
        fields: selection.map(({ outputName }, position) => ({
          key: outputName,
          value: `${row}.${quoteIdentifier(columns[position]!)}`,
        })),
      };
};

export const projectionSql = (
  compilation: Compilation,
  selection: readonly ExpressionDescription[],
  bindings: Bindings,
  jsonValues = false,
  jsonOutput = false,
  output = jsonOutput,
): string =>
  selection
    .map((expression) => {
      const value = valueSql(
        compilation,
        expression.node,
        bindings,
        jsonOutput,
      );
      const node = expression.node;
      const projected =
        !jsonValues &&
        node.kind === "placeholder" &&
        !node.codec?.parameterCast &&
        node.sqlType !== "derived"
          ? compilation.renderer.cast(value, {
              kind: "typed",
              type: node.sqlType === "enum" ? "text" : node.sqlType,
            })
          : outputSql(compilation, expression, value, jsonValues, output);

      const alias = keyAlias(expression.outputName);

      // A key could be spelled like another, longer key's alias.
      if (
        alias !== expression.outputName &&
        selection.some((other) => other.outputName === alias)
      ) {
        throw new Error(
          `symmetria: the result key "${alias}" is also the SQL alias of a longer key; rename one of them`,
        );
      }

      return `${projected} AS ${quoteIdentifier(alias)}`;
    })
    .join(", ");

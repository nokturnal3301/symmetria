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
  type SelectPlan,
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
import { unconstrained } from "./postgres/render";
import { canonicalType, isBuiltInType } from "../codecs/type-names";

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
/**
 * What the one column of a subquery meets where the subquery stands, while
 * the subquery renders: the column of `text IN (SELECT COALESCE($1, $2) …)`
 * is compared with that text as the COALESCE alone would be.
 */
const subqueryPlaces = new WeakMap<Compilation, Map<ValueNode, Beside>>();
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
  beside?: Beside,
): string => {
  const aggregate =
    node.kind === "subquery"
      ? compilation.aggregateReferences?.get(bindings)?.get(node)
      : undefined;

  if (aggregate) {
    return aggregate;
  }

  // What a COALESCE or CASE of prepared parameters is compared with or
  // written into, where that changes how its parameters are read; the one
  // column of a subquery is read as the subquery is.
  const given = beside ?? subqueryPlaces.get(compilation)?.get(node);
  const place =
    given !== undefined && readByPlace(compilation, node, given)
      ? given
      : undefined;
  const cache =
    place === undefined &&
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
  const rendered = renderValue(compilation, node, bindings, jsonOutput, place);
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
  beside?: Beside,
): string => {
  const sql = valueSql(compilation, node, bindings, false, beside);

  return node.kind === "raw" && !node.delimited ? `(${sql})` : sql;
};

/**
 * PostgreSQL's own types whose values compare differently as text: 100 is
 * not below 20, `1.0` is `1.00`, a uuid is itself in either letter case.
 */
const TYPED_WHEN_BOUND = new Set([
  "smallint",
  "integer",
  "bigint",
  "numeric",
  "double precision",
  "boolean",
  "date",
  "time",
  "timetz",
  "timestamp",
  "timestamptz",
  "interval",
  "uuid",
  "inet",
  "bytea",
]);

/**
 * The type a bound value of a declared type is written with where PostgreSQL
 * has nothing else to take its type from, without a length or scale, which
 * would cut or round the value; undefined for a type sent as it is. Text
 * types, enums and a customType() stay untyped: a length would change the
 * answer, and the name of the others cannot be cast to safely.
 */
export const typeWhenBound = (sqlType: string): string | undefined => {
  const type = unconstrained(canonicalType(sqlType));

  return TYPED_WHEN_BOUND.has(type) ? type : undefined;
};

/**
 * A parameter with no column to infer its type from. Even text needs a cast
 * for COUNT($1) and IS NULL; otherwise PostgreSQL cannot resolve the input.
 * Never name an enum or a domain here. As in projections, omit modifiers.
 */
export const standaloneSql = (
  compilation: Compilation,
  node: ValueNode,
  sql: string,
): string =>
  node.kind === "placeholder" &&
  !node.codec?.parameterCast &&
  !compilation.shapeOnly
    ? compilation.renderer.cast(sql, {
        kind: "typed",
        type: isBuiltInType(canonicalType(node.sqlType))
          ? node.sqlType
          : "text",
      })
    : sql;

/**
 * The numbers in the order PostgreSQL widens them: each holds every value of
 * the ones before it (a real and a double precision nearly so).
 */
const NUMBER_RANK: Readonly<Record<string, number>> = {
  smallint: 1,
  integer: 2,
  bigint: 3,
  numeric: 4,
  real: 5,
  "double precision": 6,
};

/**
 * What a value meets where it stands: the values it is returned `among`
 * (the others of a COALESCE, the results of a CASE, the arguments of a
 * function) and the values it is compared with or written into (`against`:
 * the other side of a comparison, an IN list, the column of an assignment).
 */
export type Beside = {
  readonly among?: readonly ValueNode[] | undefined;
  readonly against?: readonly ValueNode[] | undefined;
  /** A cast the library writes follows the value and says what it is. */
  readonly cast?: boolean | undefined;
};

/** A bound value or another parameter, which says nothing of its own type. */
const saysNothing = (node: ValueNode): boolean =>
  node.kind === "placeholder" ||
  (node.kind === "parameter" && node.cast === undefined);

const namedType = (node: ValueNode): string =>
  unconstrained(
    canonicalType(expressionSqlType({ node, outputName: "value" })),
  );

/**
 * Whether a prepared parameter declared as `type` keeps that type beside
 * `sibling`. A bound value and another parameter say nothing of their own.
 * A value it is returned among must be of exactly its type: PostgreSQL gives
 * a COALESCE the widest type of its values, so a double precision parameter
 * beside a bigint or numeric column would round the column's own values, and
 * an integer one would refuse a fraction the column takes. A value it is
 * compared with may be another kind of number (a bigint searched for in a
 * list of integer columns). Beside anything else the parameter stays bare
 * and PostgreSQL reads it as the sibling: a uuid, an address or a date
 * declared for a value that meets a text column or a JSON path is that text,
 * as it always was, not the type's own spelling of it (`10.0.0.1/32`, a
 * uuid in lowercase), and `COALESCE(text, $1::numeric)` would not run.
 */
const readsAs = (type: string, sibling: ValueNode, exact: boolean): boolean => {
  if (saysNothing(sibling)) {
    return true;
  }

  const other = namedType(sibling);

  return (
    other === type || (!exact && type in NUMBER_RANK && other in NUMBER_RANK)
  );
};

/** The type a prepared parameter is written with, when it can be. */
const declaredType = (
  compilation: Compilation,
  node: ValueNode,
): string | undefined =>
  node.kind !== "placeholder" ||
  compilation.shapeOnly ||
  node.codec?.parameterCast
    ? undefined
    : typeWhenBound(node.sqlType);

const keepsType = (type: string, node: ValueNode, beside: Beside): boolean =>
  !beside.cast &&
  !beside.among?.some(
    (sibling) => sibling !== node && !readsAs(type, sibling, true),
  ) &&
  !beside.against?.some(
    (sibling) => sibling !== node && !readsAs(type, sibling, false),
  );

/**
 * An argument of a function the library writes, a value of COALESCE or CASE,
 * the value an IN list is searched for. A prepared parameter there is
 * written with its declared type, as a literal in the same place is: bare,
 * PostgreSQL takes its type from the neighbour (a parameter beside a literal
 * was "unknown + unknown", `date_trunc(unknown, unknown)` was not unique,
 * `COALESCE($1, $2)` was a text). Only where each value `beside` it reads as
 * that type (see `readsAs`). Beside a column in a comparison it stays bare,
 * and the column says what it is. A parameter with a cast of its own
 * (`$1::text::real`) keeps that, and a page cursor's shape keeps the operand
 * bare, the form earlier versions sent.
 */
export const declaredOperandSql = (
  compilation: Compilation,
  node: ValueNode,
  bindings: Bindings,
  beside: Beside = {},
): string =>
  declared(
    compilation,
    node,
    operandSql(compilation, node, bindings, beside),
    beside,
  );

/** The same for a value that stands between commas or keywords, where raw SQL needs no parentheses. */
const declaredValueSql = (
  compilation: Compilation,
  node: ValueNode,
  bindings: Bindings,
  beside: Beside,
): string =>
  declared(
    compilation,
    node,
    valueSql(compilation, node, bindings, false, beside),
    beside,
  );

const declared = (
  compilation: Compilation,
  node: ValueNode,
  sql: string,
  beside: Beside,
): string => {
  const type = declaredType(compilation, node);

  return type === undefined || !keepsType(type, node, beside)
    ? sql
    : `${sql}::${type}`;
};

/**
 * An operand of arithmetic. Bare, a prepared parameter is read as the other
 * operand: a bigint beside an integer column was out of range, and a number
 * of days beside a date was "operator is not unique". So it is written with
 * its declared type, except where that is a number no wider than the other
 * operand's: there PostgreSQL's reading holds every value of the declared
 * type, and the declared one would only narrow it (`smallint * $1::smallint`
 * overflows where `smallint * $1` did not for a driver that sends an
 * integer; `double + $1::integer` refuses a fraction).
 */
const arithmeticOperandSql = (
  compilation: Compilation,
  node: ValueNode,
  other: ValueNode,
  bindings: Bindings,
): string => {
  const sql = operandSql(compilation, node, bindings);
  const type = declaredType(compilation, node);

  if (type === undefined) {
    return sql;
  }

  const rank = NUMBER_RANK[type];
  const beside = saysNothing(other) ? undefined : NUMBER_RANK[namedType(other)];

  return rank !== undefined && beside !== undefined && rank <= beside
    ? sql
    : `${sql}::${type}`;
};

/**
 * The values of a COALESCE and the results of a CASE, at any depth: what
 * the expression gives back, which is what it is compared with or written
 * into as a whole.
 */
const givenBack = (node: ValueNode): readonly ValueNode[] =>
  node.kind === "coalesce"
    ? node.values
    : node.kind === "case"
      ? node.branches.map((branch) => branch.then)
      : [];

/** The one column a subquery gives, when it gives one. */
const onlyColumn = (query: SelectPlan): ValueNode | undefined =>
  query.selection.length === 1 ? query.selection[0]!.node : undefined;

/**
 * Renders a subquery whose one column is read beside what the subquery is
 * compared with or written into.
 */
export const subqueryBeside = (
  compilation: Compilation,
  query: SelectPlan,
  beside: Beside | undefined,
  render: () => string,
): string => {
  const column = onlyColumn(query);

  if (beside === undefined || column === undefined) {
    return render();
  }

  const places = subqueryPlaces.get(compilation) ?? new Map();

  subqueryPlaces.set(compilation, places);
  places.set(column, beside);

  try {
    return render();
  } finally {
    places.delete(column);
  }
};

/**
 * Whether what stands outside a COALESCE or CASE leaves one of its prepared
 * parameters bare that would be typed by the expression alone: a COALESCE
 * of integer parameters compared with a text column is that text, as a bare
 * parameter there is. Only then is the expression rendered for its place;
 * otherwise it renders as it does anywhere, and is shared with the other
 * clauses that hold it.
 */
const readByPlace = (
  compilation: Compilation,
  node: ValueNode,
  beside: Beside,
): boolean => {
  if (node.kind === "subquery") {
    const column = onlyColumn(node.query);

    return column !== undefined && readByPlace(compilation, column, beside);
  }

  const values = givenBack(node);

  if (
    !values.length ||
    (!beside.cast && !beside.among?.length && !beside.against?.length)
  ) {
    return false;
  }

  const within: Beside = {
    among: [...values, ...(beside.among ?? [])],
    against: beside.against,
    cast: beside.cast,
  };

  return values.some((value) => {
    const type = declaredType(compilation, value);

    return type === undefined
      ? readByPlace(compilation, value, within)
      : keepsType(type, value, { among: values }) &&
          !keepsType(type, value, within);
  });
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
  const value = node.value
    ? standaloneSql(
        compilation,
        node.value,
        valueSql(compilation, node.value, bindings),
      )
    : "*";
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
  // A hand-written template says what its values are in its own SQL, and so
  // does the library where a cast follows the value (`$1::interval`,
  // `($1)::text`). In any other function it writes (date_trunc, div), a
  // prepared parameter is read as the type it was declared with, unless
  // another argument is of another type (`replace(text, $1, $2)`,
  // `nullif(bigint, $1)`, which gives the first argument back).
  // Under such a cast a COALESCE of parameters stays bare as well: an
  // address read as text (`(COALESCE($1, $2))::text`) is the text given.
  const next = node.parts[node.parts.indexOf(part) + 1];
  const sql = node.template
    ? operandSql(compilation, part, bindings)
    : typeof next === "string" && /^\)*::/.test(next)
      ? operandSql(compilation, part, bindings, { cast: true })
      : declaredOperandSql(compilation, part, bindings, {
          among: node.parts.filter(
            (other): other is ValueNode => typeof other !== "string",
          ),
        });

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
  place: Beside | undefined,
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
      return `(${arithmeticOperandSql(compilation, node.left, node.right, bindings)} ${node.operator} ${arithmeticOperandSql(compilation, node.right, node.left, bindings)})`;
    case "aggregate":
      return aggregateSql(compilation, node, bindings)();
    // The value a CASE looks at and the results it gives, and the values of
    // a COALESCE: a prepared parameter there has its declared type, where
    // the other results or values are of that type too, and where what the
    // expression itself is compared with or written into (`place`) reads as
    // it. A WHEN is compared with the value and takes its type from it.
    case "case": {
      const whens = node.branches.map((branch) => branch.when);
      const results: Beside = {
        among: [
          ...node.branches.map((branch) => branch.then),
          ...(place?.among ?? []),
        ],
        against: place?.against,
        cast: place?.cast,
      };

      return `(CASE ${declaredValueSql(compilation, node.value, bindings, { against: whens })} ${node.branches.map((branch) => `WHEN ${valueSql(compilation, branch.when, bindings)} THEN ${declaredValueSql(compilation, branch.then, bindings, results)}`).join(" ")} END)`;
    }
    case "coalesce": {
      const values: Beside = {
        among: [...node.values, ...(place?.among ?? [])],
        against: place?.against,
        cast: place?.cast,
      };

      return `COALESCE(${node.values.map((value) => declaredValueSql(compilation, value, bindings, values)).join(", ")})`;
    }
    case "tuple":
      return `(${node.values.map((value) => valueSql(compilation, value, bindings)).join(", ")})`;
    case "relativeWindow": {
      // LAG and LEAD infer one type for the value and its default. Without
      // a typed argument both can become text (including the string "false").
      const value = standaloneSql(
        compilation,
        node.value,
        valueSql(compilation, node.value, bindings),
      );
      const offset = valueSql(compilation, node.offset, bindings);
      const fallback = node.fallback
        ? `, ${valueSql(compilation, node.fallback, bindings)}`
        : "";
      return `${node.name.toUpperCase()}(${value}, ${offset}${fallback})`;
    }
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
      return `(${subqueryBeside(compilation, node.query, place, () => compilation.selectSql(node.query, bindings))})`;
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

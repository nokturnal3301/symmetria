/**
 * Renders predicate nodes (comparisons, IN lists, JSON checks, subqueries) to SQL.
 */
import { expressionSqlType } from "../plan/metadata";
import { tsquerySql } from "./postgres/search";
import { unconstrained } from "./postgres/render";
import { canonicalType, isBuiltInType } from "../codecs/type-names";
import {
  bareJsonOperand,
  jsonNullAnswer,
  negatable,
  negatedJsonOperand,
} from "../expressions/core";
import type {
  PredicateDescription,
  ScopePredicate,
  ValueNode,
} from "../expressions";
import type { SelectPlan } from "../plan/types";
import {
  parameter,
  renderContext,
  type Bindings,
  type Compilation,
} from "./state";
import {
  declaredOperandSql,
  subqueryBeside,
  jsonPrecisionSql,
  operandSql,
  searchVector,
  standaloneSql,
  typeWhenBound,
  valueSql,
} from "./values";
import { ReadableNames } from "./aliases";

const sqlTypeOf = (node: ValueNode): string =>
  expressionSqlType({ node, outputName: "value" });

/** Lists longer than this bind as a single PostgreSQL array parameter. */
const LARGE_LIST_THRESHOLD = 1000;

/** Types whose values bind as they are, written out as the array's type. */
const PLAIN_LIST_TYPE =
  /^(?:smallint|integer|bigint|text|uuid|boolean|timestamptz|date|(?:numeric|varchar|character varying)(?:\(\d+(?:,\s*\d+)?\))?)$/;

/**
 * How a list longer than 1,000 values binds as one array parameter, or
 * undefined to keep `IN ($1, …)`: the plain types above cast the array to
 * their type (without a length or scale, which would cut or round the
 * values); values bound with a cast (`$n::text::jsonb`, real, a vector) cast
 * the array the same way (`$1::text[]::jsonb[]`); any other type, such as an
 * enum, a timestamp or inet, leaves the array untyped, so PostgreSQL takes
 * its type from the compared value as it does for each `$n` of an IN list.
 */
const largeListType = (
  description: Extract<PredicateDescription, { kind: "membership" }>,
): { readonly cast?: string; readonly type?: string } | undefined => {
  if (
    !Array.isArray(description.values) ||
    description.values.length <= LARGE_LIST_THRESHOLD
  ) {
    return undefined;
  }

  const first = description.values[0] as ValueNode;
  const cast = first.kind === "parameter" ? first.cast : undefined;

  if (
    cast?.endsWith("]") ||
    !description.values.every(
      (value: ValueNode) =>
        value.kind === "parameter" &&
        value.cast === cast &&
        !Array.isArray(value.value),
    )
  ) {
    return undefined;
  }

  if (cast) {
    return { cast };
  }

  const type = sqlTypeOf(description.value);

  return PLAIN_LIST_TYPE.test(type) ? { type } : {};
};

/**
 * The type to write on every operand of a comparison of bound values alone
 * (a prepared parameter with a literal or with another parameter), or
 * undefined to write them as they are. With no column or expression beside
 * them PostgreSQL has nothing to take their type from and compares them as
 * text. The type is that of the first operand that declares one, without a
 * length or scale, which would cut or round the values. Text types, enums
 * and a customType() stay untyped: a length would change the answer, and the
 * name of the others cannot be cast to safely. A page cursor's shape keeps
 * the operands bare, the form earlier versions sent.
 */
const boundComparisonType = (
  compilation: Compilation,
  operands: readonly ValueNode[],
): string | undefined =>
  compilation.shapeOnly ? undefined : boundValuesType(operands);

/**
 * That type for the statement that is sent (not a page cursor's shape): the
 * check that a write's filter holds for every row reads the comparison as
 * PostgreSQL will.
 */
export const boundValuesType = (
  operands: readonly ValueNode[],
): string | undefined => {
  let declared: string | undefined;

  for (const operand of operands) {
    if (operand.kind !== "placeholder" && operand.kind !== "parameter") {
      return undefined;
    }

    declared ??= operand.sqlType;
  }

  return declared === undefined ? undefined : typeWhenBound(declared);
};

/**
 * An operand of such a comparison with its type; one bound with a cast of
 * its own (`$1::text::real`) keeps that.
 */
const typedOperand = (
  node: ValueNode,
  sql: string,
  type: string | undefined,
): string =>
  type === undefined ||
  (node.kind === "placeholder" ? node.codec?.parameterCast : false) ||
  (node.kind === "parameter" ? node.cast : false)
    ? sql
    : `${sql}::${type}`;

/** The operators that compare two values of one type. */
const COMPARES_VALUES = new Set([
  "=",
  "<>",
  ">",
  ">=",
  "<",
  "<=",
  "IS DISTINCT FROM",
  "IS NOT DISTINCT FROM",
]);

/** Stands for a $scope() filter in a shape-only compilation; never executed. */
const SCOPE_MARKER = "<$scope>";

/**
 * A $scope() filter renders like any predicate, and the compilation records
 * where it landed: its SQL, parameter range, bindings and aliases, so each
 * execution can render the callback's current result in its place. Expression
 * caches stay out of it, so no other clause reuses its parameters.
 */
const scopeSql = (
  compilation: Compilation,
  description: ScopePredicate,
  bindings: Bindings,
): string => {
  if (compilation.shapeOnly) {
    return SCOPE_MARKER;
  }

  const current =
    compilation.scopeValues?.get(description) ?? description.predicate;
  const caches = compilation.expressionCaches;
  const aliases = new Map(compilation.aliasNames);
  const names = compilation.readable;
  const from = names?.asked ?? 0;
  const start = compilation.parameters.length;
  compilation.expressionCaches = undefined;

  try {
    const sql = predicateSql(compilation, current, bindings);
    (compilation.scopes ??= []).push({
      description,
      bindings,
      aliases,
      // Only a compilation of the statement gives names; a filter rendered
      // again takes them.
      names: names instanceof ReadableNames ? names : undefined,
      from,
      to: names?.asked ?? 0,
      start,
      end: compilation.parameters.length,
      sql,
    });

    return sql;
  } finally {
    compilation.expressionCaches = caches;
  }
};

/**
 * A comparison of a jsonb column read bare, which its btree index and a
 * partial index declared with the same condition serve, written so that JSON
 * null answers NULL, as `NULLIF(column, 'null'::jsonb)` would, in every
 * context (below a raw NOT, in a selected boolean). `answer` is what the bare
 * comparison answers for JSON null, when that is known. In a filter,
 * PostgreSQL drops the constant NULL parts, and the comparison stays one
 * condition of the filter (`"meta" > $1 AND "meta" <> 'null'::jsonb`).
 */
const bareJsonSql = (
  comparison: string,
  operand: string,
  answer: boolean | undefined,
): string => {
  // NULL for JSON null, else TRUE: ANDed, it turns a TRUE for JSON null into NULL.
  const present = `(${operand} <> 'null'::jsonb OR NULL)`;
  // NULL for JSON null, else FALSE: ORed, it turns a FALSE for JSON null into NULL.
  const nulled = `(${operand} = 'null'::jsonb AND NULL)`;

  return answer === true
    ? `(${comparison} AND ${present})`
    : answer === false
      ? `(${comparison} OR ${nulled})`
      : `((${comparison} OR ${nulled}) AND ${present})`;
};

/** The comparisons a btree index on the compared expression serves by order. */
const ORDERS = new Set([">", ">=", "<", "<="]);

/**
 * The jsonb path inside the `NULLIF(path, 'null'::jsonb)` that `above()`,
 * `atLeast()`, `below()` and `atMost()` compare (as `compare` builds it: not
 * a sql`` template, and no wrapper of a NOT NULL column), or undefined. An
 * index declared on the path (`index(meta.path("points"))`) holds the path
 * itself, so no index serves a comparison of the NULLIF(): the statement
 * compares the path bare, with JSON null left out beside it (`bareJsonSql`),
 * and answers what the NULLIF() form answers for every row. A page cursor's
 * shape and schema DDL keep the NULLIF(), the form earlier versions wrote.
 */
const guardedJsonPath = (node: ValueNode): ValueNode | undefined => {
  if (
    node.kind !== "raw" ||
    node.template ||
    node.wraps ||
    node.enclosed ||
    node.parts.length !== 3 ||
    node.parts[0] !== "NULLIF(" ||
    node.parts[2] !== ", 'null'::jsonb)"
  ) {
    return undefined;
  }

  const path = node.parts[1] as ValueNode;

  return path.kind === "jsonPath" && sqlTypeOf(path) === "jsonb"
    ? path
    : undefined;
};

/**
 * What the bare comparison of such a path answers for JSON null, when the
 * other side is a JSON literal; a value the codec refused stands in as NULL
 * and has no answer, like a value known only when the query runs.
 */
const pathNullAnswer = (
  operator: string,
  right: ValueNode,
): boolean | undefined =>
  right.kind === "parameter" && right.cast === "jsonb"
    ? jsonNullAnswer(operator, right)
    : undefined;

export const predicateSql = (
  compilation: Compilation,
  description: PredicateDescription,
  bindings: Bindings,
): string => {
  const { renderer } = compilation;

  switch (description.kind) {
    case "group":
      if (!description.predicates.length) {
        return description.operator === "AND" ? "TRUE" : "FALSE";
      }

      return `(${description.predicates.map((child) => predicateSql(compilation, child, bindings)).join(` ${description.operator} `)})`;
    case "scope":
      return scopeSql(compilation, description, bindings);
    case "not": {
      const negated = `NOT (${predicateSql(compilation, description.predicate, bindings)})`;
      // `=`, `in()`, `between` and `contains()` answer FALSE for JSON null,
      // which NOT turns into TRUE. The negation of the same predicate with
      // JSON null read as SQL NULL (as isNot() and notIn() read it) only
      // narrows the plain one, so both together are exactly that negation,
      // and the plain one stays as written, as a CHECK or a partial index
      // declares it, for the planner to match. A cursor's shape keeps the
      // plain form alone. Where the strict form differs in one jsonb operand
      // only, a type check of that operand stands for it.
      if (compilation.shapeOnly) {
        return negated;
      }

      const operand = negatedJsonOperand(description.predicate);

      if (operand) {
        return `(${negated} AND (jsonb_typeof(${operandSql(compilation, operand, bindings)}) <> 'null' OR NULL))`;
      }

      const strict = negatable(description.predicate);

      return strict === description.predicate
        ? negated
        : `(${negated} AND NOT (${predicateSql(compilation, strict, bindings)}))`;
    }
    case "notTrue":
      return `(${predicateSql(compilation, description.predicate, bindings)}) IS NOT TRUE`;
    case "nullCheck": {
      const { value } = description;
      const operand = operandSql(compilation, value, bindings);
      const typed = standaloneSql(compilation, value, operand);

      return `${typed} IS ${description.negated ? "NOT " : ""}NULL`;
    }
    case "comparison": {
      const { operator } = description;
      const nullable =
        description.nullableParameter &&
        description.right.kind === "placeholder";
      // A jsonb path ordered against a value is read bare in a statement,
      // which the index declared on the path serves.
      const path =
        !description.bareJson && !compilation.shapeOnly && ORDERS.has(operator)
          ? guardedJsonPath(description.left)
          : undefined;
      // A jsonb column or path compared bare, which its indexes serve,
      // reads JSON null as NULL as its NULLIF() would; a cursor's shape
      // keeps the comparison alone, the form earlier versions sent.
      // A COALESCE or CASE of prepared parameters is read beside the other
      // side, as a bare parameter there is: beside a text column it is that
      // text, whatever type its parameters declare.
      const left = operandSql(
        compilation,
        path ??
          (description.bareJson
            ? bareJsonOperand(description.left)
            : description.left),
        bindings,
        { against: [description.right] },
      );
      const right = operandSql(compilation, description.right, bindings, {
        against: [description.left],
      });
      const bound = COMPARES_VALUES.has(operator)
        ? boundComparisonType(compilation, [
            description.left,
            description.right,
          ])
        : undefined;
      // `=` and `@>` are TRUE for JSON null only against JSON null, and stay so.
      const comparison = path
        ? bareJsonSql(
            `${left} ${operator} ${right}`,
            left,
            pathNullAnswer(operator, description.right),
          )
        : description.bareJson && !compilation.shapeOnly
          ? bareJsonSql(
              `${left} ${operator} ${right}`,
              left,
              operator === "=" || operator === "@>"
                ? false
                : jsonNullAnswer(operator, description.right),
            )
          : `${typedOperand(description.left, left, bound)} ${operator} ${typedOperand(description.right, right, bound)}`;

      if (!nullable || description.right.kind !== "placeholder") {
        return comparison;
      }

      const type = sqlTypeOf(description.left);
      const declared = type === "derived" ? description.right.sqlType : type;
      const builtIn = isBuiltInType(canonicalType(declared));
      const check = description.nullCheck;
      // The null check of a bound value reads the parameter it is: a second
      // parameter, used nowhere else, would have no type for PostgreSQL to
      // find ("could not determine data type of parameter"). In the CASE form
      // it stands before the comparison that gives the parameter its type,
      // so there it is written with the type the other side is checked in.
      const isNull =
        bound !== undefined
          ? `${typedOperand(description.left, left, bound)} IS NULL`
          : !compilation.shapeOnly &&
              check?.kind === "nullCheck" &&
              !check.negated &&
              check.value === description.left &&
              (description.left.kind === "placeholder" ||
                description.left.kind === "parameter")
            ? `${builtIn ? renderer.cast(left, { kind: "typed", type: declared }) : left} IS NULL`
            : check
              ? predicateSql(compilation, check, bindings)
              : `${left} IS NULL`;
      const whenNull = operator === "<>" ? `NOT (${isNull})` : isNull;

      // The parameter takes the type of its first use. PostgreSQL's own
      // types are named, without a modifier (casts drop it). Any other type
      // (an enum, a domain, an extension's citext) is not named, not even by
      // a customType()'s `base`: a domain's own type would round or check the
      // value before it is compared (an `amount` over numeric(30,10)), and
      // text for citext compares case-sensitively. The comparison comes
      // first, so PostgreSQL takes the parameter's type from the operator,
      // as for a literal: a domain's base type without its modifier, citext
      // itself. As in the CASE form, each branch is FALSE, never NULL, where
      // the other one applies, so not() of it stays exact: bound to null it is
      // the null check alone, and a NULL row never matches a value under = or
      // <>.
      if (!builtIn) {
        return `((${comparison} AND ${right} IS NOT NULL) OR (${right} IS NULL AND ${whenNull}))`;
      }

      const checked = renderer.cast(right, { kind: "typed", type: declared });

      return `(CASE WHEN ${checked} IS NULL THEN ${whenNull} ELSE ${comparison} END)`;
    }
    case "between": {
      const compared = [
        description.value,
        description.lower,
        description.upper,
      ];
      const beside = (node: ValueNode) => ({
        against: compared.filter((other) => other !== node),
      });
      const operand = (node: ValueNode) =>
        operandSql(compilation, node, bindings, beside(node));

      const value = operandSql(
        compilation,
        description.bareJson
          ? bareJsonOperand(description.value)
          : description.value,
        bindings,
        beside(description.value),
      );
      const bound = boundComparisonType(compilation, [
        description.value,
        description.lower,
        description.upper,
      ]);
      const between = `${typedOperand(description.value, value, bound)} BETWEEN ${typedOperand(description.lower, operand(description.lower), bound)} AND ${typedOperand(description.upper, operand(description.upper), bound)}`;

      if (!description.bareJson || compilation.shapeOnly) {
        return between;
      }

      const from = jsonNullAnswer(">=", description.lower);
      const to = jsonNullAnswer("<=", description.upper);

      return bareJsonSql(
        between,
        value,
        from === false || to === false ? false : from && to ? true : undefined,
      );
    }
    case "has": {
      if (description.json) {
        const value = operandSql(compilation, description.value, bindings);
        const element = operandSql(compilation, description.element, bindings);
        const expression = { node: description.element, outputName: "value" };

        return renderer.jsonHas(
          value,
          element,
          {
            overlap: !!description.overlap,
            encoded:
              description.element.kind === "parameter" ||
              description.element.kind === "placeholder",
            elementArray: expressionSqlType(expression).endsWith("[]"),
            operand: jsonPrecisionSql(compilation, expression, element),
          },
          renderContext(compilation, bindings),
        );
      }

      const element = operandSql(compilation, description.element, bindings);
      const value = operandSql(compilation, description.value, bindings);

      return renderer.arrayHas(value, element);
    }
    case "search":
      return renderer.search(
        searchVector(
          compilation,
          description.value,
          bindings,
          description.language,
        ),
        tsquerySql(
          valueSql(compilation, description.query, bindings),
          description.language,
          description.mode,
        ),
      );
    case "exists":
      return `${description.negated ? "NOT " : ""}EXISTS (${compilation.selectSql(description.query, bindings)})`;
    case "membership": {
      if (Array.isArray(description.values) && !description.values.length) {
        return description.negated ? "TRUE" : "FALSE";
      }

      const bound = Array.isArray(description.values)
        ? boundComparisonType(compilation, [
            description.value,
            ...description.values,
          ])
        : undefined;
      // Searched for in a list of bound values alone, the value takes the
      // list's type. In any other list (a column among the values, a query),
      // a prepared parameter is written with its own where the list is of
      // that kind: bare, PostgreSQL would read a bigint as the integer
      // column of the list. Beside a text column or a JSON path it stays
      // bare and is compared as that text.
      const listed: readonly ValueNode[] = Array.isArray(description.values)
        ? description.values
        : [{ kind: "subquery", query: description.values }];
      const left =
        bound === undefined
          ? declaredOperandSql(compilation, description.value, bindings, {
              against: listed,
            })
          : typedOperand(
              description.value,
              operandSql(compilation, description.value, bindings),
              bound,
            );
      // An IN list of a jsonb column or path is FALSE for JSON null, as `=`.
      const bareMembership = (membership: string) =>
        description.bareJson && !compilation.shapeOnly
          ? bareJsonSql(membership, left, false)
          : membership;
      const listType = largeListType(description);
      // A page cursor's fingerprint keeps the list as earlier versions bound
      // it, one parameter per value unless the type is a plain one, so their
      // cursors stay valid.
      const arrayType =
        listType && (listType.type || !compilation.shapeOnly)
          ? listType
          : undefined;

      if (arrayType) {
        const values = (description.values as readonly ValueNode[]).map(
          (value) => (value as Extract<ValueNode, { kind: "parameter" }>).value,
        );
        const bound = parameter(compilation, values);
        const array = arrayType.cast
          ? `${bound}::text[]::${unconstrained(arrayType.cast)}[]`
          : arrayType.type
            ? renderer.cast(bound, {
                kind: "typed",
                type: `${arrayType.type}[]`,
              })
            : bound;

        return bareMembership(
          `${left} ${description.negated ? "<> ALL" : "= ANY"}(${array})`,
        );
      }

      const operand = Array.isArray(description.values)
        ? description.values
            .map((value) =>
              typedOperand(
                value,
                operandSql(compilation, value, bindings, {
                  against: [description.value],
                }),
                bound,
              ),
            )
            .join(", ")
        : subqueryBeside(
            compilation,
            description.values as SelectPlan,
            { against: [description.value] },
            () =>
              compilation.selectSql(description.values as SelectPlan, bindings),
          );

      return bareMembership(
        `${left} ${description.negated ? "NOT " : ""}IN (${operand})`,
      );
    }
  }
};

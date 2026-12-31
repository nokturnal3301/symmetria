/**
 * The current time and date as expressions, and a date or a timestamp moved
 * by an interval.
 */
import { freeze } from "../plan/freeze";
import { truncations, zonedTruncations } from "../plan/marks";
import { codecFor, type RuntimeCodec } from "../codecs";
import { canonicalType } from "../codecs/type-names";
import { valueSqlType } from "../plan/metadata";
import { containsNode } from "../plan/traverse";
import {
  COLUMN_EXPRESSION,
  type ExpressionDescription,
  type SelectedColumn,
  type ValueNode,
} from "./nodes";
import type { DateTraits, QueryColumn } from "./column-types";
import { createExpression, readColumn } from "./core";
import { describedValue } from "./text";

/** The nodes of now() and today(): values that change from one statement to the next. */
const clocks = new WeakSet<ValueNode>();

const clock = (sql: string, sqlType: string): ValueNode => {
  const node: ValueNode = freeze({
    kind: "raw",
    parts: freeze([sql]),
    sqlType,
    composed: true,
    delimited: true,
  });

  clocks.add(node);

  return node;
};

const constant = <Value, Name extends string, Traits>(
  sql: string,
  sqlType: string,
  outputName: Name,
): QueryColumn<Value, Name, Traits> =>
  Object.freeze(
    createExpression<Value, Name, Traits>({
      outputName,
      node: clock(sql, sqlType),
      codec: codecFor(sqlType)!,
    }),
  );

/**
 * Whether a node is now() or today(). An index holds what its expressions
 * and its condition answered when a row was written, so PostgreSQL refuses
 * the time there; a CHECK and a query read it each time.
 */
export const readsClock = (node: ValueNode): boolean => clocks.has(node);

let currentTime: QueryColumn<Date, "now"> | undefined;
let currentDate: QueryColumn<string, "today", DateTraits> | undefined;

/**
 * PostgreSQL's `now()`: the time the current transaction started (the
 * statement's own start outside a transaction), as a `timestamptz`. It does
 * not move while a transaction runs.
 *
 * @example
 * db.posts({ where: ({ createdAt }, { now }) => createdAt.above(now().minus("7 days")) });
 */
export const now = (): QueryColumn<Date, "now"> =>
  (currentTime ??= constant<Date, "now", {}>("now()", "timestamptz", "now"));

/**
 * PostgreSQL's `CURRENT_DATE`: today's date in the session's time zone, as a
 * `date` (`"2026-12-22"`).
 *
 * @example
 * db.posts({ where: ({ day }, { today }) => day.below(today()) }); // => "posts"."day" < CURRENT_DATE
 */
export const today = (): QueryColumn<string, "today", DateTraits> =>
  (currentDate ??= constant<string, "today", DateTraits>(
    "CURRENT_DATE",
    "date",
    "today",
  ));

/** Marks a `date_trunc(unit, value)` node, whose `value` is `parts[1]`. */
export const truncation = (node: ValueNode): ValueNode => {
  truncations.add(node);

  return node;
};

/** Marks a `date_trunc(unit, value, zone)` node. */
export const zonedTruncation = (node: ValueNode): ValueNode => {
  zonedTruncations.add(node);

  return node;
};

let utcTime: ValueNode | undefined;

/** The node of `now()`, once a query has read it. */
const timeNode = (): ValueNode | undefined =>
  currentTime && readColumn(currentTime).node;

/** Whether a value is `now()` or is computed from it. */
const readsNow = (node: ValueNode): boolean => {
  const time = timeNode();

  return time !== undefined && containsNode(node, (part) => part === time);
};

const isExpression = (value: unknown): value is SelectedColumn =>
  !!value && typeof value === "object" && COLUMN_EXPRESSION in value;

/** `now()`, which is a moment and can be sent as the UTC time. */
const CLOCK = 1;
/** A `timestamp` without time zone: a column, or an expression of that type. */
const PLAIN = 2;
/**
 * A moment of its own, which a session's time zone converts beside a
 * `timestamp`: a `timestamptz` column or expression, a date, and anything
 * whose type is not known to be a `timestamp`, hand-written SQL included.
 */
const ZONED = 4;

/** A `timestamp` without time zone, with or without a precision. */
const PLAIN_TIMESTAMP = /^timestamp(?:\(\d\))?$/;
/** A `timestamptz`, with or without a precision. */
const ZONED_TIMESTAMP = /^timestamptz(?:\(\d\))?$/;

/** A node that is taken whole, by the type it has. */
const typed = (node: ValueNode, codec: RuntimeCodec | undefined): number =>
  PLAIN_TIMESTAMP.test(
    valueSqlType({ node, outputName: "value", ...(codec ? { codec } : {}) }),
  )
    ? PLAIN
    : ZONED;

/** A timestamp of either type moved by an interval, as `moved()` builds it. */
const moves = (node: Extract<ValueNode, { kind: "binary" }>): boolean =>
  (node.operator === "+" || node.operator === "-") &&
  node.sqlType !== undefined &&
  /^timestamp(?:tz)?$/.test(node.sqlType);

/**
 * What the time a node computes is made of: `CLOCK`, `PLAIN` and `ZONED`
 * together. It follows the values a result is chosen from or computed of
 * (the operand an interval moves, the values of a COALESCE, a CASE, a
 * `lag()` and its fallback, MIN and MAX, a zone-less `dateTrunc()`); every
 * other node counts by its type, so SQL written by hand is not looked into.
 * A bound value has no type of its own and takes the one it stands beside.
 */
const timeParts = (node: ValueNode, codec?: RuntimeCodec): number => {
  switch (node.kind) {
    case "parameter":
    case "placeholder":
      return 0;
    case "column": {
      // A customType's base tells its type; own keys only, as a column
      // may be named like a member of Object.
      const { binding, column } = node.description;

      return typed(
        node,
        Object.hasOwn(binding.codecs, column.name)
          ? binding.codecs[column.name]
          : undefined,
      );
    }
    case "binary":
      return moves(node) ? timeParts(node.left) : ZONED;
    case "coalesce":
      return node.values.reduce((parts, value) => parts | timeParts(value), 0);
    case "case":
      return node.branches.reduce(
        (parts, branch) => parts | timeParts(branch.then),
        0,
      );
    case "relativeWindow":
      return (
        timeParts(node.value) | (node.fallback ? timeParts(node.fallback) : 0)
      );
    case "window":
      return timeParts(node.expression);
    case "aggregate":
      return (node.name === "MIN" || node.name === "MAX") && node.value
        ? timeParts(node.value)
        : ZONED;
    case "raw":
      if (node === timeNode()) {
        return CLOCK;
      }

      if (truncations.has(node)) {
        return timeParts(node.parts[1] as ValueNode);
      }

      return typed(node, codec);
    // Every other kind is one value of its own type.
    default:
      return typed(node, codec);
  }
};

/**
 * The same expression with each `now()` it is made of as the UTC time, a
 * `timestamp`: `timezone('UTC', now())`, the function behind
 * `now() AT TIME ZONE 'UTC'`. Only the `now()` leaves change, in the places
 * `timeParts()` follows, so an interval is added and a day is cut in UTC:
 * `date_trunc('day', timezone('UTC', now()))` is the day a `timestamp`
 * column's `date_trunc()` gives. The node itself when it reads no `now()`.
 */
const inUtc = (node: ValueNode): ValueNode => {
  switch (node.kind) {
    case "binary": {
      if (!moves(node)) {
        return node;
      }

      const left = inUtc(node.left);

      return left === node.left
        ? node
        : freeze({ ...node, left, sqlType: "timestamp" });
    }
    case "coalesce": {
      const values = node.values.map(inUtc);

      return values.every((value, index) => value === node.values[index])
        ? node
        : freeze({ ...node, values: freeze(values) });
    }
    case "case": {
      const branches = node.branches.map((branch) => {
        const then = inUtc(branch.then);

        return then === branch.then ? branch : freeze({ ...branch, then });
      });

      return branches.every((branch, index) => branch === node.branches[index])
        ? node
        : freeze({ ...node, branches: freeze(branches) });
    }
    case "relativeWindow": {
      const value = inUtc(node.value);
      const fallback = node.fallback && inUtc(node.fallback);

      return value === node.value && fallback === node.fallback
        ? node
        : freeze({ ...node, value, ...(fallback ? { fallback } : {}) });
    }
    case "window": {
      const expression = inUtc(node.expression);

      return expression === node.expression
        ? node
        : freeze({ ...node, expression });
    }
    case "aggregate": {
      if ((node.name !== "MIN" && node.name !== "MAX") || !node.value) {
        return node;
      }

      const value = inUtc(node.value);

      return value === node.value ? node : freeze({ ...node, value });
    }
    case "raw": {
      if (node === timeNode()) {
        return (utcTime ??= clock("timezone('UTC', now())", "timestamp"));
      }

      if (!truncations.has(node)) {
        return node;
      }

      const value = inUtc(node.parts[1] as ValueNode);

      return value === node.parts[1]
        ? node
        : truncation(
            freeze({
              ...node,
              parts: freeze(node.parts.with(1, value)),
              sqlType: "timestamp",
            }),
          );
    }
    default:
      return node;
  }
};

/**
 * Whether what two sides are made of is a comparison of `timestamp` values
 * once `now()` is the UTC time: `now()` is among them, a `timestamp` without
 * time zone is, and nothing else that a session's time zone converts.
 */
const meets = (parts: number): boolean =>
  (parts & CLOCK) !== 0 && (parts & PLAIN) !== 0 && (parts & ZONED) === 0;

/** An expression whose `now()` is the UTC time: a `timestamp`, as its codec is then. */
const utcExpression = (
  expression: ExpressionDescription,
): ExpressionDescription => {
  const node = inUtc(expression.node);

  if (node === expression.node) {
    return expression;
  }

  return /^timestamptz/.test(valueSqlType(expression))
    ? { ...expression, node, codec: codecFor("timestamp")! }
    : { ...expression, node };
};

/** How `now()` is sent where a subject is compared with values. */
export type TimeMeeting = {
  /** The subject, its `now()` as the UTC time when a value asks for it. */
  readonly subject: ExpressionDescription;
  /** For each value, whether its `now()` is the UTC time. */
  readonly utc: readonly boolean[];
};

/**
 * How `now()` is sent in a comparison of `subject` with `values`.
 *
 * A `timestamp` column holds UTC, and PostgreSQL converts `now()`, a
 * `timestamptz`, to the session's time zone beside it: under
 * `America/New_York`, `"at" < now()` compares with a time five hours back.
 * So where `now()`, or an expression made of it, meets a `timestamp` without
 * time zone, its `now()` is sent as the UTC time, the value a bound
 * `new Date()` has. The decision is made here, where the two sides meet, and
 * for each value on its own; an expression that meets a `timestamptz`, or
 * nothing at all (a selected field, an ordering), is sent as it was written.
 *
 * `undefined`: every side as written. `"apart"`: the subject is `now()` and
 * meets a `timestamp` in one value and a `timestamptz` in another, so each
 * value is compared on its own (`a >= x AND a <= y` for a BETWEEN).
 */
export const timeMeeting = (
  subject: ExpressionDescription,
  values: readonly unknown[],
): TimeMeeting | "apart" | undefined => {
  if (!currentTime) {
    return undefined;
  }

  if (
    !readsNow(subject.node) &&
    !values.some(
      (value) => isExpression(value) && readsNow(readColumn(value).node),
    )
  ) {
    return undefined;
  }

  const own = timeParts(subject.node, subject.codec);
  let converted = false;
  let kept = false;
  const utc = values.map((value) => {
    const other = isExpression(value) ? readColumn(value) : undefined;
    const parts = own | (other ? timeParts(other.node, other.codec) : 0);

    if (parts & ZONED) {
      kept = true;

      return false;
    }

    converted ||= meets(parts);

    return meets(parts);
  });

  if (!converted) {
    return undefined;
  }

  // The subject reads no now(): each value is sent as its own side asks.
  if (!(own & CLOCK)) {
    return { subject, utc };
  }

  // One subject cannot be the UTC time for one value and a moment for another.
  if (kept) {
    return "apart";
  }

  // Beside the UTC time, a value that is now() alone is the UTC time too.
  return { subject: utcExpression(subject), utc: values.map(() => true) };
};

/** A value of a comparison whose `now()` is the UTC time; undefined for a value that is bound. */
export const utcValue = (value: unknown): ValueNode | undefined =>
  isExpression(value) ? inUtc(readColumn(value).node) : undefined;

/**
 * A value converted between the two timestamp types at UTC:
 * `timezone('UTC', value)`, the function behind `AT TIME ZONE 'UTC'`. Of a
 * `timestamptz` it gives the UTC time as a `timestamp`, and a `timestamp` it
 * reads as the UTC time, which is what such a column holds.
 *
 * It `wraps` its operand: a page cursor's fingerprint and schema DDL render
 * the operand alone, the form earlier versions sent, so the cursors they
 * issued stay valid and a CHECK or an index condition that compares the two
 * types does not change and needs no migration.
 */
const atUtc = (node: ValueNode, sqlType: "timestamp" | "timestamptz") =>
  freeze({
    kind: "raw",
    parts: freeze(["timezone('UTC', ", node, ")"]),
    sqlType,
    composed: true,
    delimited: true,
    wraps: true,
  }) satisfies ValueNode;

type Moment = "timestamp" | "timestamptz";

const momentOf = (type: string): Moment | undefined =>
  PLAIN_TIMESTAMP.test(type)
    ? "timestamp"
    : ZONED_TIMESTAMP.test(type)
      ? "timestamptz"
      : undefined;

/**
 * A projected value, an aggregate argument or what an interval moves or
 * `dateTrunc()` cuts. A prepared parameter there carries its declared type;
 * alone beside a column it is bare and takes the column's.
 */
const operand = (node: ValueNode): Moment | undefined =>
  node.kind === "placeholder"
    ? node.codec?.parameterCast
      ? undefined
      : momentOf(canonicalType(node.sqlType))
    : certain(node);

/** The projection has already evaluated now() as a moment. It can no
 * longer be rewritten inside the subquery by the outer comparison. */
const projectedMoment = (node: ValueNode): Moment | undefined =>
  operand(node) ??
  (currentTime && timeParts(node) === CLOCK ? "timestamptz" : undefined);

/** The one type all of the values have for certain; a bound value takes the type it stands beside. */
const agreed = (nodes: readonly ValueNode[]): Moment | undefined => {
  let found: Moment | undefined;
  let declared: Moment | undefined;
  let mixed = false;

  for (const node of nodes) {
    if (node.kind === "placeholder") {
      const type = operand(node);
      mixed ||= !type || (!!declared && declared !== type);
      declared ??= type;
      continue;
    }

    if (node.kind === "parameter") {
      continue;
    }

    const type = certain(node);

    if (type === undefined || (found !== undefined && found !== type)) {
      return undefined;
    }

    found = type;
  }

  // A column decides the type even beside a parameter of another kind.
  // With only parameters and literals, the parameters supply it instead.
  return found ?? (mixed ? undefined : declared);
};

/**
 * Whether a node is a `timestamp` or a `timestamptz` for certain, as a
 * moment that does not depend on the session's time zone: a column of a
 * table, and what is chosen from or computed of such columns alone (one
 * moved by an interval, a COALESCE, a CASE, a `lag()`, MIN and MAX of one
 * type, a column of a CTE or a query that is one of these). A `dateTrunc()`
 * counts when it cuts a `timestamp`, or names its own zone. Undefined for
 * everything else, which is sent as it is:
 *
 * - `dateTrunc()` of a `timestamptz` or of a `date` without a zone: its
 *   result is the start of a day in the session's zone, a moment PostgreSQL
 *   chose by that zone already;
 * - values of both types together, whose result has the type of the first
 *   only by PostgreSQL's rules;
 * - `now()`, which has its own rule (see `timeMeeting`);
 * - SQL written by hand, and every other expression.
 */
const certain = (node: ValueNode): Moment | undefined => {
  switch (node.kind) {
    case "column": {
      const { binding, column } = node.description;
      const source = binding.projection?.[column.name];

      if (source) {
        return projectedMoment(source.node);
      }

      // A customType's base tells its type; own keys only, as a column
      // may be named like a member of Object.
      const own = Object.hasOwn(binding.codecs, column.name)
        ? binding.codecs[column.name]
        : undefined;
      const type = valueSqlType({
        node,
        outputName: "value",
        ...(own ? { codec: own } : {}),
      });

      return momentOf(type);
    }
    case "binary":
      return moves(node) ? operand(node.left) : undefined;
    case "arrayIndex":
      return momentOf(canonicalType(node.elementType));
    case "coalesce":
      return agreed(node.values);
    case "case":
      return agreed(node.branches.map((branch) => branch.then));
    case "relativeWindow":
      return agreed([node.value, ...(node.fallback ? [node.fallback] : [])]);
    case "window":
      return certain(node.expression);
    case "aggregate":
      return (node.name === "MIN" || node.name === "MAX") && node.value
        ? operand(node.value)
        : undefined;
    case "subquery": {
      const [selected] = node.query.selection;

      return selected ? projectedMoment(selected.node) : undefined;
    }
    case "raw":
      if (zonedTruncations.has(node)) {
        return "timestamptz";
      }

      return truncations.has(node) &&
        operand(node.parts[1] as ValueNode) === "timestamp"
        ? "timestamp"
        : undefined;
    default:
      return undefined;
  }
};

/**
 * For IN (SELECT …), convert the single outer operand, not the projection:
 * changing a selected expression can invalidate DISTINCT with ORDER BY or
 * change which rows a limited query returns. The subquery's column has its
 * projected type, even when it is a prepared parameter.
 */
export const utcForMembership = (
  subject: ValueNode,
  selected: ValueNode,
): ValueNode => {
  const target = projectedMoment(selected);
  if (!target) {
    return subject;
  }

  if (
    target === "timestamp" &&
    readsNow(subject) &&
    meets(PLAIN | timeParts(subject))
  ) {
    return inUtc(subject);
  }

  const source = certain(subject);
  return source && source !== target ? atUtc(subject, target) : subject;
};

/**
 * A value of one timestamp type beside a subject of the other, converted at
 * UTC to the subject's type; undefined for every other pair.
 *
 * A `timestamp` column holds UTC. PostgreSQL compares it with a `timestamptz`
 * by reading it in the session's time zone: under `America/New_York` the same
 * moment stored in both columns is not equal to itself. So the value, on
 * whichever side the subject leaves it, is converted at UTC, and the subject
 * stays as written, for an index on it. Only where each side is known to be
 * of one of the two types: an expression of both, hand-written SQL, a date
 * and a bound value are sent as they are, and `now()` has its own rule
 * (see `timeMeeting`).
 */
export const utcBeside = (
  subject: ExpressionDescription,
  value: unknown,
): ValueNode | undefined => {
  if (!isExpression(value)) {
    return undefined;
  }

  const other = readColumn(value);
  const own = certain(subject.node);
  const its = certain(other.node);

  return own !== undefined && its !== undefined && own !== its
    ? atUtc(other.node, own)
    : undefined;
};

/**
 * A value written into a column, when it is an expression made of `now()`
 * and the column is a `timestamp` without time zone: its `now()` as the UTC
 * time, which is what the column holds. Undefined for a value that is
 * written as it is: into a `timestamptz` column, or with a `timestamptz` of
 * its own inside.
 */
export const timeWritten = (
  value: unknown,
  column: { readonly sqlType: string },
  codec: RuntimeCodec | undefined,
): ValueNode | undefined => {
  if (!isExpression(value)) {
    return undefined;
  }

  const written = readColumn(value);
  const type = codec?.base ?? canonicalType(column.sqlType);
  const parts = timeParts(written.node, written.codec);

  if (currentTime && readsNow(written.node)) {
    return PLAIN_TIMESTAMP.test(type) && meets(PLAIN | parts)
      ? inUtc(written.node)
      : undefined;
  }

  // A `timestamptz` written into a `timestamp` column, or the other way:
  // converted at UTC, not in the session's time zone.
  const target = momentOf(type);
  const source = certain(written.node);

  return target !== undefined && source !== undefined && source !== target
    ? atUtc(written.node, target)
    : undefined;
};

/** The type a value has when it is a date or a timestamp: what an interval moves. */
export const movedType = (
  description: ExpressionDescription,
): "timestamptz" | "timestamp" | "date" | undefined =>
  /^(timestamptz|timestamp|date)(?:\(\d\))?$/.exec(
    valueSqlType(description),
  )?.[1] as "timestamptz" | "timestamp" | "date" | undefined;

/** The interval a date or timestamp is moved by: PostgreSQL's interval text, or an interval column, expression or parameter. */
const intervalNode = (method: string, value: unknown): ValueNode => {
  if (typeof value === "string" && value.trim()) {
    return freeze({ kind: "parameter", value, cast: "interval" });
  }

  if (value && typeof value === "object" && COLUMN_EXPRESSION in value) {
    const interval = readColumn(value as SelectedColumn);
    const sqlType = valueSqlType(interval);

    if (/^interval(?:\(|\s|$)/.test(sqlType) || sqlType === "derived") {
      // A bare `$1` after a date could be a number of days, an interval or
      // a time of day, so a prepared interval says which it is.
      return interval.node.kind === "placeholder"
        ? freeze({
            kind: "raw",
            parts: freeze([interval.node, "::interval"]),
            sqlType: "interval",
            composed: true,
            delimited: true,
          })
        : interval.node;
    }

    throw new Error(
      `symmetria: ${method}() of a date or timestamp takes an interval, and ${describedValue(interval)} is ${sqlType}`,
    );
  }

  throw new Error(
    `symmetria: ${method}() of a date or timestamp takes an interval as text, such as "7 days" or "1 month"${typeof value === "number" ? `; write "${value} days" for days` : ""}`,
  );
};

/**
 * `value + interval` or `value - interval`. A timestamp keeps its type. A
 * date stays a date: PostgreSQL adds an interval to a date as a timestamp, so
 * the result is cast back, which drops a time of day (`"36 hours"` after a
 * date is the next day).
 */
export const moved = (
  description: ExpressionDescription,
  type: "timestamptz" | "timestamp" | "date",
  operator: "+" | "-",
  value: unknown,
): QueryColumn<unknown, string> => {
  const method = operator === "+" ? "plus" : "minus";
  const shifted: ValueNode = freeze({
    kind: "binary",
    left: description.node,
    operator,
    right: intervalNode(method, value),
    sqlType: type === "date" ? "timestamp" : type,
  });

  return createExpression({
    outputName: description.outputName,
    node:
      type === "date"
        ? freeze({
            kind: "raw",
            parts: freeze([shifted, "::date"]),
            sqlType: "date",
            composed: true,
            delimited: true,
          })
        : shifted,
    codec: codecFor(type)!,
  });
};

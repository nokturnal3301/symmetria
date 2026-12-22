/**
 * The current time and date as expressions, and a date or a timestamp moved
 * by an interval.
 */
import { freeze } from "../plan/freeze";
import { codecFor } from "../codecs";
import { valueSqlType } from "../plan/metadata";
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

const constant = <Value, Name extends string, Traits>(
  sql: string,
  sqlType: string,
  outputName: Name,
): QueryColumn<Value, Name, Traits> => {
  const node: ValueNode = freeze({
    kind: "raw",
    parts: freeze([sql]),
    sqlType,
    composed: true,
    delimited: true,
  });

  clocks.add(node);

  return Object.freeze(
    createExpression<Value, Name, Traits>({
      outputName,
      node,
      codec: codecFor(sqlType)!,
    }),
  );
};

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

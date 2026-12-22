import { ARRAY_DIMENSIONS, createRowDecoder } from "../codecs";
import { throwDataErrors } from "../codecs/deferred";
import { canonicalType } from "../codecs/type-names";
import { compileShape, executePlan, quoteIdentifier } from "../compile";
import type {
  ExpressionDescription,
  PredicateDescription,
  ValueNode,
} from "../expressions";
import type {
  OrderingDescription,
  QueryExecutor,
  SelectPlan,
  TableBinding,
} from "../plan/types";
import { derivedBinding } from "../plan/derived";
import { exactDistanceOrder } from "../plan/distance";
import { freeze } from "../plan/freeze";
import { conjuncts } from "../plan/joined-rows";
import { rebindPlan } from "../plan/occurrence";
import { postgresRenderer } from "../compile/postgres/render";
import { expressionSqlType, valueSqlType } from "../plan/metadata";
import { childNodes, containsNode } from "../plan/traverse";
import { compareDecimals, exactTextParts } from "../write/nested-input";
import { sha256Hex } from "../../hash";
import { primaryKeyColumns, type ColumnSnapshot } from "../../schema/assembly";

/** What a cursor needs to know about each ORDER BY position. */
type CursorColumn = {
  /** Only a real column can be part of the primary key. */
  readonly name?: string;
  readonly sqlType: string;
  readonly notNull: boolean;
  readonly unique: boolean;
};

/** True when the expression reads root columns only: it can be re-evaluated per row by the cursor predicate. */
const rootExpression = (node: ValueNode, root: TableBinding): boolean => {
  switch (node.kind) {
    case "column":
      return node.description.binding === root;
    case "parameter":
    case "placeholder":
    case "case":
    case "coalesce":
    case "tuple":
    case "binary":
    case "raw":
    case "jsonPath":
    case "arrayIndex":
    case "arrayLength":
      return childNodes(node).every((child) => rootExpression(child, root));
    // An allow-list: any other kind is not known to be a per-row expression.
    default:
      return false;
  }
};

const opaqueSQL = (node: ValueNode): boolean =>
  node.kind === "raw" && !node.composed;

/** A plan that asks for no row lock, by its type: a lock cannot be passed on by a spread. */
type UnlockedPlan = Omit<SelectPlan, "locking"> & { readonly locking?: never };

/**
 * Apply keyset predicates after windows have seen the complete filtered input.
 * The plan is selected twice, as the derived table and as the page read from
 * it, so it arrives without a row lock: a lock copied to both levels would
 * take every filtered row, not the page.
 */
const windowPagePlan = (plan: UnlockedPlan): SelectPlan => {
  const occupied = new Set(
    plan.selection.map((expression) => expression.outputName),
  );
  const keys = plan.ordering.map((ordering, position) => {
    let name = `__symmetria_order_${position}`;

    while (occupied.has(name)) {
      name += "_";
    }

    occupied.add(name);

    return { ...ordering.expression, outputName: name };
  });
  const root = derivedBinding(
    { ...plan, selection: [...plan.selection, ...keys], ordering: [] },
    "__symmetria_page",
  );

  const column = (name: string): ValueNode => ({
    kind: "column",
    description: {
      binding: root,
      column: root.table.columns.find((column) => column.name === name)!,
    },
  });

  return {
    ...plan,
    root,
    bindings: { [root.alias]: root },
    predicates: [],
    selection: plan.selection.map((expression) => ({
      ...expression,
      node: column(expression.outputName),
    })),
    ordering: plan.ordering.map((ordering, position) => ({
      ...ordering,
      expression: {
        ...ordering.expression,
        node: column(keys[position]!.outputName),
      },
    })),
  };
};

declare const CURSOR_RESULT: unique symbol;

const fingerprints = new WeakMap<SelectPlan, string>();

/** A zone offset as PostgreSQL reads it: `+05`, `+0530`, `+05:30`, `+05:30:15` or `Z`. */
const ZONE = String.raw`(Z|[+-]\d{2}(?::?\d{2}|:\d{2}:\d{2})?)?`;
const TIMESTAMP = new RegExp(
  String.raw`^(\d{4,7})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?${ZONE})?( BC)?$`,
);
const TIME = new RegExp(
  String.raw`^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?${ZONE}$`,
);
const NUMBER = /^-?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d{1,6}))?$/i;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DAY_MICROSECONDS = 86_400_000_000;

/** Whether an integer fits a signed type of that many bits. */
const fits = (value: bigint, bits: bigint): boolean =>
  value >= -(1n << (bits - 1n)) && value < 1n << (bits - 1n);

/** Whether PostgreSQL reads the offset: it takes up to 15:59:59 either way. */
const zoneSeconds = (zone: string): number | undefined => {
  const [hours = 0, minutes = 0, seconds = 0] = (
    zone.match(/\d{2}/g) ?? []
  ).map(Number);

  return hours <= 15 && minutes <= 59 && seconds <= 59
    ? (zone.startsWith("-") ? -1 : 1) * ((hours * 60 + minutes) * 60 + seconds)
    : undefined;
};

/**
 * Microseconds into the day. PostgreSQL reads a leap second (`:60`) and
 * `24:00:00`, and nothing past the end of the day.
 */
const dayMicroseconds = (
  hour: string,
  minute: string,
  second: string,
  fraction = "",
): number | undefined => {
  const microseconds =
    ((Number(hour) * 60 + Number(minute)) * 60 + Number(second)) * 1_000_000 +
    Number(fraction.padEnd(6, "0"));

  return Number(minute) <= 59 &&
    Number(second) <= 60 &&
    microseconds <= DAY_MICROSECONDS
    ? microseconds
    : undefined;
};

/** Days from 1970-01-01 to a date of the Gregorian calendar extended backward; year 0 is 1 BC. */
const dayNumber = (year: number, month: number, day: number): number => {
  const shifted = month <= 2 ? year - 1 : year;
  const era = Math.floor(shifted / 400);
  const yearOfEra = shifted - era * 400;
  const dayOfYear =
    Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;

  return (
    era * 146_097 +
    yearOfEra * 365 +
    Math.floor(yearOfEra / 4) -
    Math.floor(yearOfEra / 100) +
    dayOfYear -
    719_468
  );
};

// What PostgreSQL stores: dates from 4714-11-24 BC to 5874897-12-31,
// timestamps from the same first day to the end of 294276.
const FIRST_DAY = dayNumber(-4713, 11, 24);
const DATE_END = dayNumber(5_874_898, 1, 1);
const TIMESTAMP_END = dayNumber(294_277, 1, 1);

/**
 * A date or timestamp in ISO form, as PostgreSQL prints it: a real calendar
 * day (there is no year 0000, and `BC` years have their own leap days), a
 * time and a zone offset it reads, and a moment the type can hold.
 */
const dateTimeMatches = (
  type: "date" | "timestamp" | "timestamptz" | undefined,
  value: string,
): boolean => {
  if (value === "infinity" || value === "-infinity") {
    return true;
  }

  const parts = TIMESTAMP.exec(value);

  if (!parts) {
    return false;
  }

  const year = parts[9] ? 1 - Number(parts[1]) : Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const time =
    parts[4] === undefined
      ? 0
      : dayMicroseconds(parts[4], parts[5]!, parts[6]!, parts[7]);
  const offset = parts[8] === undefined ? 0 : zoneSeconds(parts[8]);

  if (
    Number(parts[1]) === 0 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > MONTH_DAYS[month - 1]! + (month === 2 && leap ? 1 : 0) ||
    time === undefined ||
    offset === undefined
  ) {
    return false;
  }

  const days = dayNumber(year, month, day);

  if (type === "date") {
    return days >= FIRST_DAY && days < DATE_END;
  }

  // The widest of the three types, a day either way for a zone offset.
  if (type === undefined) {
    return days >= FIRST_DAY - 1 && days <= DATE_END;
  }

  // A timestamp with time zone is held to its moment in UTC; printed without
  // an offset it is read in the session's zone, a day either way at most.
  const zoned = type === "timestamptz";
  const moment =
    days +
    Math.floor((time - (zoned ? offset * 1_000_000 : 0)) / DAY_MICROSECONDS);
  const slack = zoned && parts[8] === undefined ? 1 : 0;

  return moment >= FIRST_DAY - slack && moment < TIMESTAMP_END + slack;
};

/** A time of day as PostgreSQL prints it, `HH:MM:SS[.ffffff]` with an offset for `timetz`. */
const timeMatches = (value: string): boolean => {
  const parts = TIME.exec(value);

  return (
    !!parts &&
    dayMicroseconds(parts[1]!, parts[2]!, parts[3]!, parts[4]) !== undefined &&
    (parts[5] === undefined || zoneSeconds(parts[5]) !== undefined)
  );
};

// Earlier cursors used the session's IntervalStyle, so accept all four forms:
// `1 year 2 mons -3 days +04:05:06.789` (postgres),
// `@ 1 year 2 mons 3 days 4 hours 5 mins 6.789 secs ago` (postgres_verbose),
// `P1Y2M3DT4H5M6.789S` (iso_8601) and `1-2`, `-3 4:05:06`, `+1-2 -3 +4:05:06`
// (sql_standard). A value is matched after a leading space, so that every
// part of the first form starts with one.
const INTERVAL_FORMS = [
  /^(?: (?<Y>[+-]?\d{1,10}) years?)?(?: (?<M>[+-]?\d{1,2}) mons?)?(?: (?<D>[+-]?\d{1,10}) days?)?(?: (?<t>[+-]?)(?<h>\d{2,10}):(?<m>\d\d):(?<s>\d\d)(?:\.(?<f>\d{1,6}))?)?$/,
  /^ @(?= -?\d)(?: (?<Y>-?\d{1,10}) years?)?(?: (?<M>-?\d{1,2}) mons?)?(?: (?<D>-?\d{1,10}) days?)?(?: (?<h>-?\d{1,10}) hours?)?(?: (?<m>-?\d{1,2}) mins?)?(?: (?<s>-?\d{1,2})(?:\.(?<f>\d{1,6}))? secs?)?(?<ago> ago)?$/,
  /^ P(?=T?-?\d)(?:(?<Y>-?\d{1,10})Y)?(?:(?<M>-?\d{1,2})M)?(?:(?<D>-?\d{1,10})D)?(?:T(?=-?\d)(?:(?<h>-?\d{1,10})H)?(?:(?<m>-?\d{1,2})M)?(?:(?<s>-?\d{1,2})(?:\.(?<f>\d{1,6}))?S)?)?$/,
  /^ (?<all>-?)(?<Y>\d{1,10})-(?<M>\d{1,2})$/,
  /^ (?<all>-?)(?:(?<D>\d{1,10}) )?(?<h>\d{1,10}):(?<m>\d\d):(?<s>\d\d)(?:\.(?<f>\d{1,6}))?$/,
  /^ (?<y>[+-])(?<Y>\d{1,10})-(?<M>\d{1,2}) (?<D>[+-]\d{1,10}) (?<t>[+-])(?<h>\d{1,10}):(?<m>\d\d):(?<s>\d\d)(?:\.(?<f>\d{1,6}))?$/,
];

/**
 * An interval in a form PostgreSQL prints, with fields it can store: the
 * months and the days in 32 bits each, the time in 64 bits of microseconds.
 */
const intervalMatches = (value: string): boolean => {
  // Printed so by PostgreSQL 17 and later.
  if (value === "infinity" || value === "-infinity") {
    return true;
  }

  // A zero interval: `@ 0` in postgres_verbose, `0` in sql_standard.
  if (value === "@ 0" || value === "0") {
    return true;
  }

  for (const form of INTERVAL_FORMS) {
    const fields = form.exec(` ${value}`)?.groups;

    if (!fields) {
      continue;
    }

    const count = (text: string | undefined) => BigInt(text ?? 0);
    const magnitude = (text: string | undefined) =>
      count(text?.replace(/^[+-]/, ""));
    const sign = (text: string | undefined) =>
      text?.startsWith("-") ? -1n : 1n;
    // `ago` and the one sign of a sql_standard value turn every field.
    const all = fields.all === "-" || fields.ago ? -1n : 1n;
    const months =
      all * sign(fields.y) * (count(fields.Y) * 12n + count(fields.M));
    const days = all * count(fields.D);
    // A fraction belongs to the seconds written before it, `-0.5` included.
    const microseconds =
      all *
      sign(fields.t) *
      ((count(fields.h) * 60n + count(fields.m)) * 60_000_000n +
        count(fields.s) * 1_000_000n +
        sign(fields.s) * count(fields.f?.padEnd(6, "0")));

    return (
      magnitude(fields.M) <= 11n &&
      magnitude(fields.m) <= 59n &&
      magnitude(fields.s) <= 59n &&
      fits(months, 32n) &&
      fits(days, 32n) &&
      fits(microseconds, 64n)
    );
  }

  return false;
};

/**
 * A number in decimal or exponent form that the type can hold. `numeric`
 * keeps up to 131072 digits before the decimal point and 16383 after it; a
 * float is refused by PostgreSQL when it overflows, or underflows to zero.
 */
const numberMatches = (
  type: "numeric" | "real" | "double precision",
  value: string,
): boolean => {
  if (/^(?:NaN|-?Infinity)$/i.test(value)) {
    return true;
  }

  const parts = NUMBER.exec(value);

  if (!parts) {
    return false;
  }

  const whole = parts[1] ?? "";
  const fraction = parts[2] ?? parts[3] ?? "";
  const exponent = Number(parts[4] ?? 0);
  const first = (whole + fraction).search(/[1-9]/);

  if (type === "numeric") {
    return (
      fraction.length - exponent <= 16_383 &&
      (first < 0 || whole.length - 1 - first + exponent <= 131_071)
    );
  }

  const number = type === "real" ? Math.fround(Number(value)) : Number(value);

  return Number.isFinite(number) && (number !== 0 || first < 0);
};

const INTEGER_TYPES: ReadonlySet<string> = new Set([
  "smallint",
  "integer",
  "bigint",
]);

/**
 * Cursor values are text renderings of the ordering columns; reject ones
 * PostgreSQL could not cast back, so a damaged or forged cursor is an invalid
 * cursor and not a database error. Every value PostgreSQL prints for a stored
 * value passes, also when the database's column is wider than the declared
 * one (an `int` already migrated to `bigint` while this process still runs
 * the old schema) or an ORDER BY expression's type is only the caller's word
 * for its SQL: a value is held to the widest type of its family, any integer
 * to bigint, a float to double precision, a date or timestamp to the widest
 * range of the three.
 */
const cursorValueMatches = (column: CursorColumn, value: string): boolean => {
  // PostgreSQL text holds no NUL character.
  if (value.includes("\0")) {
    return false;
  }

  const type = canonicalType(column.sqlType);

  // An array's text form; PostgreSQL checks its elements when it casts.
  if (type.endsWith("[]")) {
    return (
      (value.startsWith("{") || ARRAY_DIMENSIONS.test(value)) &&
      value.endsWith("}")
    );
  }

  // An enum label is PostgreSQL's to judge: the database may be a migration
  // ahead of this process and hold a label its schema does not list yet.

  if (INTEGER_TYPES.has(type)) {
    return /^-?\d{1,19}$/.test(value) && fits(BigInt(value), 64n);
  }

  if (/^numeric(?:\(|$)/.test(type)) {
    return numberMatches("numeric", value);
  }

  if (type === "real" || type === "double precision") {
    return numberMatches("double precision", value);
  }

  if (/^(?:timestamptz|timestamp|date)(?:\(|$)/.test(type)) {
    return dateTimeMatches(undefined, value);
  }

  if (/^(?:time|timetz)(?:\(|$)/.test(type)) {
    return timeMatches(value);
  }

  if (type === "interval") {
    return intervalMatches(value);
  }

  if (type === "uuid") {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    );
  }

  if (type === "boolean") {
    return /^(?:t|f|true|false|0|1)$/.test(value);
  }

  return true;
};

export type PageCursor<Row> = string & { readonly [CURSOR_RESULT]: Row };
export type Page<Row> = {
  items: Row[];
  /** Cursor of the last item when rows follow it; `null` on the last page. */
  nextCursor: PageCursor<Row> | null;
  /** Cursor of the first item when rows precede it; `null` on the first page. */
  previousCursor: PageCursor<Row> | null;
};
export type PageOptions<Row> = {
  size: number;
  /** Rows after this cursor, in the declared order. */
  after?: PageCursor<Row> | null | undefined;
  /** Rows before this cursor, still returned in the declared order. */
  before?: PageCursor<Row> | null | undefined;
};

/** The reverse of an ORDER BY entry; an implicit NULLS placement is made explicit first so it flips too. */
const reversed = (ordering: OrderingDescription): OrderingDescription => {
  const nulls =
    ordering.nulls ?? postgresRenderer.nullsDefault(ordering.direction);

  return {
    ...ordering,
    direction: ordering.direction === "ASC" ? "DESC" : "ASC",
    nulls: nulls === "FIRST" ? "LAST" : "FIRST",
  };
};

/** Whether NULLs come before the values in this ORDER BY entry. */
const nullsFirst = (ordering: OrderingDescription): boolean =>
  (ordering.nulls ?? postgresRenderer.nullsDefault(ordering.direction)) ===
  "FIRST";

/**
 * The rows that follow a cursor, as alternatives no two of which share a row;
 * each is a list of conditions that all hold. The keys before some position
 * equal the cursor's values: `=`, or IS NULL for a NULL value, which is what
 * IS NOT DISTINCT FROM answers for either and what an index serves. The key
 * at that position is further along: after the cursor's value in its
 * direction, and a run of NOT NULL keys sorted one way as one row comparison,
 * which is every "the keys before are equal and this one is further" of the
 * run. A key that may be NULL is compared by itself, never inside a row
 * comparison, and no comparison passes its NULL rows: where NULLs sort last
 * they are one more alternative, and a NULL cursor value where NULLs sort
 * first has the alternative of the rows that hold a value. PostgreSQL reads
 * each alternative as one range of an index that serves the ORDER BY. Keys
 * that are all NOT NULL and sorted one way make a single alternative, the
 * row comparison earlier versions sent.
 */
const rowsAfter = (
  ordering: readonly OrderingDescription[],
  columns: readonly CursorColumn[],
  values: readonly (string | null)[],
  bound: (value: unknown, position: number) => ValueNode,
): PredicateDescription[][] => {
  const key = (position: number): ValueNode =>
    ordering[position]!.expression.node;
  const tuple = (nodes: ValueNode[]): ValueNode =>
    nodes.length === 1 ? nodes[0]! : { kind: "tuple", values: nodes };
  const absent = (position: number): PredicateDescription => ({
    kind: "nullCheck",
    value: key(position),
    negated: false,
  });
  /** The keys before `end` are the cursor's. */
  const same = (end: number): PredicateDescription[] =>
    values.slice(0, end).map((value, position) =>
      value === null
        ? absent(position)
        : {
            kind: "comparison",
            left: key(position),
            operator: "=",
            right: bound(value, position),
          },
    );
  const alternatives: PredicateDescription[][] = [];

  for (let start = 0; start < ordering.length; ) {
    if (values[start] === null) {
      if (nullsFirst(ordering[start]!)) {
        alternatives.push([
          ...same(start),
          { kind: "nullCheck", value: key(start), negated: true },
        ]);
      }

      start++;
      continue;
    }

    const { direction } = ordering[start]!;
    // A NOT NULL key has a value in every cursor.
    const joins = (position: number): boolean =>
      columns[position]!.notNull && ordering[position]!.direction === direction;
    let end = start + 1;

    while (joins(start) && end < ordering.length && joins(end)) {
      end++;
    }

    const run = Array.from(
      { length: end - start },
      (_, index) => start + index,
    );

    alternatives.push([
      ...same(start),
      {
        kind: "comparison",
        left: tuple(run.map(key)),
        operator: direction === "ASC" ? ">" : "<",
        right: tuple(run.map((position) => bound(values[position], position))),
      },
    ]);

    if (!columns[start]!.notNull && !nullsFirst(ordering[start]!)) {
      alternatives.push([...same(start), absent(start)]);
    }

    start = end;
  }

  return alternatives;
};

/**
 * The same rows as one condition, for a page that cannot be read as
 * branches: the alternatives joined with OR, which PostgreSQL reads as no
 * index range, behind a bound on the first key, which it does. The bound
 * repeats what every alternative says of that key: no row before the
 * cursor's first value follows the cursor. A key that may be NULL where NULLs
 * sort last has no such bound, its NULL rows follow every value.
 */
const afterCondition = (
  ordering: readonly OrderingDescription[],
  columns: readonly CursorColumn[],
  values: readonly (string | null)[],
  bound: (value: unknown, position: number) => ValueNode,
  alternatives: readonly PredicateDescription[][],
): PredicateDescription[] => {
  const first = ordering[0]!;
  const value = values[0];
  const key = first.expression.node;
  const leading: PredicateDescription[] =
    alternatives.length < 2
      ? []
      : value === null
        ? nullsFirst(first)
          ? []
          : [{ kind: "nullCheck", value: key, negated: false }]
        : !columns[0]!.notNull && !nullsFirst(first)
          ? []
          : [
              {
                kind: "comparison",
                left: key,
                operator: first.direction === "ASC" ? ">=" : "<=",
                right: bound(value, 0),
              },
            ];

  return [
    ...leading,
    {
      kind: "group",
      operator: "OR",
      predicates: alternatives.map((predicates) =>
        predicates.length === 1
          ? predicates[0]!
          : { kind: "group", operator: "AND", predicates },
      ),
    },
  ];
};

/**
 * A page after a cursor read as one branch per alternative. Each branch
 * reads the table with the query's filters and its own alternative, in the
 * page's order and cut at the page's LIMIT, so with an index that serves the
 * ORDER BY it starts at the cursor and reads the rows it returns and no
 * others; a single condition for all alternatives makes PostgreSQL walk the
 * index from its start and discard every row before the cursor. The branches
 * are appended (no row is in two of them) and sorted and cut again, which
 * PostgreSQL does by merging them, and only the rows of the page reach the
 * projection: the branches return the columns it reads (`columns`) under
 * their own names and the table's alias, as the page without them reads
 * them.
 */
const branchedPage = (
  page: SelectPlan,
  alternatives: readonly PredicateDescription[][],
  columns: readonly ExpressionDescription[],
): SelectPlan => {
  const { root } = page;
  const [first, ...others] = alternatives.map((alternative) =>
    freeze({
      ...page,
      selection: columns,
      predicates: freeze([...page.predicates, ...alternative]),
    }),
  );
  const { cte: _cte, cteReference: _reference, ...table } = root;
  const rows: TableBinding = freeze({
    ...table,
    derived: first!,
    unionAll: freeze(others),
  });

  return rebindPlan(freeze({ ...page, predicates: freeze([]) }), (binding) =>
    binding === root ? rows : undefined,
  );
};

/** Fields that hold no SQL: schema metadata, result conversion, the names a scope resolves. */
const SILENT: ReadonlySet<string> = new Set([
  "bindings",
  "codec",
  "codecs",
  "column",
  "failure",
  "projection",
  "table",
]);

type ScopeFilter = Extract<PredicateDescription, { kind: "scope" }>;

/** What the parts of a plan read of one table, and what stands in them besides. */
type TableReads = {
  /** The table's columns that the nodes read. */
  readonly columns: Set<ColumnSnapshot>;
  /** A sql`` template stands among them: hand-written SQL, which may read anything. */
  handwritten: boolean;
  /**
   * The `$scope()` filters met and not entered: what one holds is its
   * callback's answer of the moment. Null to ask each as it is met.
   */
  readonly scopes: ScopeFilter[] | null;
};

/**
 * Collects what `value` reads of `root`, nested plans and derived tables
 * included. Like the walk of plan/joined-rows it follows every field, not the
 * node kinds it knows, so a kind added later is read too.
 */
const collectReads = (
  value: unknown,
  root: TableBinding,
  reads: TableReads,
  seen: Set<object>,
): void => {
  if (!value || typeof value !== "object" || seen.has(value)) {
    return;
  }

  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      collectReads(item, root, reads, seen);
    }

    return;
  }

  // A source: its own columns are schema metadata, its plan is SQL.
  if ("alias" in value && "table" in value && "codecs" in value) {
    const source = value as TableBinding;

    collectReads(
      [source.derived, source.unionAll, source.cte],
      root,
      reads,
      seen,
    );

    return;
  }

  const node = value as {
    readonly kind?: unknown;
    readonly template?: unknown;
    readonly description?: {
      readonly binding: TableBinding;
      readonly column: ColumnSnapshot;
    };
  };

  // Bound values are application data, whatever they look like.
  if (node.kind === "parameter" || node.kind === "placeholder") {
    return;
  }

  if (node.kind === "column" && node.description) {
    if (node.description.binding === root) {
      reads.columns.add(node.description.column);
    } else {
      collectReads(node.description.binding, root, reads, seen);
    }

    return;
  }

  // A `$scope()` filter is rendered as its callback answers when the page
  // runs, which may be hand-written SQL where the query was built with none.
  if (node.kind === "scope") {
    const scope = value as ScopeFilter;

    if (reads.scopes) {
      reads.scopes.push(scope);
    } else {
      try {
        collectReads(
          throwDataErrors(() => scope.evaluate(scope.binding)),
          root,
          reads,
          seen,
        );
      } catch {
        // The page fails with it when it runs.
      }
    }

    return;
  }

  if (node.kind === "raw" && node.template) {
    reads.handwritten = true;
  }

  for (const field in value) {
    if (!SILENT.has(field)) {
      collectReads(
        (value as Record<string, unknown>)[field],
        root,
        reads,
        seen,
      );
    }
  }
};

/** What a branch of a page selects, as far as the plan alone tells. */
type BranchSelection = {
  /** The columns; null when the query holds hand-written SQL. */
  readonly columns: readonly ExpressionDescription[] | null;
  /** The `$scope()` filters of the query, to be asked for each page. */
  readonly scopes: readonly ScopeFilter[];
};

const branchSelections = new WeakMap<SelectPlan, BranchSelection>();

/**
 * The columns a page's projection and ORDER BY read of its table, each under
 * its SQL name: what a branch selects, so the statement names no column the
 * page without branches would not name (a role may hold SELECT on some
 * columns only). The filters are evaluated inside each branch and need no
 * place in its list.
 *
 * Undefined, and the page stays one SELECT as 4.2.2 read it, when the query
 * holds a sql`` template anywhere: in a field, a filter, a nested query, or
 * a `$scope()` filter as its callback answers now. Hand-written SQL may name
 * anything of the table in its scope, a column the schema does not declare
 * or a system column among them, and the branches are a derived table with
 * the columns listed here and no others (see "Hand-written SQL" in
 * plan/joined-rows.ts; the compiler's flag does not exist yet when the form
 * of a page is chosen). The plan is walked once and the answer kept with
 * it; a query with `$scope()` filters has their callbacks asked again for
 * each page, and their answers alone are walked.
 */
const branchColumns = (
  plan: SelectPlan,
): readonly ExpressionDescription[] | undefined => {
  const { root } = plan;
  let selection = branchSelections.get(plan);

  if (selection === undefined) {
    const seen = new Set<object>();
    const reads: TableReads = {
      columns: new Set(),
      handwritten: false,
      scopes: [],
    };
    // The filters add no column to the list, only what stands in them.
    const filters: TableReads = { ...reads, columns: new Set() };

    collectReads([plan.selection, plan.ordering], root, reads, seen);
    collectReads(plan.predicates, root, filters, seen);
    selection = {
      columns:
        reads.handwritten || filters.handwritten
          ? null
          : freeze(
              root.table.columns
                .filter((column) => reads.columns.has(column))
                .map((column) =>
                  freeze({
                    outputName: column.sqlName,
                    node: freeze({
                      kind: "column" as const,
                      description: freeze({ binding: root, column }),
                    }),
                  }),
                ),
            ),
      scopes: reads.scopes!,
    };
    branchSelections.set(plan, selection);
  }

  if (selection.columns && selection.scopes.length) {
    const answers: TableReads = {
      columns: new Set(),
      handwritten: false,
      scopes: null,
    };
    const seen = new Set<object>();

    for (const scope of selection.scopes) {
      try {
        collectReads(
          throwDataErrors(() => scope.evaluate(scope.binding)),
          root,
          answers,
          seen,
        );
      } catch {
        // The page fails with it when it runs.
      }
    }

    if (answers.handwritten) {
      return undefined;
    }
  }

  return selection.columns ?? undefined;
};

/**
 * Whether a query's filters read a CTE. PostgreSQL computes a CTE that a
 * statement reads more than once in full, where it folds one read once into
 * the filter, and every branch would read it.
 */
const filtersReadCommonTable = (plan: SelectPlan): boolean => {
  if (!plan.predicates.length) {
    return false;
  }

  let found = false;

  // The walk every rebinding makes: filters, their subqueries, derived tables.
  rebindPlan({ ...plan, selection: [], ordering: [] }, (binding) => {
    found ||= !!(binding.cte ?? binding.cteReference);

    return undefined;
  });

  return found;
};

/** A bound value: the same for every row of the statement. */
const fixed = (node: ValueNode): boolean =>
  node.kind === "parameter" || node.kind === "placeholder";

/**
 * The table's columns that the filters hold to one value, each with that
 * value (null for IS NULL): `column = value` or `column IS NULL` among the
 * conditions that must all hold, on the column itself and against one bound
 * value. A condition inside OR or NOT, a range and a list hold a column to no
 * one value. A `$scope()` filter counts by what its callback answers now, as
 * the statement will run it, not by what it answered when the query was
 * built.
 */
const pinnedColumns = (
  plan: SelectPlan,
): Map<ColumnSnapshot, ValueNode | null> => {
  const pinned = new Map<ColumnSnapshot, ValueNode | null>();
  const pin = (column: ValueNode, value: ValueNode | null): void => {
    if (
      column.kind === "column" &&
      column.description.binding === plan.root &&
      !pinned.has(column.description.column)
    ) {
      pinned.set(column.description.column, value);
    }
  };
  const visit = (predicate: PredicateDescription): void => {
    for (const condition of conjuncts(predicate)) {
      if (condition.kind === "scope") {
        try {
          visit(throwDataErrors(() => condition.evaluate(condition.binding)));
        } catch {
          // The page fails with it when it runs; it pins nothing here.
        }

        continue;
      }

      if (condition.kind === "nullCheck") {
        if (!condition.negated) {
          pin(condition.value, null);
        }

        continue;
      }

      if (
        condition.kind !== "comparison" ||
        condition.operator !== "=" ||
        condition.bareJson ||
        condition.nullableParameter
      ) {
        continue;
      }

      if (fixed(condition.right)) {
        pin(condition.left, condition.right);
      } else if (fixed(condition.left)) {
        pin(condition.right, condition.left);
      }
    }
  };

  plan.predicates.forEach(visit);

  return pinned;
};

/**
 * Whether the value a filter holds a column to is the one a cursor has for
 * it, as far as the two tell here: a text, an integer or a boolean by the
 * cursor's text, which PostgreSQL then reads the same value from, and a
 * float by its number, since a cursor writes floats in exponent form. A
 * number is compared only for a column of its own kind, where no row equal
 * to it differs from it (bound to a numeric column, a float is compared as a
 * float, and rows of several values equal it). A Date, a prepared parameter
 * and any other value are not known to be the cursor's.
 */
const pinnedTo = (
  pin: ValueNode | null,
  value: string | null,
  column: CursorColumn,
): boolean => {
  if (pin === null || value === null) {
    return pin === null && value === null;
  }

  if (pin.kind !== "parameter" || pin.cast) {
    return false;
  }

  const held = pin.value;

  if (typeof held === "number") {
    const type = canonicalType(column.sqlType);

    if (type === "real" || type === "double precision") {
      return Number.isNaN(held) ? /^nan$/i.test(value) : Number(value) === held;
    }

    return (
      INTEGER_TYPES.has(type) &&
      Number.isSafeInteger(held) &&
      String(held) === value
    );
  }

  if (typeof held === "boolean") {
    return String(held) === value;
  }

  if (typeof held !== "string" && typeof held !== "bigint") {
    return false;
  }

  const text = String(held);

  // A numeric is equal by its value: 1.5 is the 1.500 its column prints.
  return (
    text === value ||
    (/^numeric(?:\(|$)/.test(canonicalType(column.sqlType)) &&
      compareDecimals(text, value) === 0)
  );
};

const NO_COLUMNS: ReadonlySet<ColumnSnapshot> = new Set();

/**
 * The pinned columns of a page after a cursor, the same for the alternatives
 * of the rows that follow it (`rowsAfter`) and for the index that must serve
 * them (`orderServed`). A pinned column that the ORDER BY names counts only
 * when the cursor has the pinned value for it: every row of the page then
 * has the cursor's value there, and the key tells no row from the cursor's.
 * A cursor with another value was issued under another filter value (a
 * `$scope()` that has changed since), and its page is read with every key,
 * as before. So is a page whose keys would all be left out: the keys tell
 * its one row from the cursor's.
 */
const pagePins = (
  plan: SelectPlan,
  columns: readonly CursorColumn[],
  values: readonly (string | null)[],
): ReadonlySet<ColumnSnapshot> => {
  if (!plan.predicates.length) {
    return NO_COLUMNS;
  }

  const held = pinnedColumns(plan);

  if (!held.size) {
    return NO_COLUMNS;
  }

  const keys = plan.ordering.map(({ expression: { node } }) =>
    node.kind === "column" && node.description.binding === plan.root
      ? node.description.column
      : undefined,
  );
  let matched = 0;

  for (const [position, key] of keys.entries()) {
    if (key === undefined || !held.has(key)) {
      continue;
    }

    if (pinnedTo(held.get(key)!, values[position]!, columns[position]!)) {
      matched++;
    } else {
      held.delete(key);
    }
  }

  if (matched === keys.length) {
    for (const key of keys) {
      held.delete(key!);
    }
  }

  return new Set(held.keys());
};

type IndexKey = {
  /** The quoted column name. */
  readonly column: string;
  readonly descending: boolean;
  readonly nullsFirst: boolean;
};

/** A key of a declared index that is a plain column: `"name"`, `"name" DESC NULLS LAST`. */
const INDEX_KEY = /^("(?:[^"]|"")+")(?: (ASC|DESC))?(?: NULLS (FIRST|LAST))?$/;

const indexKey = (key: string): IndexKey | undefined => {
  const parts = INDEX_KEY.exec(key);

  if (!parts) {
    return undefined;
  }

  const descending = parts[2] === "DESC";

  return {
    column: parts[1]!,
    descending,
    // PostgreSQL's default: NULLs are larger than every value.
    nullsFirst: parts[3] ? parts[3] === "FIRST" : descending,
  };
};

/**
 * Whether an index the schema declares returns the table's rows in the
 * query's order, so that each branch of a page reads one range of it. Without
 * such an index every branch scans and sorts what the filters leave, where
 * one SELECT scans it once, and the page stays that one SELECT. The index the
 * database holds may differ from the declared ones: an index it has and the
 * schema does not declare is not seen here.
 *
 * An index serves when it is the primary key, a unique column or a declared
 * btree index over all rows (not a partial one: the filters would have to
 * imply its condition), and its keys, without the columns the filters hold
 * to one value (`pins`, see `pagePins`), begin with the ORDER BY keys,
 * without those columns too, each a plain column in its default operator
 * class, all in the query's directions and NULLS positions or all in the
 * opposite ones (the index read backward). ORDER BY keys after the ones that
 * tell every row apart order nothing and are not asked of the index. An
 * ORDER BY expression is matched to no index.
 */
const orderServed = (
  plan: SelectPlan,
  pins: ReadonlySet<ColumnSnapshot>,
): boolean => {
  const { root } = plan;
  const { table } = root;
  const primary = primaryKeyColumns(table);
  const pinned = new Set(
    Array.from(pins, (column) => quoteIdentifier(column.sqlName)),
  );
  const read = new Set<ColumnSnapshot>();
  const wanted: IndexKey[] = [];

  for (const ordering of plan.ordering) {
    const { node } = ordering.expression;

    if (node.kind !== "column" || node.description.binding !== root) {
      return false;
    }

    const { column } = node.description;

    if (!pins.has(column)) {
      wanted.push({
        column: quoteIdentifier(column.sqlName),
        descending: ordering.direction === "DESC",
        nullsFirst: nullsFirst(ordering),
      });
    }

    read.add(column);

    if (
      (column.unique && column.notNull) ||
      (primary.length > 0 && primary.every((key) => read.has(key)))
    ) {
      break;
    }
  }

  const indexes: {
    readonly keys: readonly string[];
    readonly opclasses?: readonly (string | null)[];
  }[] = [
    { keys: primary.map((column) => quoteIdentifier(column.sqlName)) },
    ...table.columns
      .filter((column) => column.unique)
      .map((column) => ({ keys: [quoteIdentifier(column.sqlName)] })),
    ...(table.indexes ?? []).filter(
      (index) => index.method === "btree" && index.where === undefined,
    ),
  ];

  return indexes.some((index) => {
    let matched = 0;
    let forward = true;
    let backward = true;

    for (const [position, text] of index.keys.entries()) {
      if (matched === wanted.length) {
        break;
      }

      // An expression or another operator class: its order is not known here.
      const key = index.opclasses?.[position] ? undefined : indexKey(text);

      if (!key) {
        return false;
      }

      if (pinned.has(key.column)) {
        continue;
      }

      const want = wanted[matched]!;

      forward &&=
        key.descending === want.descending &&
        key.nullsFirst === want.nullsFirst;
      backward &&=
        key.descending !== want.descending &&
        key.nullsFirst !== want.nullsFirst;

      if (key.column !== want.column || (!forward && !backward)) {
        return false;
      }

      matched++;
    }

    return matched === wanted.length;
  });
};

type RowCopy = (row: Record<string, unknown>) => Record<string, unknown>;

const rowCopies = new WeakMap<SelectPlan["selection"], RowCopy>();

/**
 * Copies a page's row without its hidden cursor columns. The row is decoded
 * already, under its full keys, so the copy is a row decoder without codecs:
 * generated code with literal keys, several times faster than a loop over
 * the keys, and built once per projection.
 */
const rowCopy = (selection: SelectPlan["selection"]): RowCopy => {
  let copy = rowCopies.get(selection);

  if (!copy) {
    copy = createRowDecoder(
      selection.map(({ outputName }) => ({ outputName })),
    );
    rowCopies.set(selection, copy);
  }

  return copy;
};

export const executePage = async (
  plan: SelectPlan,
  options: {
    size: number;
    after?: string | null | undefined;
    before?: string | null | undefined;
  },
  executor?: QueryExecutor,
): Promise<Page<Record<string, unknown>>> => {
  if (
    !Number.isSafeInteger(options.size) ||
    options.size < 1 ||
    options.size >= Number.MAX_SAFE_INTEGER
  ) {
    throw new Error("symmetria: page size must be a positive safe integer");
  }

  if (options.after != null && options.before != null) {
    throw new Error(
      "symmetria: page() accepts either after or before, not both",
    );
  }

  const backward = options.before != null;
  const cursor = backward ? options.before : options.after;

  if (
    plan.joins.length ||
    plan.grouping.length ||
    plan.having.length ||
    plan.distinct ||
    plan.root.derived ||
    plan.offset !== undefined ||
    plan.limit !== undefined
  ) {
    throw new Error(
      "symmetria: page() requires an ungrouped root-table query without joins, LIMIT or OFFSET",
    );
  }

  // Cursor positions: plain root columns, or deterministic expressions over them
  // (computed fields, raw SQL). Expressions are treated as nullable, unknown-typed.
  const columns: CursorColumn[] = plan.ordering.map((ordering) => {
    const node = ordering.expression.node;

    if (node.kind === "column" && node.description.binding === plan.root) {
      return node.description.column;
    }

    if (!rootExpression(node, plan.root)) {
      throw new Error(
        "symmetria: page() ORDER BY accepts root columns and expressions over them only",
      );
    }

    return {
      sqlType: expressionSqlType(ordering.expression),
      notNull: false,
      unique: false,
    };
  });
  const names = columns.flatMap(({ name }) =>
    name === undefined ? [] : [name],
  );
  const keys = primaryKeyColumns(plan.root.table);

  if (
    !names.length ||
    new Set(names).size !== names.length ||
    !(
      (keys.length && keys.every((column) => names.includes(column.name))) ||
      columns.some((column) => column.unique && column.notNull)
    )
  ) {
    throw new Error(
      "symmetria: page() ORDER BY must include a complete primary key or a non-null unique column",
    );
  }

  // The fingerprint names the query, not the $scope() values in force: a
  // cursor is accepted or refused the same way for a reused and a rebuilt
  // query, and the filters themselves still apply when the page runs.
  let fingerprint = fingerprints.get(plan);

  if (!fingerprint) {
    // JSON writes NaN and both infinities as null. Keep their positions and
    // signs outside the JSON, leaving existing ordinary cursors unchanged.
    const specials: [number, string][] = [];
    let slot = 0;
    const shape = JSON.stringify(compileShape(plan), (_name, value) => {
      if (typeof value === "number" && !Number.isFinite(value)) {
        specials.push([slot, String(value)]);
      }
      slot++;
      return typeof value === "bigint" ? { bigint: String(value) } : value;
    });
    fingerprint = sha256Hex(
      specials.length ? `${shape}\0${JSON.stringify(specials)}` : shape,
    );
    fingerprints.set(plan, fingerprint);
  }

  const opaque =
    plan.selection.some(({ node }) => containsNode(node, opaqueSQL)) ||
    plan.ordering.some(({ expression }) =>
      containsNode(expression.node, opaqueSQL),
    );
  // A page with a row lock is read from the table itself, so the lock takes
  // the rows of the page and the one row read ahead. PostgreSQL refuses a row
  // lock beside a window function or a set-returning function in the select
  // list, and a lock on the wrapped form reaches every filtered row, so the
  // wrap could serve no locked page.
  const exact = exactDistanceOrder(plan);
  const { locking, ...unlocked } = exact;
  const source =
    !locking &&
    (opaque ||
      plan.selection.some(({ node }) =>
        containsNode(node, (candidate) => candidate.kind === "window"),
      ))
      ? windowPagePlan(unlocked)
      : exact;
  // Backward pages run the reversed order and are flipped back before returning.
  const pagePlan = backward
    ? { ...source, ordering: source.ordering.map(reversed) }
    : source;
  const cursorValue = (value: unknown, position: number): ValueNode => {
    const column = columns[position]!;

    return {
      kind: "parameter",
      value,
      ...(["json", "jsonb"].includes(column.sqlType)
        ? { cast: column.sqlType as "json" | "jsonb" }
        : {}),
    };
  };
  // After a cursor: the alternatives of the rows that follow it, by the keys
  // that tell them from the cursor's row. A key the filters hold to the
  // cursor's own value (`pins`) tells none apart: an alternative for it
  // would ask `"status" = $1 AND "status" < $2`, which no row answers and
  // PostgreSQL reads the table to find out.
  let alternatives: PredicateDescription[][] | undefined;
  let values: (string | null)[] = [];
  let pins = NO_COLUMNS;
  let told = {
    ordering: pagePlan.ordering,
    columns,
    values,
    bound: cursorValue,
  };

  if (cursor != null) {
    try {
      if (typeof cursor !== "string" || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
        throw new Error();
      }

      const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString());

      if (
        decoded.version !== 1 ||
        decoded.query !== fingerprint ||
        !Array.isArray(decoded.values) ||
        decoded.values.length !== columns.length ||
        decoded.values.some((value: unknown, position: number) =>
          value === null
            ? columns[position]!.notNull
            : typeof value !== "string" ||
              !cursorValueMatches(columns[position]!, value),
        )
      ) {
        throw new Error();
      }

      values = decoded.values;
    } catch {
      throw new Error(
        "symmetria: invalid page cursor or cursor from another query",
      );
    }

    pins = pagePins(plan, columns, values);

    const kept = plan.ordering.flatMap(({ expression: { node } }, position) =>
      node.kind === "column" &&
      node.description.binding === plan.root &&
      pins.has(node.description.column)
        ? []
        : [position],
    );

    told =
      kept.length === columns.length
        ? { ...told, values }
        : {
            ordering: kept.map((position) => pagePlan.ordering[position]!),
            columns: kept.map((position) => columns[position]!),
            values: kept.map((position) => values[position] ?? null),
            bound: (value, position) => cursorValue(value, kept[position]!),
          };
    alternatives = rowsAfter(
      told.ordering,
      told.columns,
      told.values,
      told.bound,
    );
  }

  const occupied = new Set(
    plan.selection.map((expression) => expression.outputName),
  );
  const textCast = postgresRenderer.textCast;
  const hidden = pagePlan.ordering.map((ordering, position) => {
    let name = `__symmetria_cursor_${position}`;

    while (occupied.has(name)) {
      name += "_";
    }

    occupied.add(name);

    // The next page can run on a different connection. Preserve the key
    // even with a non-ISO DateStyle or reduced extra_float_digits.
    return {
      outputName: name,
      node: {
        kind: "raw" as const,
        parts: exactTextParts(
          valueSqlType(ordering.expression),
          ordering.expression.node,
          textCast,
        ),
      },
    };
  });
  const page: SelectPlan = {
    ...pagePlan,
    selection: [...pagePlan.selection, ...hidden],
    limit: options.size + 1,
  };
  // Branches read the table itself, once each, and pay only where a declared
  // index serves the ORDER BY. A row lock belongs on the one SELECT that
  // reads the table, where it takes the rows of the page; a projection read
  // through a derived table computes its whole input, once; no index serves
  // an exact distance order; and a CTE in the filters would be computed in
  // full. Those pages keep one SELECT with one condition.
  const read =
    !!alternatives &&
    alternatives.length > 1 &&
    source === plan &&
    !plan.locking &&
    orderServed(plan, pins) &&
    !filtersReadCommonTable(plan)
      ? branchColumns(plan)
      : undefined;
  const result = await executePlan(
    !alternatives
      ? page
      : read
        ? branchedPage(page, alternatives, read)
        : {
            ...page,
            predicates: [
              ...page.predicates,
              ...(alternatives.length === 1
                ? alternatives[0]!
                : afterCondition(
                    told.ordering,
                    told.columns,
                    told.values,
                    told.bound,
                    alternatives,
                  )),
            ],
          },
    executor,
  );
  if (opaque) {
    // A set-returning expression may emit several rows at the very same
    // cursor. Include the lookahead row so a tie across a page boundary is
    // detected before returning a cursor that would skip the remaining rows.
    for (let i = 1; i < result.rows.length; i++) {
      if (
        hidden.every(
          ({ outputName }) =>
            result.rows[i - 1]![outputName] === result.rows[i]![outputName],
        )
      ) {
        throw new Error(
          "symmetria: page() requires a unique cursor for each result row; use stream() for a projection that returns multiple rows per key",
        );
      }
    }
  }
  const fetched = result.rows.slice(0, options.size);
  const more = result.rows.length > options.size;
  const rows = backward ? fetched.reverse() : fetched;
  const encode = (row: Record<string, unknown>) =>
    Buffer.from(
      JSON.stringify({
        version: 1,
        query: fingerprint,
        values: hidden.map((expression) => row[expression.outputName]),
      }),
    ).toString("base64url") as PageCursor<Record<string, unknown>>;
  const first = rows[0];
  const last = rows.at(-1);
  // Paging backward from a cursor proves rows follow; paging forward from one proves rows precede.
  const nextCursor = last && (backward || more) ? encode(last) : null;
  const previousCursor =
    first && (backward ? more : options.after != null) ? encode(first) : null;

  return {
    items: rows.map(rowCopy(plan.selection)),
    nextCursor,
    previousCursor,
  };
};

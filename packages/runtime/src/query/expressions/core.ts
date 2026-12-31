/**
 * Column, predicate and ordering handles: the objects behind the fluent API.
 */
import { freeze } from "../plan/freeze";
import {
  codecFor,
  encodeValue,
  cloneParameter,
  stringifyJson,
  writesAsBuiltIn,
  type RuntimeCodec,
} from "../codecs";
import { dataError, valueSubject } from "../codecs/deferred";
import {
  QUERY_PLAN,
  type OrderingDescription,
  type QueryReference,
  type SelectPlan,
} from "../plan/types";
import {
  expressionSource,
  expressionSqlType,
  valueSqlType,
} from "../plan/metadata";
import { isVectorType } from "../../schema/column";
import {
  jsonPathDescription,
  jsonPathTarget,
  jsonValueCodec,
} from "./json-path";
import {
  COLUMN_EXPRESSION,
  PREDICATE_EXPRESSION,
  ORDERING_EXPRESSION,
  type ValueNode,
  type ExpressionDescription,
  type SelectedColumn,
  type PredicateDescription,
  type Predicate,
  type Ordering,
} from "./nodes";
import type {
  SearchOptions,
  SearchRankOptions,
  SearchHeadlineOptions,
  VectorOperator,
  QueryColumn,
} from "./column-types";
import {
  asText,
  castNode,
  isTextType,
  jsonScalar,
  arithmetic,
  isJsonValue,
  readsAsString,
} from "./arithmetic";
import {
  searchLanguage,
  searchMode,
  rankOptions,
  headlineOptions,
  matchExpression,
} from "./search";
import {
  type Condition,
  type OptionalPredicate,
  presentPredicates,
} from "./functions";
import {
  concatText,
  describedValue,
  matchText,
  refuseTextContains,
  replaceText,
  textFunction,
} from "./text";
import {
  moved,
  movedType,
  timeMeeting,
  timeWritten,
  utcBeside,
  utcForMembership,
  utcValue,
} from "./time";
import {
  FOREIGN_COLUMN_METHODS,
  foreignMethods,
  objectForScalar,
  operatorOnColumn,
  operatorOnCondition,
  callbackEvidence,
  type ConditionCall,
  variadicList,
} from "./idioms";

export class PredicateHandle {
  readonly [PREDICATE_EXPRESSION]: PredicateDescription;
  /**
   * Whether anything read the condition: a query option, another condition,
   * a sql`` template. No property, so a frozen handle still records it.
   */
  #read = false;

  constructor(description: PredicateDescription) {
    this[PREDICATE_EXPRESSION] = freeze(description);
  }

  and(...conditions: OptionalPredicate[]): Predicate {
    this.#read = true;

    return chained(this[PREDICATE_EXPRESSION], "AND", conditions);
  }

  or(...conditions: OptionalPredicate[]): Predicate {
    this.#read = true;

    return chained(this[PREDICATE_EXPRESSION], "OR", conditions);
  }

  /**
   * `a & b`, `a > b`, `a * 2`: JavaScript operators build no SQL. A
   * condition read as text is what it says, as an object was before:
   * `String(condition)`, a template string and `"filter: " + condition` are
   * log lines, and a condition has no arithmetic to protect.
   */
  [Symbol.toPrimitive](hint: string): string {
    if (hint === "number") {
      throw operatorOnCondition();
    }

    return `[condition ${writtenCondition(this[PREDICATE_EXPRESSION])}]`;
  }

  /** Records that a condition was read; other values (a sql`` template, a boolean column) keep no record. */
  static read(value: object): void {
    if (#read in value) {
      value.#read = true;
    }
  }

  /** Whether a condition was built and never read. */
  static unread(value: PredicateHandle): boolean {
    return !value.#read;
  }
}

/**
 * What a callback that returns conditions built: none, one, or a list. Most
 * build one, so a list is made for the second.
 */
export type BuiltConditions = PredicateHandle | PredicateHandle[] | null;

/**
 * The conditions built by the callback that runs now, when it is one that
 * returns conditions (a `where`, an ON, a relation's filter); `undefined`
 * outside such a callback.
 */
let built: BuiltConditions | undefined;

export const predicate = (description: PredicateDescription): Predicate => {
  const handle = freeze(new PredicateHandle(description));

  if (built !== undefined) {
    if (built === null) {
      built = handle;
    } else if (Array.isArray(built)) {
      built.push(handle);
    } else {
      built = [built, handle];
    }
  }

  return handle as unknown as Predicate;
};

/**
 * Starts collecting the conditions a callback builds, before a callback that
 * returns conditions is called. Returns what `stopCollecting()` takes: the
 * collection of the callback around this one, which goes on afterwards.
 */
export const startCollecting = (): unknown => {
  const outer = built;
  built = null;

  return outer;
};

/** Ends the collection `startCollecting()` began and returns what was built. */
export const stopCollecting = (outer: unknown): BuiltConditions => {
  const collected = built as BuiltConditions;
  built = outer as typeof built;

  return collected;
};

/**
 * Starts a stretch of code that returns no conditions (a projection, a
 * computed field): what it builds belongs to no callback around it. Returns
 * what `resumeCollecting()` takes when the stretch ends.
 */
export const pauseCollecting = (): unknown => {
  const outer = built;
  built = undefined;

  return outer;
};

export const resumeCollecting = (outer: unknown): void => {
  built = outer as typeof built;
};

const COMPARISON_METHODS: Readonly<Record<string, string>> = Object.freeze({
  "=": "is",
  "<>": "isNot",
  ">": "above",
  ">=": "atLeast",
  "<": "below",
  "<=": "atMost",
  LIKE: "like",
  ILIKE: "ilike",
  "@>": "contains",
  "&&": "overlaps",
  "IS DISTINCT FROM": "isDistinctFrom",
});

/**
 * The column a value is, or is read from, as the code that wrote a condition
 * names it: a JSON null guard, a cast and a path are still that column.
 */
const conditionSubject = (node: ValueNode): string => {
  if (node.kind === "column") {
    return `${node.description.column.name}.`;
  }

  if (node.kind === "jsonPath") {
    const column = conditionSubject(node.value);

    return column && `${column}path(…).`;
  }

  const inner =
    node.kind === "raw"
      ? node.parts.find((part) => typeof part !== "string")
      : undefined;

  return inner && typeof inner !== "string" ? conditionSubject(inner) : "";
};

/** A condition as the code that built it reads, as far as its plan tells. */
const writtenCondition = (description: PredicateDescription): string => {
  const subject = conditionSubject;

  switch (description.kind) {
    case "comparison":
      return `${subject(description.left)}${COMPARISON_METHODS[description.operator] ?? "is"}(…)`;
    case "membership":
      return `${subject(description.value)}${description.negated ? "notIn" : "in"}(…)`;
    case "between":
      return `${subject(description.value)}between(…)`;
    case "nullCheck":
      return `${subject(description.value)}${description.negated ? "isNot" : "is"}(null)`;
    case "group":
      return description.predicates.length === 2 &&
        description.predicates[0]!.kind === "nullCheck"
        ? writtenCondition(description.predicates[0]!)
        : `${description.operator === "AND" ? "and" : "or"}(…)`;
    case "not":
      return "not(…)";
    case "exists":
      return "a condition on a relation or a subquery";
    case "search":
      return `${subject(description.value)}search(…)`;
    case "has":
      return `${subject(description.value)}${description.overlap ? "overlaps" : "has"}(…)`;
    default:
      return "a condition";
  }
};

/**
 * The calls that build a condition, as the text of a callback can name
 * them: the column's key and the method, for a comparison, a list, a range
 * and a null check. For a relation's path the key is its last step
 * (`author.name.is("x")` is `name` and `is`); for a JSON path, a JSON null
 * guard and a cast it is the column they read. A group and a not() are the
 * calls of what they hold. A condition on an expression, an aggregate, a
 * selected field, a relation or a subquery has no key and gives none.
 */
const conditionCalls = (description: PredicateDescription): ConditionCall[] => {
  const call = (
    node: ValueNode,
    method: string | undefined,
  ): ConditionCall[] => {
    const subject = conditionSubject(node);

    return subject && method
      ? [[subject.slice(0, subject.indexOf(".")), method]]
      : [];
  };

  switch (description.kind) {
    case "comparison":
      return call(description.left, COMPARISON_METHODS[description.operator]);
    case "membership":
      return call(description.value, description.negated ? "notIn" : "in");
    case "between":
      return call(description.value, "between");
    case "nullCheck":
      return call(description.value, description.negated ? "isNot" : "is");
    case "group":
      return description.predicates.flatMap(conditionCalls);
    case "not":
    case "notTrue":
      return conditionCalls(description.predicate);
    default:
      return [];
  }
};

/** The comparison that holds where another does not, among those a column has. */
const OPPOSITE_METHODS: Readonly<Record<string, string>> = Object.freeze({
  "=": "isNot",
  "<>": "is",
  ">": "atMost",
  ">=": "below",
  "<": "atLeast",
  "<=": "above",
});

/**
 * The condition that says the opposite of a comparison in one call
 * (`id.isNot(…)` for `id.is(…)`), or undefined when only `not(…)` does.
 */
const oppositeCondition = (
  description: PredicateDescription,
): string | undefined => {
  switch (description.kind) {
    case "comparison": {
      const method = OPPOSITE_METHODS[description.operator];

      return method && `${conditionSubject(description.left)}${method}(…)`;
    }
    case "membership":
      return `${conditionSubject(description.value)}${description.negated ? "in" : "notIn"}(…)`;
    case "nullCheck":
      return `${conditionSubject(description.value)}${description.negated ? "is" : "isNot"}(null)`;
    case "group":
      return description.predicates.length === 2 &&
        description.predicates[0]!.kind === "nullCheck"
        ? oppositeCondition(description.predicates[0]!)
        : undefined;
    default:
      return undefined;
  }
};

/**
 * Refuses a callback that built a condition and lost it to a JavaScript
 * operator. `a && b` between two conditions is `b` alone, so
 * `where: (p) => p.id.is(1) && p.title.is("x")` filters by the title only;
 * `!condition` is the boolean `false`; and a callback in braces without
 * `return` returns nothing.
 *
 * Two things must both hold. The first is seen at run time: once the
 * callback's result has been read, a condition it built is part of neither
 * that result, another condition, a relation's filter nor a sql`` template.
 * That alone is no mistake: a callback may build two conditions and return
 * one (a ternary, an early return, a filter picked from a map). So the
 * second is read from the callback's own text (`callbackEvidence`), and
 * the text must name the lost condition itself: an `&&` after, or a `!`
 * before, a call `<key>.<method>(` of that condition's own column and
 * method (`p.authorId.is(7) && …` for a lost `authorId.is(…)`, see
 * `conditionCalls`), or braces with no `return` and no result. A method
 * name alone is no evidence: `user.is("admin") && …` asks an object of the
 * application. A condition kept in a variable is not followed (`a && b` of
 * two variables is sent as `b`, as before), nor is a column renamed in a
 * destructuring or by a minifier. Without evidence nothing is refused and
 * the returned condition is sent; a bound or native function has no text
 * and is never refused. The text is read only when a condition was
 * dropped.
 *
 * `where` names the callback (`where`, `update() where`).
 */
export const unusedConditions = (
  conditions: BuiltConditions,
  where: string,
  /** What the callback returned. */
  returned: unknown,
  /** The callback, for its text. */
  callback: unknown,
): void => {
  if (conditions === null) {
    return;
  }

  let dropped: PredicateHandle[] | undefined;

  if (!Array.isArray(conditions)) {
    if (PredicateHandle.unread(conditions)) {
      dropped = [conditions];
    }
  } else {
    for (let index = 0; index < conditions.length; index += 1) {
      if (PredicateHandle.unread(conditions[index]!)) {
        (dropped ??= []).push(conditions[index]!);
      }
    }
  }

  if (dropped) {
    const error = droppedConditions(dropped, where, returned, callback);

    if (error) {
      throw error;
    }
  }
};

const droppedConditions = (
  dropped: readonly PredicateHandle[],
  where: string,
  returned: unknown,
  callback: unknown,
): Error | undefined => {
  const evidence = callbackEvidence(
    callback,
    dropped.map((condition) => conditionCalls(condition[PREDICATE_EXPRESSION])),
  );

  if (!evidence) {
    return undefined;
  }

  const names = dropped.map((condition) =>
    writtenCondition(condition[PREDICATE_EXPRESSION]),
  );
  const one = names.length === 1;
  const built = `symmetria: ${where}: ${one ? `the condition ${names[0]} was` : `the conditions ${names.slice(0, -1).join(", ")} and ${names.at(-1)} were`} built in the callback`;
  const lost = `${built} and ${one ? "is" : "are"} not part of what it returned`;
  const nothing = `so ${one ? "it" : "they"} would filter nothing`;

  // `!condition` is the boolean false: the callback returned it, or a list
  // that holds it, in place of the condition.
  if (
    evidence.negation !== -1 &&
    (evidence.conjunction === -1 ||
      returned === false ||
      (Array.isArray(returned) && returned.includes(false)))
  ) {
    // The condition the `!` stands before.
    const opposite = oppositeCondition(
      dropped[evidence.negation]![PREDICATE_EXPRESSION],
    );
    const negated = names[evidence.negation]!;

    return new Error(
      `${lost}, ${nothing}. !condition is JavaScript: it is the boolean false, which a filter reads as "no condition here" (what flag && condition gives when the flag is off), never SQL's NOT. Write not(${negated})${opposite ? `, or the opposite comparison, ${opposite}` : ""}; to leave a condition out on purpose write flag && condition or when(value, () => condition)`,
    );
  }

  if (evidence.conjunction !== -1) {
    return new Error(
      `${lost}, ${nothing}. JavaScript's && and || keep one of two conditions and drop the other: combine conditions with and(a, b) and or(a, b), or return a list, which is AND, as in ({ id, title }) => [id.is(1), title.is("x")]`,
    );
  }

  // `(p) => { p.id.is(1); }`.
  if (returned === undefined && evidence.silent) {
    return new Error(
      `${built}, and the callback returns nothing, ${nothing}. A callback in braces needs return, ({ id }) => { return id.is(1); }, or no braces: ({ id }) => id.is(1)`,
    );
  }

  return undefined;
};

/**
 * `a.and(b).and(c)` is one flat group, the SQL of `and(a, b, c)`: a group of
 * the same operator takes the new conditions instead of nesting.
 */
export const chained = (
  first: PredicateDescription,
  operator: "AND" | "OR",
  conditions: readonly unknown[],
): Predicate =>
  predicate({
    kind: "group",
    operator,
    predicates: freeze([
      ...(first.kind === "group" && first.operator === operator
        ? first.predicates
        : [first]),
      ...presentPredicates(conditions),
    ]),
  });

/**
 * A `sql` template is a value that can also stand where a condition is
 * expected; it counts as a predicate only there (`readPredicate`).
 */
export const isPredicate = (value: unknown): value is Predicate =>
  typeof value === "object" &&
  value !== null &&
  PREDICATE_EXPRESSION in value &&
  !(COLUMN_EXPRESSION in value);

/**
 * A boolean column or expression where a condition is expected holds where
 * it is true: `where: archived` is `archived.is(true)`, which leaves NULL
 * out as SQL does, and `not(archived)` is `not(archived.is(true))`. A JSON
 * value compares with JSON `true` the same way, and raw SQL of a type only
 * its author knows is taken at its word.
 */
const booleanCondition = (value: SelectedColumn): PredicateDescription => {
  const description = value[COLUMN_EXPRESSION];
  const sqlType = valueSqlType(description);

  if (
    sqlType !== "boolean" &&
    sqlType !== "derived" &&
    !isJsonValue(description)
  ) {
    throw new Error(
      `symmetria: expected a SQL predicate, such as column.is(value): ${describedValue(description)} is ${sqlType === "enum" ? "an enum" : sqlType}, and only a boolean column or expression is a condition by itself`,
    );
  }

  return readPredicate(compare(description, "=", true));
};

export const readPredicate = (value: Condition): PredicateDescription => {
  if (value && typeof value === "object") {
    if (PREDICATE_EXPRESSION in value) {
      PredicateHandle.read(value);

      return value[PREDICATE_EXPRESSION];
    }

    if (COLUMN_EXPRESSION in value) {
      return booleanCondition(value as unknown as SelectedColumn);
    }
  }

  throw new Error(
    typeof value === "boolean"
      ? // `a === b`, `!!x`, `!condition`: JavaScript's answer, not SQL's.
        `symmetria: expected a SQL predicate, such as column.is(value): received ${value}. A JavaScript boolean builds no SQL: ===, !== and ! compare and negate in JavaScript, so write column.is(value), column.isNot(value) and not(condition). In a list of conditions false is skipped ("no condition here", which flag && condition gives when the flag is off) and true is refused; to apply a condition only when a value is present write when(value, () => condition) or value && condition`
      : "symmetria: expected a SQL predicate, such as column.is(value)",
  );
};

export const readColumn = (value: SelectedColumn): ExpressionDescription => {
  if (!value || typeof value !== "object" || !(COLUMN_EXPRESSION in value)) {
    throw new Error("symmetria: expected a column or SQL expression");
  }

  return value[COLUMN_EXPRESSION];
};

/**
 * A `customType()` with an `encode` of its own decides what its values are,
 * lists and objects among them: what is bound is what it writes.
 */
const encodesItself = (codec: RuntimeCodec): boolean =>
  codec.sqlType !== undefined && !writesAsBuiltIn(codec);

const isJsonCast = (codec: RuntimeCodec | undefined): boolean =>
  codec?.parameterCast === "jsonb" || codec?.parameterCast === "json";

const NOTHING = {};

/**
 * Whether a list and a plain object are read and written as the language
 * defines them: nothing added an enumerable property to `Object.prototype`,
 * which `for…in` would read too, nor a `toJSON()` to `Array.prototype`.
 */
const plainIsBare = (): boolean => {
  for (const _inherited in NOTHING) {
    return false;
  }

  return typeof (Array.prototype as { toJSON?: unknown }).toJSON !== "function";
};

/** How many lists and objects a search opens inside each other by calls. */
const MAX_CALL_DEPTH = 200;

/**
 * The lists and objects a search has opened, kept once the first is met, for
 * a value that may hold itself: each is then opened once, so a value whose
 * objects refer to each other costs one look at each.
 */
type Opened = { objects: Set<object> | undefined };

/**
 * Of the search under way: `plainIsBare()`, asked once, and the lists and
 * objects that lie deeper than the calls go. They are searched from that
 * stack, so that the depth of a value never ends a search.
 *
 * `budget` is how many lists, objects, items and keys the search may still
 * read. A value that was encoded holds a known number of them; one whose
 * getters answer with new objects each time they are read holds no end of
 * them, and the search of it ends here, as a part that cannot be read does.
 */
let bare = true;
let deeper: object[] | undefined;
let budget = 0;

/**
 * More lists, objects, items and keys than a JSON text of this length can
 * hold (each takes a character at least), with room for what a codec left
 * out of the text; and for a value bound as it is, more items than a
 * statement carries.
 */
const searchBudget = (encoded: unknown): number =>
  typeof encoded === "string" ? 1_000_000 + encoded.length : 10_000_000;

/** Whether a list or object is opened for the first time in this search. */
const firstLook = (value: object, opened: Opened): boolean => {
  const objects = (opened.objects ??= new Set());

  if (objects.has(value)) {
    return false;
  }

  objects.add(value);

  return true;
};

const itemsHoldHandle = (
  items: readonly unknown[],
  opened: Opened | undefined,
  depth: number,
): boolean => {
  budget -= items.length;

  if (budget < 0) {
    return false;
  }

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];

    if (
      typeof item === "object"
        ? item !== null && holdsHandle(item, opened, depth)
        : typeof item === "function" && QUERY_PLAN in item
    ) {
      return true;
    }
  }

  return false;
};

/**
 * Whether a list or a JSON value is or holds, at any depth, a column, an
 * expression, a prepared parameter, a condition, an ordering, a query or a
 * table: the list or object is bound whole, as one parameter, and the handle
 * inside it would be written as `{}` or `null`.
 *
 * It opens what is written and nothing else. A value with a `toJSON()` is
 * written as that returns, so it is not opened. A list and a plain object are
 * read as they are and are no handles themselves: a handle is an instance.
 * Of any other object (a class instance) only the own data properties are
 * read, through their descriptors, so none of its accessors runs. The two
 * common shapes come first: a bulk insert runs this for every jsonb value.
 *
 * A part that cannot be read (a proxy whose trap throws, a getter that fails
 * when it is read again) ends the search of that part only: the rest of the
 * value is still searched. `opened` is given for a value that may hold
 * itself; one written as JSON text holds itself nowhere.
 */
const holdsHandle = (
  value: object,
  opened: Opened | undefined,
  depth: number,
): boolean => {
  if (budget <= 0) {
    return false;
  }

  budget -= 1;

  if (depth > MAX_CALL_DEPTH) {
    (deeper ??= []).push(value);

    return false;
  }

  try {
    const prototype = Object.getPrototypeOf(value);

    if (bare && prototype === Array.prototype) {
      return (
        (!opened || firstLook(value, opened)) &&
        itemsHoldHandle(value as unknown[], opened, depth + 1)
      );
    }

    if (prototype === null || (bare && prototype === Object.prototype)) {
      if (
        typeof (value as { toJSON?: unknown }).toJSON === "function" ||
        (opened && !firstLook(value, opened))
      ) {
        return false;
      }

      for (const key in value) {
        budget -= 1;

        if (budget < 0) {
          return false;
        }

        const item = (value as Record<string, unknown>)[key];

        if (
          typeof item === "object"
            ? item !== null && holdsHandle(item, opened, depth + 1)
            : typeof item === "function" && QUERY_PLAN in item
        ) {
          return true;
        }
      }

      return false;
    }

    if (
      COLUMN_EXPRESSION in value ||
      PREDICATE_EXPRESSION in value ||
      ORDERING_EXPRESSION in value
    ) {
      return true;
    }

    // Bytes hold numbers only.
    if (
      ArrayBuffer.isView(value) ||
      typeof (value as { toJSON?: unknown }).toJSON === "function" ||
      (opened && !firstLook(value, opened))
    ) {
      return false;
    }

    return itemsHoldHandle(
      Object.keys(value).map(
        (key) => Object.getOwnPropertyDescriptor(value, key)?.value,
      ),
      opened,
      depth + 1,
    );
  } catch {
    return false;
  }
};

/**
 * The search of a whole value; `opened` as for `holdsHandle`. It throws
 * nothing. A search inside a search (a getter of the value that builds a
 * query) leaves the outer one as it was.
 */
const valueHoldsHandle = (
  value: object,
  opened: Opened | undefined,
  allowed: number,
): boolean => {
  const outerBare = bare;
  const outerDeeper = deeper;
  const outerBudget = budget;

  bare = plainIsBare();
  deeper = undefined;
  budget = allowed;

  let found = holdsHandle(value, opened, 0);

  while (!found && deeper !== undefined) {
    const part = (deeper as object[]).pop();

    if (part === undefined) {
      break;
    }

    found = holdsHandle(part, opened, 0);
  }

  bare = outerBare;
  deeper = outerDeeper;
  budget = outerBudget;

  return found;
};

export const valueNode = (value: unknown, codec?: RuntimeCodec): ValueNode => {
  if (value && typeof value === "object" && COLUMN_EXPRESSION in value) {
    const node = (value as SelectedColumn)[COLUMN_EXPRESSION].node;

    return node.kind === "placeholder" && codec
      ? freeze({ ...node, codec })
      : node;
  }

  if (value === undefined) {
    throw new Error("symmetria: undefined is not a SQL value");
  }

  // Cloned as a parameter, a handle would bind as `{}`.
  if (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    (PREDICATE_EXPRESSION in value ||
      ORDERING_EXPRESSION in value ||
      QUERY_PLAN in value)
  ) {
    throw new Error(
      QUERY_PLAN in value
        ? "symmetria: a query is not a value; use query.scalar() for its one value, or exists(query) or column.in(query)"
        : `symmetria: ${PREDICATE_EXPRESSION in value ? "a condition" : "an ordering"} is not a value; use it in where or orderBy, or in a sql\`\` template`,
    );
  }

  // Literal shapes instead of spreads: a bulk insert builds one node per value.
  const encoded = cloneParameter(encodeValue(value, codec));

  // A list or an object that is bound as it is, or as its JSON text, may
  // hold a handle; a text its codec wrote in another way holds none, and a
  // customType() that encodes its values itself has had its say.
  if (
    typeof value === "object" &&
    value !== null &&
    (typeof encoded === "string"
      ? isJsonCast(codec)
      : typeof encoded === "object" && encoded !== null) &&
    !(
      codec &&
      (encodesItself(codec) || (codec.element && encodesItself(codec.element)))
    )
  ) {
    if (
      valueHoldsHandle(
        value,
        typeof encoded === "string" ? undefined : { objects: undefined },
        searchBudget(encoded),
      )
    ) {
      throw new Error(
        "symmetria: a prepared parameter, a column or an expression cannot sit inside a list or a JSON value, which is bound whole as one parameter (it would be written as {}); pass the whole list or object as one parameter instead: prepare({ labels: text.array, meta: jsonb() }, …)",
      );
    }
  }

  const cast = codec?.parameterCast;
  const sqlType = codec?.sqlType;

  if (cast) {
    return freeze(
      sqlType
        ? { kind: "parameter", value: encoded, cast, sqlType }
        : { kind: "parameter", value: encoded, cast },
    );
  }

  return freeze(
    sqlType
      ? { kind: "parameter", value: encoded, sqlType }
      : { kind: "parameter", value: encoded },
  );
};

export const readQuery = (query: QueryReference): SelectPlan => {
  const plan =
    query !== null && (typeof query === "object" || typeof query === "function")
      ? (query as Partial<QueryReference>)[QUERY_PLAN]
      : undefined;

  if (!plan?.selection.length) {
    // `exists(db.posts({ where }))`: a query made with options alone, or a
    // table, selects nothing a subquery could return.
    const { root } = plan ?? {};
    const table =
      root && !root.derived && !root.cte && !root.cteReference
        ? root.table
        : undefined;
    const source = `db.${table?.name ?? "posts"}`;
    const field = table?.columns.find((column) => !column.hidden)?.name ?? "id";

    throw new Error(
      `symmetria: a subquery requires selected fields: write ${source}(({ ${field} }) => ({ ${field} }), { where: … }), not ${source}({ where: … }); one field for in() and scalar()`,
    );
  }

  return plan;
};

export class OrderingHandle {
  readonly [ORDERING_EXPRESSION]: OrderingDescription;

  constructor(description: OrderingDescription) {
    this[ORDERING_EXPRESSION] = freeze(description);
  }

  get nullsFirst(): Ordering {
    return ordering({ ...this[ORDERING_EXPRESSION], nulls: "FIRST" });
  }

  get nullsLast(): Ordering {
    return ordering({ ...this[ORDERING_EXPRESSION], nulls: "LAST" });
  }
}

// Outside the types, `column.asc.desc` would read `undefined`, which an
// orderBy takes for "no ordering" and silently drops.
for (const direction of ["asc", "desc", "ascending", "descending"]) {
  Object.defineProperty(OrderingHandle.prototype, direction, {
    get() {
      throw new Error(
        `symmetria: this ordering already has a direction; remove the second one (.${direction})`,
      );
    },
  });
}

export const ordering = (description: OrderingDescription): Ordering =>
  freeze(new OrderingHandle(description)) as unknown as Ordering;

export type ComparisonOperator = Extract<
  PredicateDescription,
  { kind: "comparison" }
>["operator"];

/**
 * `valueNode()` of a value a column is compared with: a value the column's
 * codec rejects names the column. A column of a derived table or CTE is no
 * column of the schema, and an expression is none at all.
 */
const comparedNode = (
  value: unknown,
  description: ExpressionDescription,
  utc?: boolean,
): ValueNode => {
  const { node } = description;
  const source =
    node.kind === "column" &&
    !node.description.binding.derived &&
    !node.description.binding.cte &&
    !node.description.binding.cteReference
      ? node.description
      : undefined;

  // `{ … }` or `[ … ]` where one value of a scalar type is compared: a
  // driver would send its JSON text or "[object Object]", which matches no
  // row. It fails the query when it runs, as a value the codec rejects does.
  if (
    typeof value === "object" &&
    value !== null &&
    !(COLUMN_EXPRESSION in value)
  ) {
    const refused = objectForScalar(
      value,
      expressionSqlType(description),
      description.codec,
      describedValue(description),
      source?.binding.table.name,
      source?.column.name,
    );

    if (refused) {
      dataError(refused);

      return freeze({ kind: "parameter", value: null });
    }
  }

  // now() beside a timestamp without time zone is the UTC time, which the
  // column holds; PostgreSQL would read it in the session's zone. So it
  // would a timestamptz beside a timestamp, and a timestamp beside a
  // timestamptz: the value is converted at UTC.
  const time = utc ? utcValue(value) : utcBeside(description, value);

  if (time) {
    return time;
  }

  // A number, a bigint or a boolean beside a text column (the types refuse
  // it; plain JavaScript does not) is compared as its text, which is what
  // node-postgres sends for it. Bun.SQL sends it with its own type, and
  // PostgreSQL has no `text = integer`. A customType() has a codec and
  // writes its own values. Not beside a prepared parameter declared as
  // text: that one is bare, and takes its type from what else it meets (a
  // number column in the same list), which the number must keep meeting.
  if (
    (typeof value === "number" ||
      typeof value === "bigint" ||
      typeof value === "boolean") &&
    !description.codec &&
    description.node.kind !== "placeholder" &&
    isTextType(expressionSqlType(description))
  ) {
    // Negative zero keeps its sign, as it does when it is written.
    value = Object.is(value, -0) ? "-0" : String(value);
  }

  if (!source) {
    return valueNode(value, description.codec);
  }

  const { binding, column } = source;

  const outer = valueSubject([binding.table.name, column.name]);

  try {
    return valueNode(value, description.codec);
  } finally {
    valueSubject(outer);
  }
};

export const compare = (
  subject: ExpressionDescription,
  operator: ComparisonOperator,
  value: unknown,
): Predicate => {
  if (
    (value === null && operator !== "IS DISTINCT FROM") ||
    value === undefined
  ) {
    throw new Error(
      "symmetria: use is(null) or isNot(null) for NULL comparisons",
    );
  }

  // Where now() meets a timestamp without time zone it is the UTC time, on
  // whichever side it stands; one value is never compared apart.
  const meeting = timeMeeting(subject, [value]);
  const time = meeting === "apart" ? undefined : meeting;
  const description = time?.subject ?? subject;
  let right = comparedNode(value, description, time?.utc[0]);
  let left = description;
  // A text column compared with an enum, uuid or date column: PostgreSQL has
  // no operator for the pair, so the other one compares as text.
  const other =
    value && typeof value === "object" && COLUMN_EXPRESSION in value
      ? readColumn(value as never)
      : undefined;

  if (other) {
    if (isTextType(valueSqlType(description)) && readsAsString(other)) {
      right = castNode(right, "text");
    } else if (readsAsString(description) && isTextType(valueSqlType(other))) {
      left = asText(description);
    }
  }

  const nullable =
    right.kind === "placeholder" &&
    right.nullable &&
    (operator === "=" || operator === "<>");
  const nullLike = NULL_LIKE.has(operator);
  const stored = nullLike && storesJsonNull(left);
  // Bound to null, a nullable parameter makes `<>` a null check, which not()
  // negates as written: its NULLIF() stays. `=` and `@>` keep the plain
  // operand, and the statement makes JSON null answer NULL beside it.
  const bareJson = stored
    ? nullable
      ? undefined
      : jsonComparedBare(operator, right)
    : (operator === "=" || operator === "@>") && comparedBare(left)
      ? "compared"
      : undefined;
  // JSON null is null here as in is(null); `=` matches it to no value
  // either way, so it keeps the plain operand an index can serve. So does
  // a NOT NULL jsonb column wherever its comparison can be written bare.
  const operand =
    nullLike &&
    !(stored && operator === "IS DISTINCT FROM" && distinctBare(right))
      ? jsonNullAsNull(left)
      : left.node;

  const comparison = {
    kind: "comparison" as const,
    left: operand,
    operator,
    // IS DISTINCT FROM reads JSON null on its other side as null too, so two
    // JSON nulls are not distinct, and a parameter bound to JSON null is
    // isDistinctFrom(null).
    right:
      operand !== left.node && DISTINCT.has(operator)
        ? distinctOperand(right)
        : right,
  };

  return predicate(
    nullable
      ? {
          ...comparison,
          nullableParameter: true as const,
          // Bound to null, the comparison is is(null): JSON null counts too.
          nullCheck: readPredicate(nullPredicate(description, false)),
          ...(bareJson ? { bareJson } : {}),
        }
      : bareJson
        ? { ...comparison, bareJson }
        : comparison,
  );
};

export const membership = (
  description: ExpressionDescription,
  values: readonly unknown[] | QueryReference,
  negated: boolean,
): Predicate => {
  if (!Array.isArray(values)) {
    // A column, an expression or a prepared parameter is one value.
    if (values == null || !(QUERY_PLAN in Object(values))) {
      throw new Error(
        `symmetria: ${negated ? "notIn()" : "in()"} takes an array of values or a single-column subquery, not ${COLUMN_EXPRESSION in Object(values) ? "a column, expression or prepared parameter" : values == null ? String(values) : `a ${typeof values === "object" ? "plain object" : typeof values}`}; a prepared query's list has a fixed length, one parameter per item (in([p.first, p.second]))`,
      );
    }

    const query = readQuery(values as QueryReference);

    if (query.selection.length !== 1) {
      throw new Error("symmetria: IN requires a single-column subquery");
    }

    // Text against an enum, uuid or date subquery compares as text.
    const [selected] = query.selection as [ExpressionDescription];
    const textual = isTextType(valueSqlType(description));

    return predicate({
      kind: "membership",
      // As for a list, notIn() reads JSON null as SQL NULL.
      value:
        !textual && isTextType(valueSqlType(selected))
          ? asText(description).node
          : utcForMembership(
              negated ? jsonNullAsNull(description, true) : description.node,
              selected.node,
            ),
      values:
        textual && readsAsString(selected)
          ? freeze({
              ...query,
              selection: freeze([
                freeze({
                  ...selected,
                  node: castNode(selected.node, "text"),
                }),
              ]),
            })
          : query,
      negated,
    });
  }

  // `x IN (…, NULL)` never matches the NULL and `x NOT IN (…, NULL)` matches
  // no row at all.
  if (values.includes(null)) {
    throw new Error(
      `symmetria: ${negated ? "notIn()" : "in()"} lists cannot contain null; combine the list with ${negated ? "isNot(null)" : "is(null)"}`,
    );
  }

  const meeting = timeMeeting(description, values);

  // now() listed with a timestamp and a timestamptz is the UTC time for the
  // one and a moment for the other: each item is compared on its own, which
  // is what IN means.
  if (meeting === "apart") {
    return predicate({
      kind: "group",
      operator: negated ? "AND" : "OR",
      predicates: freeze(
        values.map((value) =>
          readPredicate(compare(description, negated ? "<>" : "=", value)),
        ),
      ),
    });
  }

  const subject = meeting?.subject ?? description;
  const list = {
    kind: "membership" as const,
    value: negated ? jsonNullAsNull(subject) : subject.node,
    values: freeze(
      values.map((value, index) =>
        comparedNode(value, subject, meeting?.utc[index]),
      ),
    ),
    negated,
  };

  return predicate(
    !negated && comparedBare(subject)
      ? { ...list, bareJson: "compared" as const }
      : list,
  );
};

/**
 * JS null written to a non-nullable json/jsonb column: the JSON value `null`,
 * checked by the column's codec (a jsonb(schema) validates it). Nullable
 * columns keep null as SQL NULL.
 */
export const jsonNullNode = (
  codec: RuntimeCodec | undefined,
  sqlType: string,
): ValueNode =>
  freeze({
    kind: "parameter",
    value: codec ? codec.encode(null as never) : "null",
    cast: codec?.parameterCast ?? sqlType,
  });

/** A non-nullable jsonb table column, where JS null is stored as JSON null. */
export const storesJsonNull = (description: ExpressionDescription): boolean =>
  description.node.kind === "column" &&
  description.node.description.column.notNull &&
  !description.node.description.binding.projection &&
  expressionSqlType(description) === "jsonb";

/** `NULLIF(value, 'null'::jsonb)`, built by jsonNullAsNull or written so. */
const withoutJsonNullNode = (node: ValueNode): boolean => {
  if (node.kind !== "raw" || node.parts.length !== 3) {
    return false;
  }

  const [open, , close] = node.parts;

  return (
    typeof open === "string" &&
    open.startsWith("NULLIF(") &&
    typeof close === "string" &&
    close.endsWith(", 'null'::jsonb)")
  );
};

/**
 * A JSON path reads a missing key as SQL NULL and a key holding JSON null as
 * a JSON value; both decode to null, so both count as null in conditions. So
 * do JSON null in a NOT NULL or nullable column (JS null is stored as JSON
 * null in the first; an update can store it in the second), a path carried
 * through a CTE or a derived table, and a JSON scalar subquery.
 *
 * `wraps` marks the places where earlier versions compared the operand bare
 * (a NOT NULL jsonb column, a between() from a bound that may sort below JSON
 * null, a notIn() subquery): a page cursor's shape and schema DDL render the
 * operand alone there, the form those versions wrote, so page cursors they
 * issued stay valid and existing checks and indexes do not change.
 */
const jsonNullAsNull = (
  description: ExpressionDescription,
  wraps?: true,
): ValueNode => {
  const { node } = description;

  if (!isJsonValue(description) || withoutJsonNullNode(node)) {
    return node;
  }

  const json = valueSqlType(description) === "json";

  return (wraps ?? storesJsonNull(description))
    ? freeze({
        kind: "raw",
        parts: freeze([
          json ? "NULLIF((" : "NULLIF(",
          node,
          json ? ")::jsonb, 'null'::jsonb)" : ", 'null'::jsonb)",
        ]),
        sqlType: "jsonb",
        delimited: true,
        wraps: true,
      })
    : freeze({
        kind: "raw",
        parts: freeze([
          "NULLIF(",
          json ? castNode(node, "jsonb") : node,
          ", 'null'::jsonb)",
        ]),
        sqlType: "jsonb",
      });
};

/**
 * Whether a between() bound is a JSON value that sorts above JSON null, so
 * that JSON null answers FALSE as a missing path answers NULL: jsonb sorts an
 * empty top-level array below null, and a bound known only when the query
 * runs (a prepared parameter, a column) may be one.
 */
const sortsAboveJsonNull = (node: ValueNode): boolean => {
  if (node.kind !== "parameter" || node.value === null) {
    return node.kind === "parameter";
  }

  if (typeof node.value !== "string") {
    return false;
  }

  try {
    const value: unknown = JSON.parse(node.value);

    return value !== null && !(Array.isArray(value) && !value.length);
  } catch {
    return false;
  }
};

/** JSON null written as a literal value. */
const jsonNullParameter = (node: ValueNode): boolean =>
  node.kind === "parameter" &&
  typeof node.value === "string" &&
  node.value.trim() === "null";

/**
 * `isDistinctFrom(value)` of a NOT NULL jsonb column with a literal that is
 * neither SQL NULL nor JSON null: the column compared bare holds for JSON
 * null already, as NULL does.
 */
const distinctBare = (right: ValueNode): boolean =>
  right.kind === "parameter" &&
  right.value !== null &&
  !jsonNullParameter(right);

const DISTINCT = new Set<ComparisonOperator>([
  "IS DISTINCT FROM",
  "IS NOT DISTINCT FROM",
]);

/**
 * The other side of `IS DISTINCT FROM` beside a left side that reads JSON
 * null as null: a JSON column, expression or parameter does too. A literal
 * is JSON null only when written so. Earlier versions compared this side
 * bare, so a page cursor's shape and schema DDL render it alone, as those
 * versions wrote it (`wraps`).
 */
const distinctOperand = (right: ValueNode): ValueNode =>
  (right.kind === "parameter" && !jsonNullParameter(right)) ||
  !isJsonValue({ node: right, outputName: "value" })
    ? right
    : jsonNullAsNull({ node: right, outputName: "value" }, true);

/**
 * Whether a NOT NULL jsonb column can be compared bare, which its indexes
 * serve, and how the bare comparison answers JSON null: jsonb sorts JSON
 * null below every value but a top-level `[]`, so `>` and `>=` against a
 * literal above it are FALSE for it (`compared`); other bounds and `<`,
 * `<=`, `<>` may be TRUE (`excluded`). The statement makes JSON null answer
 * NULL either way.
 */
const jsonComparedBare = (
  operator: ComparisonOperator,
  right: ValueNode,
): "compared" | "excluded" | undefined =>
  operator === ">" || operator === ">="
    ? right.kind === "parameter" &&
      right.value !== null &&
      sortsAboveJsonNull(right)
      ? "compared"
      : "excluded"
    : operator === "<" || operator === "<=" || operator === "<>"
      ? "excluded"
      : undefined;

/**
 * A jsonb column or JSON path, which `=`, `@>`, an IN list and between()
 * compare bare, as an index on it or a partial index declared with the same
 * condition is written. JSON null answers FALSE there (TRUE for `=` and `@>`
 * only against JSON null), so the statement adds constant-NULL parts that
 * make that FALSE NULL wherever the comparison stands, as for a missing path
 * (see `bareJsonSql`); a filter drops them.
 */
const comparedBare = (description: ExpressionDescription): boolean =>
  (description.node.kind === "column" ||
    description.node.kind === "jsonPath") &&
  valueSqlType(description) === "jsonb";

/** The operand a `bareJson` comparison or between reads bare: the column inside its NULLIF(). */
export const bareJsonOperand = (node: ValueNode): ValueNode =>
  node.kind === "raw" && node.wraps ? (node.parts[1] as ValueNode) : node;

/**
 * What `'null'::jsonb <operator> literal` answers, which is what a bare
 * comparison answers for a row holding JSON null: jsonb sorts JSON null below
 * every value but a top-level `[]`. Undefined when the other side is known
 * only when the query runs (a prepared parameter, a column).
 */
export const jsonNullAnswer = (
  operator: string,
  right: ValueNode,
): boolean | undefined => {
  if (right.kind !== "parameter" || typeof right.value !== "string") {
    return undefined;
  }

  const text = right.value.trim();
  // JSON null against the literal: equal (0), above `[]` (1), below the rest (-1).
  const order = text === "null" ? 0 : /^\[\s*\]$/.test(text) ? 1 : -1;

  switch (operator) {
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
    case "<>":
      return order !== 0;
    default:
      return undefined;
  }
};

/** A comparison with the JSON null literal, as is(null) of a NOT NULL jsonb column writes it. */
const comparesWithJsonNull = (
  description: Extract<PredicateDescription, { kind: "comparison" }>,
): boolean =>
  description.right.kind === "raw" &&
  description.right.parts.length === 1 &&
  description.right.parts[0] === "'null'::jsonb";

/**
 * The predicate as a query's `not()` negates it. `=`, `in()`, `between` and
 * `contains()` keep the plain JSON operand an index can serve: for JSON null
 * they answer FALSE where a missing path answers NULL, and a filter drops both
 * alike. NOT turns only the FALSE into TRUE, so below a not() those operands
 * read JSON null as SQL NULL, as isNot() and notIn() do, and not(is(x)) leaves
 * out what isNot(x) leaves out. Of a jsonb column or path (`bareJson`) they
 * answer NULL for it already. The same predicate is returned when nothing
 * changes; nested not() and subqueries are compiled on their own. Schema DDL
 * (checks, partial indexes) renders the predicate as written.
 */
export const negatable = (
  description: PredicateDescription,
): PredicateDescription => {
  const operand = (node: ValueNode): ValueNode =>
    jsonNullAsNull({ node, outputName: "value" });

  switch (description.kind) {
    case "group": {
      const predicates = description.predicates.map(negatable);

      return predicates.some(
        (child, position) => child !== description.predicates[position],
      )
        ? freeze({ ...description, predicates: freeze(predicates) })
        : description;
    }
    case "comparison": {
      // `column = 'null'::jsonb` of is(null) is FALSE for every other value.
      // A column compared bare (`bareJson`) answers NULL for JSON null already.
      if (
        description.bareJson ||
        (description.operator !== "=" && description.operator !== "@>") ||
        comparesWithJsonNull(description)
      ) {
        return description;
      }

      const left = operand(description.left);

      return left === description.left
        ? description
        : freeze({ ...description, left });
    }
    case "membership": {
      // Compared bare beside its constant-NULL parts, it answers NULL for
      // JSON null already.
      if (description.bareJson) {
        return description;
      }

      const value = description.negated
        ? description.value
        : operand(description.value);

      return value === description.value
        ? description
        : freeze({ ...description, value });
    }
    case "between": {
      // Compared bare beside its constant-NULL parts, it answers NULL for
      // JSON null already.
      if (description.bareJson) {
        return description;
      }

      const value = operand(description.value);

      return value === description.value
        ? description
        : freeze({ ...description, value });
    }
    default:
      return description;
  }
};

/**
 * The jsonb operand when all that negatable() changes is that one operand of
 * one `=`, `@>`, IN list or between, or undefined. JSON null answers FALSE
 * there and the strict form NULL, so the strict negation is the plain one
 * where the operand is not JSON null, and NULL where it is:
 * `NOT (P) AND (jsonb_typeof(operand) <> 'null' OR NULL)` reads the operand
 * once more but compares it once. A subquery is left out: NULL IN (no rows)
 * is FALSE.
 */
export const negatedJsonOperand = (
  description: PredicateDescription,
): ValueNode | undefined => {
  const node =
    description.kind === "comparison"
      ? description.left
      : description.kind === "membership"
        ? !description.negated &&
          Array.isArray(description.values) &&
          description.values.length
          ? description.value
          : undefined
        : description.kind === "between"
          ? description.value
          : undefined;

  return node &&
    valueSqlType({ node, outputName: "value" }) === "jsonb" &&
    negatable(description) !== description
    ? node
    : undefined;
};

/** Comparisons that tell a NULL operand from a value. */
const NULL_LIKE = new Set<ComparisonOperator>([
  "<>",
  "<",
  "<=",
  ">",
  ">=",
  "IS DISTINCT FROM",
  "IS NOT DISTINCT FROM",
]);

export const nullPredicate = (
  description: ExpressionDescription,
  negated: boolean,
): Predicate => {
  const stored = storesJsonNull(description);
  // A NOT NULL jsonb column checks JSON null by comparison, which its index serves.
  const check: PredicateDescription = {
    kind: "nullCheck",
    value: stored ? description.node : jsonNullAsNull(description),
    negated,
  };

  // SQL NULL still appears through outer joins, so both forms count as null.
  return stored
    ? predicate({
        kind: "group",
        operator: negated ? "AND" : "OR",
        predicates: freeze([
          freeze(check),
          freeze({
            kind: "comparison" as const,
            left: description.node,
            operator: negated ? ("<>" as const) : ("=" as const),
            right: freeze({
              kind: "raw" as const,
              parts: freeze(["'null'::jsonb"]),
              sqlType: "jsonb",
            }),
          }),
        ]),
      })
    : predicate(check);
};

/** The labels of the enum column an expression reads, however far it was projected. */
export const enumerationOf = (
  description: ExpressionDescription,
): readonly string[] | undefined => {
  const source = expressionSource(description).node;

  return source.kind === "column"
    ? source.description.column.enumerationValues
    : undefined;
};

/**
 * Callable equality whose enum labels are predicates (`state.is.published`).
 * Anything else reads the function itself, so `is.call`, `is.name` or a
 * `then` probe behave as on any function.
 */
export const equality = (
  description: ExpressionDescription,
  negated: boolean,
) => {
  // Resolved on the first label read: most uses only call the function.
  let labels: readonly string[] | null | undefined;

  return new Proxy(
    (value: unknown) =>
      value === null
        ? nullPredicate(description, negated)
        : compare(description, negated ? "<>" : "=", value),
    {
      get: (target, name) => {
        if (typeof name !== "string") {
          return Reflect.get(target, name);
        }

        if (labels === undefined) {
          labels = enumerationOf(description) ?? null;
        }

        // A label wins over a function property of the same name, such as an
        // enum member "name" or "length". Without an enum column behind it
        // (a `sql<"a" | "b">` template, say) the labels exist only in the
        // types, so every name the function does not own stays a predicate.
        const member = labels
          ? labels.includes(name)
          : name !== "then" && !(name in target);

        return member
          ? compare(description, negated ? "<>" : "=", name)
          : Reflect.get(target, name);
      },
    },
  );
};

export const jsonPathKeys = (
  path: readonly unknown[],
): readonly (string | number)[] => {
  if (
    !path.length ||
    path.some(
      (part) =>
        typeof part !== "string" &&
        !(typeof part === "number" && Number.isSafeInteger(part) && part >= 0),
    )
  ) {
    throw new Error(
      "symmetria: JSON paths require string keys or nonnegative integer positions",
    );
  }

  return path as readonly (string | number)[];
};

/**
 * A value written inside JSON travels as JSON text, `$n::text::jsonb`, which
 * both drivers bind alike. Without a JSON form (undefined, a function) it
 * would bind NULL, and `jsonb_set` returns NULL for a NULL value.
 */
export const jsonSetCodec: RuntimeCodec = freeze({
  parameterCast: "jsonb",
  encode: (value: unknown) => {
    const text = stringifyJson(value);

    if (typeof text !== "string") {
      throw new Error("symmetria: set() needs a JSON value");
    }

    return text;
  },
  decode: (value: unknown) => value,
});

export const JSON_NULL: ValueNode = freeze({
  kind: "raw",
  parts: freeze(["'null'::jsonb"]),
  sqlType: "jsonb",
});

/** The new value of a `set()` as jsonb, never SQL NULL: null is the JSON value null. */
export const jsonSetValue = (value: unknown): ValueNode => {
  if (value === null) {
    return JSON_NULL;
  }

  if (!(value && typeof value === "object" && COLUMN_EXPRESSION in value)) {
    return valueNode(value, jsonSetCodec);
  }

  const description = readColumn(value as SelectedColumn);
  const sqlType = expressionSqlType(description);
  const node =
    description.node.kind === "placeholder"
      ? valueNode(value, jsonSetCodec)
      : sqlType === "jsonb"
        ? description.node
        : sqlType === "json"
          ? castNode(description.node, "jsonb")
          : freeze({
              kind: "raw" as const,
              parts: freeze(["to_jsonb(", description.node, ")"]),
              sqlType: "jsonb",
            });

  return freeze({ kind: "coalesce", values: freeze([node, JSON_NULL]) });
};

/** What opens the SQL of a `set()`: the changed document, or the document as it is. */
const SET_OR_KEPT = "COALESCE(";

/**
 * The parts of an earlier `set()` that the next one in a chain goes on from:
 * its `jsonb_set(…)` and the document the chain started with. Inside the next
 * `jsonb_set(…)` the earlier one stands in parentheses, as raw SQL does.
 */
const earlierSet = (
  node: ValueNode,
): { updated: ValueNode; document: ValueNode } | undefined =>
  node.kind === "raw" && node.wraps && node.parts[0] === SET_OR_KEPT
    ? {
        updated: freeze({
          kind: "raw" as const,
          parts: (node.parts[1] as Extract<ValueNode, { kind: "raw" }>).parts,
          sqlType: "jsonb",
        }),
        document: node.parts[3] as ValueNode,
      }
    : undefined;

export const HANDLE_MEMO = Symbol("symmetria.query.memo");

export type HandleMemo = {
  is?: unknown;
  isNot?: unknown;
  ascending?: Ordering;
  descending?: Ordering;
};

/**
 * Column handles share one prototype; an instance owns only its description and
 * a memo for the accessor results. Objects created from a handle inherit both.
 */
export class ColumnHandle {
  readonly [COLUMN_EXPRESSION]: ExpressionDescription;
  readonly [HANDLE_MEMO]: HandleMemo;

  constructor(description: ExpressionDescription) {
    this[COLUMN_EXPRESSION] = freeze(description);
    this[HANDLE_MEMO] = {};
  }

  get is(): unknown {
    return (this[HANDLE_MEMO].is ??= equality(this[COLUMN_EXPRESSION], false));
  }

  get isNot(): unknown {
    return (this[HANDLE_MEMO].isNot ??= equality(
      this[COLUMN_EXPRESSION],
      true,
    ));
  }

  get ascending(): Ordering {
    return (this[HANDLE_MEMO].ascending ??= ordering({
      expression: this[COLUMN_EXPRESSION],
      direction: "ASC",
    }));
  }

  get descending(): Ordering {
    return (this[HANDLE_MEMO].descending ??= ordering({
      expression: this[COLUMN_EXPRESSION],
      direction: "DESC",
    }));
  }

  /** Short for `ascending`. */
  get asc(): Ordering {
    return this.ascending;
  }

  /** Short for `descending`. */
  get desc(): Ordering {
    return this.descending;
  }

  match(branches: Record<string, unknown>) {
    return matchExpression(this[COLUMN_EXPRESSION], branches);
  }

  path(...path: (string | number)[]) {
    return createExpression(
      jsonPathDescription(this[COLUMN_EXPRESSION], jsonPathKeys(path)),
    );
  }

  set(path: unknown, value: unknown) {
    const description = this[COLUMN_EXPRESSION];

    if (valueSqlType(description) !== "jsonb") {
      throw new Error(
        "symmetria: set() replaces a key inside a jsonb column or expression",
      );
    }

    // Validate the exact keys we bind, including any gaps in the path.
    const keys = jsonPathKeys(Array.isArray(path) ? [...path] : [path]);
    const earlier = earlierSet(description.node);

    // `COALESCE(jsonb_set(NULLIF(document, 'null'::jsonb), …), document)`:
    // jsonb_set() fails on a scalar, and a document that is JSON null is no
    // more a place to set a key in than one that is SQL NULL, so it is read
    // as NULL there and the document comes back as it is. A chain reads the
    // document twice, however long it is. Both wrappers are marked `wraps`,
    // so a page cursor's shape and schema DDL keep the bare jsonb_set() that
    // earlier versions wrote. The keys are written like those of path(): as
    // text literals in a statement, bound in a page cursor's shape.
    return createExpression({
      ...description,
      node: freeze({
        kind: "raw",
        parts: freeze([
          SET_OR_KEPT,
          freeze({
            kind: "raw" as const,
            parts: freeze([
              "jsonb_set(",
              earlier?.updated ?? jsonNullAsNull(description, true),
              ", ARRAY[",
              ...keys.flatMap((key, position) => [
                ...(position ? [", "] : []),
                freeze({
                  kind: "parameter" as const,
                  value: String(key),
                  pathKey: true as const,
                }),
                "::text",
              ]),
              "], ",
              jsonSetValue(value),
              ", true)",
            ]),
            sqlType: "jsonb",
            delimited: true as const,
          }),
          ", ",
          earlier?.document ?? description.node,
          ")",
        ]),
        sqlType: "jsonb",
        wraps: true,
      }),
    });
  }

  contains(value: unknown) {
    const description = this[COLUMN_EXPRESSION];

    refuseTextContains(description);

    const sqlType = valueSqlType(description);
    const json = sqlType === "json" || sqlType === "jsonb";

    // A containment operand is a partial JSON value: serialize it without the column's schema validation.
    return compare(
      json ? { ...description, codec: codecFor(sqlType)! } : description,
      "@>",
      value,
    );
  }

  overlaps(value: unknown) {
    const description = this[COLUMN_EXPRESSION];

    if (valueSqlType(description).endsWith("[]")) {
      return compare(description, "&&", value);
    }

    return predicate({
      kind: "has",
      value: description.node,
      element: valueNode(value, description.codec),
      json: true,
      overlap: true,
    });
  }

  has(value: unknown) {
    const description = this[COLUMN_EXPRESSION];
    const type = valueSqlType(description);
    const json = !type.endsWith("[]");

    // A PostgreSQL array, asked for null (the types refuse it; plain
    // JavaScript does not). An array of jsonb stores a JS null as JSON null,
    // which is a value and is found as one. In any other array
    // `NULL = ANY(array)` is never true, so the question would silently
    // match no row.
    if (value === null && !json) {
      if (type !== "jsonb[]") {
        throw new Error(
          "symmetria: has(null) matches no row: PostgreSQL finds no NULL with = ANY(array). For the arrays that hold a NULL element write sql`array_position(${column}, NULL) IS NOT NULL` in the filter",
        );
      }

      return predicate({
        kind: "has",
        value: description.node,
        element: jsonNullNode(description.codec?.element, "jsonb"),
      });
    }

    const element =
      !json && type.startsWith("timestamp")
        ? timeWritten(
            value,
            { sqlType: type.slice(0, -2) },
            description.codec?.element,
          )
        : undefined;

    return predicate({
      kind: "has",
      value: description.node,
      element:
        element ??
        valueNode(
          value,
          json
            ? jsonValueCodec(jsonPathTarget(description, 0))
            : description.codec?.element,
        ),
      ...(json ? { json: true } : {}),
    });
  }

  length() {
    const description = this[COLUMN_EXPRESSION];

    return createExpression<number, string>({
      outputName: description.outputName,
      node: freeze({
        kind: "arrayLength",
        value: description.node,
        ...(!valueSqlType(description).endsWith("[]")
          ? { json: true as const }
          : {}),
      }),
    });
  }

  /** A searchDocument() carries its own configuration; queries against it default to the same one. */
  private searchConfiguration(language: string | undefined): string {
    const node = this[COLUMN_EXPRESSION].node;

    return searchLanguage(
      language ?? (node.kind === "tsvector" ? node.language : undefined),
    );
  }

  search(query: unknown, options: SearchOptions = {}) {
    return predicate({
      kind: "search",
      value: asText(this[COLUMN_EXPRESSION]).node,
      query: valueNode(query),
      language: this.searchConfiguration(options.language),
      mode: searchMode(options.mode),
    });
  }

  searchRank(query: unknown, options: SearchRankOptions = {}) {
    return createExpression<number, "searchRank">({
      outputName: "searchRank",
      codec: codecFor("real")!,
      node: freeze({
        kind: "searchRank",
        value: asText(this[COLUMN_EXPRESSION]).node,
        query: valueNode(query),
        language: this.searchConfiguration(options.language),
        mode: searchMode(options.mode),
        ...rankOptions(options),
      }),
    });
  }

  searchHeadline(query: unknown, options: SearchHeadlineOptions = {}) {
    const description = this[COLUMN_EXPRESSION];

    if (valueSqlType(description) === "tsvector") {
      throw new Error(
        "symmetria: searchHeadline() highlights text; call it on the text column, not on a tsvector",
      );
    }

    return createExpression<string | null, "searchHeadline">({
      outputName: "searchHeadline",
      node: freeze({
        kind: "searchHeadline",
        value: asText(description).node,
        query: valueNode(query),
        language: searchLanguage(options.language),
        mode: searchMode(options.mode),
        options: headlineOptions(options),
      }),
    });
  }

  private distance(operator: VectorOperator, name: string, query: unknown) {
    const description = this[COLUMN_EXPRESSION];

    if (!isVectorType(valueSqlType(description))) {
      throw new Error(
        "symmetria: distance operators require a vector column or expression",
      );
    }

    const right = valueNode(query, description.codec);

    return createExpression<number, string>({
      outputName: name,
      node: freeze({
        kind: "binary",
        left: description.node,
        operator,
        // A bound vector is read once: `(SELECT $1::text::vector)` is
        // evaluated before the scan. Written bare, a plan PostgreSQL reuses
        // for every value (a kept statement after five runs) converts the
        // text again for each row it compares, about 50 µs for 1024 numbers.
        right:
          right.kind === "parameter" || right.kind === "placeholder"
            ? freeze({
                kind: "raw",
                parts: freeze(["(SELECT ", right, ")"]),
                sqlType: expressionSqlType(description),
                composed: true,
                delimited: true,
                readOnce: true,
              })
            : right,
        sqlType: "double precision",
      }),
      // Inside JSON (a nested result, $batch) a NaN distance is the text "NaN".
      codec: codecFor("double precision")!,
    });
  }

  l2Distance(query: unknown) {
    return this.distance("<->", "l2Distance", query);
  }

  cosineDistance(query: unknown) {
    return this.distance("<=>", "cosineDistance", query);
  }

  innerProduct(query: unknown) {
    return this.distance("<#>", "innerProduct", query);
  }

  l1Distance(query: unknown) {
    return this.distance("<+>", "l1Distance", query);
  }

  as(name: string) {
    if (!name.length) {
      throw new Error("symmetria: column aliases must be nonempty strings");
    }

    return createExpression({ ...this[COLUMN_EXPRESSION], outputName: name });
  }

  above(value: unknown) {
    return compare(this[COLUMN_EXPRESSION], ">", value);
  }

  atLeast(value: unknown) {
    return compare(this[COLUMN_EXPRESSION], ">=", value);
  }

  below(value: unknown) {
    return compare(this[COLUMN_EXPRESSION], "<", value);
  }

  atMost(value: unknown) {
    return compare(this[COLUMN_EXPRESSION], "<=", value);
  }

  isDistinctFrom(value: unknown) {
    return compare(this[COLUMN_EXPRESSION], "IS DISTINCT FROM", value);
  }

  in(values: readonly unknown[] | QueryReference) {
    // `id.in(1, 2)`: one list is what it takes. The values themselves are
    // what gives the form away, never a number of arguments: a list passed
    // through `map()` comes with an index and the array after it.
    if (
      typeof values !== "object" &&
      typeof values !== "function" &&
      values !== undefined
    ) {
      // An error path: a rest parameter would cost every call an array.
      throw variadicList("in", Array.from(arguments));
    }

    return membership(this[COLUMN_EXPRESSION], values, false);
  }

  notIn(values: readonly unknown[] | QueryReference) {
    if (
      typeof values !== "object" &&
      typeof values !== "function" &&
      values !== undefined
    ) {
      // An error path: a rest parameter would cost every call an array.
      throw variadicList("notIn", Array.from(arguments));
    }

    return membership(this[COLUMN_EXPRESSION], values, true);
  }

  between(lower: unknown, upper: unknown) {
    // `between([1, 5])` or one bound alone: the other would be undefined.
    if (arguments.length < 2 || upper === undefined) {
      throw new Error(
        `symmetria: between() takes two bounds, between(lower, upper)${Array.isArray(lower) ? ", not a list: write between(1, 5)" : ""}; for one bound use atLeast(value) or atMost(value)`,
      );
    }

    const subject = this[COLUMN_EXPRESSION];
    const meeting = timeMeeting(subject, [lower, upper]);

    // now() between a timestamp and a timestamptz is the UTC time for the
    // one and a moment for the other: the two bounds are compared on their
    // own, which is what BETWEEN means.
    if (meeting === "apart") {
      return predicate({
        kind: "group",
        operator: "AND",
        predicates: freeze([
          readPredicate(compare(subject, ">=", lower)),
          readPredicate(compare(subject, "<=", upper)),
        ]),
      });
    }

    const description = meeting?.subject ?? subject;
    const bound = comparedNode(lower, description, meeting?.utc[0]);
    // Only from a bound above JSON null does it answer FALSE for JSON null.
    const json = isJsonValue(description) && !sortsAboveJsonNull(bound);
    const value = json ? jsonNullAsNull(description, true) : description.node;
    // A jsonb column or path is read bare, which its index serves, with JSON
    // null left out beside it: from a bound above JSON null, BETWEEN is
    // FALSE for it.
    const bare = comparedBare(description);

    return predicate({
      kind: "between",
      value,
      lower: bound,
      upper: comparedNode(upper, description, meeting?.utc[1]),
      ...(bare
        ? { bareJson: json ? ("excluded" as const) : ("compared" as const) }
        : {}),
    });
  }

  like(pattern: string) {
    return compare(
      asText(jsonScalar(this[COLUMN_EXPRESSION])),
      "LIKE",
      pattern,
    );
  }

  ilike(pattern: string) {
    return compare(
      asText(jsonScalar(this[COLUMN_EXPRESSION])),
      "ILIKE",
      pattern,
    );
  }

  /** `startsWith(text)`: `column LIKE 'text%'`, the text matched literally. */
  startsWith(value: unknown, options?: unknown) {
    return matchText(this[COLUMN_EXPRESSION], "startsWith", value, options);
  }

  /** `endsWith(text)`: `column LIKE '%text'`, the text matched literally. */
  endsWith(value: unknown, options?: unknown) {
    return matchText(this[COLUMN_EXPRESSION], "endsWith", value, options);
  }

  /** `includes(text)`: `column LIKE '%text%'`, the text matched literally. */
  includes(value: unknown, options?: unknown) {
    return matchText(this[COLUMN_EXPRESSION], "includes", value, options);
  }

  toLowerCase() {
    return textFunction(this[COLUMN_EXPRESSION], "toLowerCase", "lower");
  }

  toUpperCase() {
    return textFunction(this[COLUMN_EXPRESSION], "toUpperCase", "upper");
  }

  trim() {
    return textFunction(this[COLUMN_EXPRESSION], "trim", "btrim");
  }

  trimStart() {
    return textFunction(this[COLUMN_EXPRESSION], "trimStart", "ltrim");
  }

  trimEnd() {
    return textFunction(this[COLUMN_EXPRESSION], "trimEnd", "rtrim");
  }

  concat(...parts: unknown[]) {
    return concatText(this[COLUMN_EXPRESSION], parts);
  }

  replaceAll(from: unknown, to: unknown) {
    return replaceText(this[COLUMN_EXPRESSION], from, to);
  }

  /** Numbers add; a date or a timestamp moves by an interval (`"7 days"`). */
  plus(value: unknown) {
    const description = this[COLUMN_EXPRESSION];
    const type = movedType(description);

    return type
      ? moved(description, type, "+", value)
      : arithmetic(description, "+", value);
  }

  minus(value: unknown) {
    const description = this[COLUMN_EXPRESSION];
    const type = movedType(description);

    return type
      ? moved(description, type, "-", value)
      : arithmetic(description, "-", value);
  }

  multiply(value: unknown) {
    return arithmetic(this[COLUMN_EXPRESSION], "*", value);
  }

  divide(value: unknown) {
    return arithmetic(this[COLUMN_EXPRESSION], "/", value);
  }

  quotient(value: unknown) {
    return arithmetic(this[COLUMN_EXPRESSION], "quotient", value);
  }

  /**
   * What a JavaScript operator reads the handle through: `views > 10`,
   * `price + tax`, `` `${first} ${last}` ``. It would compare or join the
   * text "[object Object]", and a `where` callback that returns the `false`
   * of such a comparison filters nothing. Nothing in the library reads a
   * handle this way.
   */
  [Symbol.toPrimitive](hint: string): never {
    throw operatorOnColumn(describedValue(this[COLUMN_EXPRESSION]), hint);
  }
}

// `views.gt(10)`, `id.eq(1)`: the methods other query builders give a
// column, inherited so that calling one says which method it is here.
Object.setPrototypeOf(
  ColumnHandle.prototype,
  foreignMethods(
    Object.prototype,
    (self) =>
      self && typeof self === "object" && COLUMN_EXPRESSION in self
        ? describedValue((self as SelectedColumn)[COLUMN_EXPRESSION])
        : "a column",
    FOREIGN_COLUMN_METHODS,
  ),
);

export const createExpression = <
  Value = unknown,
  OutputName extends string = string,
  Traits = {},
>(
  description: ExpressionDescription<OutputName>,
): QueryColumn<Value, OutputName, Traits> =>
  freeze(new ColumnHandle(description)) as unknown as QueryColumn<
    Value,
    OutputName,
    Traits
  >;

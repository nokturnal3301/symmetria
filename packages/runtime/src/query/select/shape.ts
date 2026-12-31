/** applyShape(): evaluates one projection callback with its options into a plan. */
import { freeze } from "../plan/freeze";
import {
  COLUMN_EXPRESSION,
  createExpression,
  isPredicate,
  notNullPredicate,
  readColumn,
  type ExpressionDescription,
  type Ordering,
  type Parameter,
  type SelectedColumn,
  type ValueNode,
} from "../expressions";
import {
  ColumnHandle,
  pauseCollecting,
  resumeCollecting,
  startCollecting,
  stopCollecting,
  unusedConditions,
  type BuiltConditions,
} from "../expressions/core";
import { listForScalar, operatorObject, written } from "../expressions/idioms";
import {
  QUERY_PLAN,
  containsBinding,
  type RowLockOptions,
  type SelectPlan,
  type TableBinding,
} from "../plan/types";
import { expressionSqlType } from "../plan/metadata";
import { childNodes } from "../plan/traverse";
import { writesAsBuiltIn, type RuntimeCodec } from "../codecs";
import { canonicalType } from "../codecs/type-names";
import { isVectorType } from "../../schema/column";
import { SHAPE_SOURCE, shapeExpressions } from "./projections";
import {
  countValue,
  evaluateContext,
  lockPlan,
  readOrdering,
  readSelection,
  shapeFrame,
  validateNode,
  type FieldMistake,
} from "./scope";
import {
  localJoin,
  readShapePredicates,
  type LocalJoinInput,
  type ShapeCallback,
  type ShapePredicate,
  FULL_JOIN,
} from "./joins";
import type { QueryContext } from "./registry";
import {
  RELATION_SOURCE,
  type ProjectionObject,
  type QueryOptions,
  type RuntimeScope,
} from "./types";

const emptyShape = () => ({});

/** The shape a relation is read with when a projection returns it by its name. */
const wholeRow = (row: unknown): unknown => row;

/**
 * A relation, filtered or not: its handle is a function whose prototype
 * answers for the relation's symbol.
 */
const isRelation = (
  value: unknown,
): value is (shape: typeof wholeRow) => SelectedColumn =>
  typeof value === "function" && RELATION_SOURCE in value;

/** A nested object of fields, as `readSelection` reads one: no handle, query or list. */
const fieldsObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);

  return (
    (prototype === Object.prototype || prototype === null) &&
    !(COLUMN_EXPRESSION in value) &&
    !(QUERY_PLAN in value) &&
    !isPredicate(value)
  );
};

/**
 * A relation returned by its name is the related row: `assignee` reads what
 * `assignee((user) => user)` reads, the row's own columns and computed
 * fields, as an object (or null) for a to-one relation and a list for a
 * to-many one; a filtered relation, `posts({ where })`, keeps its filter.
 * Read while the callback's frame is still open, as the call it stands for
 * would be. The same object comes back when it names no relation.
 */
const namedRelations = (projection: unknown): unknown => {
  if (!projection || typeof projection !== "object") {
    return projection;
  }

  // Most projections hold columns and expressions alone: one look at each
  // value, and nothing is copied.
  const values = Object.values(projection);
  let candidate = false;

  for (let position = 0; position < values.length; position += 1) {
    const value = values[position];

    if (
      typeof value === "function"
        ? RELATION_SOURCE in value
        : typeof value === "object" &&
          value !== null &&
          !(COLUMN_EXPRESSION in value)
    ) {
      candidate = true;
      break;
    }
  }

  if (!candidate || !fieldsObject(projection)) {
    return projection;
  }

  let resolved: Record<string, unknown> | undefined;

  for (const [name, value] of Object.entries(projection)) {
    const field = isRelation(value)
      ? value(wholeRow)
      : fieldsObject(value)
        ? namedRelations(value)
        : value;

    if (field !== value) {
      (resolved ??= { ...projection })[name] = field;
    }
  }

  return resolved ?? projection;
};

/** The methods of a relation that are calls, as `comments.count()` is. */
const RELATION_CALLS: Readonly<Record<string, string>> = Object.freeze({
  count: "()",
  exists: "()",
  some: "(…)",
  none: "(…)",
  every: "(…)",
  as: '("name")',
  sum: ".<column>",
  average: ".<column>",
  minimum: ".<column>",
  maximum: ".<column>",
});

/** How each tool is called, where it is not `tool(…)`. */
const TOOL_CALLS: Readonly<Record<string, string>> = Object.freeze({
  count: "()",
  now: "()",
  today: "()",
  rowNumber: "().over(…)",
  rank: "().over(…)",
  denseRank: "().over(…)",
});

const manyRelation = (
  relation: TableBinding["table"]["relations"][number],
): boolean =>
  relation.kind === "many" ||
  relation.kind === "through" ||
  (relation.kind === "condition" && relation.many);

/**
 * What a field that is a function or undefined was meant to be, in the words
 * it was written with: a tool or a relation's method without its call
 * (`comments.count`), a column's method without its call, or a column read
 * through a to-many relation (`posts.title`, which JavaScript reads as
 * undefined).
 */
const fieldMistake =
  (binding: TableBinding, context: QueryContext): FieldMistake =>
  (name, value) => {
    const field = `symmetria: projection field "${name}"`;

    if (value === undefined) {
      // Which relation was read is not known here: a list has no columns.
      const many = binding.table.relations
        .filter(manyRelation)
        .map((relation) => relation.name);

      return many.length
        ? `${field} is undefined; selected fields must be SQL expressions, objects or selected queries. A to-many relation (${many.join(", ")}) is a list and has no column paths, so ${many[0]}.<column> is undefined: select from it, as in ${many[0]}((row) => ({ … })), or return it by its name for its rows`
        : undefined;
    }

    if (typeof value !== "function") {
      return undefined;
    }

    for (const [tool, expression] of Object.entries(shapeExpressions)) {
      if (expression === value) {
        return `${field}: ${tool} is a function: write ${tool}${TOOL_CALLS[tool] ?? "(…)"}`;
      }
    }

    const source = context.columns(binding) as Record<string, unknown>;

    for (const relation of binding.table.relations) {
      const handle = source[relation.name];

      if (typeof handle !== "function") {
        continue;
      }

      for (const [method, call] of Object.entries(RELATION_CALLS)) {
        if ((handle as unknown as Record<string, unknown>)[method] === value) {
          return `${field}: ${relation.name}.${method} is a function: write ${relation.name}.${method}${call}`;
        }
      }
    }

    for (const method of Object.getOwnPropertyNames(ColumnHandle.prototype)) {
      if (
        method !== "constructor" &&
        Object.getOwnPropertyDescriptor(ColumnHandle.prototype, method)
          ?.value === value
      ) {
        return `${field}: ${method} is a column's method, not a value: call it on its column, as in column.${method}(…)`;
      }
    }

    // A method of a relation reached another way (a filtered relation, a
    // relation of a related row) still carries its name.
    const { name: written } = value as { name?: unknown };

    return typeof written === "string" &&
      written !== name &&
      Object.hasOwn(RELATION_CALLS, written)
      ? `${field}: ${written} is a relation's method, not a value: call it, as in relation.${written}${RELATION_CALLS[written]}`
      : undefined;
  };

/**
 * Whether a field aggregates the query's own rows: an aggregate outside a
 * window. A relation's aggregate is a subquery, which is not entered, and
 * `count().over(…)` keeps its rows.
 */
const aggregatesRows = (node: ValueNode): boolean => {
  switch (node.kind) {
    case "aggregate":
      return true;
    // Most fields are a column: nothing to walk.
    case "column":
    case "parameter":
    case "placeholder":
    case "window":
    case "relativeWindow":
      return false;
    default:
      return childNodes(node).some(aggregatesRows);
  }
};

/**
 * Whether a field reads a column of the query's own sources for every row:
 * outside an aggregate, and outside a window and hand-written SQL, either of
 * which may be what aggregates it.
 */
const readsRowColumn = (node: ValueNode, plan: SelectPlan): boolean => {
  switch (node.kind) {
    case "column":
      return containsBinding(plan.bindings, node.description.binding);
    case "aggregate":
    case "window":
    case "relativeWindow":
      return false;
    case "raw":
      if (!node.composed) {
        return false;
      }

      break;
    default:
      break;
  }

  return childNodes(node).some((child) => readsRowColumn(child, plan));
};

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** The `groupBy` that groups by the named fields, as it would be written. */
const groupByOf = (fields: readonly ExpressionDescription[]): string => {
  const columns = fields.every(
    ({ node, outputName }) =>
      node.kind === "column" &&
      node.description.column.name === outputName &&
      IDENTIFIER.test(outputName),
  );
  const names = fields.map(({ outputName }) => outputName);

  return columns
    ? `groupBy: ({ ${names.join(", ")} }) => [${names.join(", ")}]`
    : `groupBy: (_, { selected }) => [${names.map((name) => (IDENTIFIER.test(name) ? `selected.${name}` : `selected[${JSON.stringify(name)}]`)).join(", ")}]`;
};

/**
 * An aggregate makes one row of all the rows, so a plain column selected
 * beside it has no single value: PostgreSQL refuses the query unless the
 * column is grouped by. Refused before any SQL is written, with the fields
 * and the `groupBy` to add: where the query is used (compiled, run, or
 * placed inside another query), since a later call may still add the
 * `groupBy` (`const q = db.posts(shape); q({ groupBy })`). Silent where
 * hand-written SQL may hold the aggregate, or the column inside one. The
 * shape of `aggregate()` is all the grouping there will be, and is not
 * checked: a plain column beside an aggregate is PostgreSQL's to refuse
 * there.
 */
export const refuseUngrouped = (plan: SelectPlan): void => {
  if (plan.grouping.length) {
    return;
  }

  // Every query with fields passes here: a plain loop, and for most of them
  // nothing more.
  const { selection } = plan;
  let aggregate: ExpressionDescription | undefined;

  for (let position = 0; position < selection.length; position += 1) {
    if (aggregatesRows(selection[position]!.node)) {
      aggregate = selection[position];
      break;
    }
  }

  if (!aggregate) {
    return;
  }

  const plain = plan.selection.filter(({ node }) => readsRowColumn(node, plan));

  if (!plain.length) {
    return;
  }

  const names = plain.map(({ outputName }) => `"${outputName}"`);
  const one = names.length === 1;
  const nested = plain.some(
    ({ node }) => node.kind === "jsonObject" || node.kind === "jsonRows",
  );

  throw new Error(
    `symmetria: ${one ? `field ${names[0]} is a value` : `fields ${names.slice(0, -1).join(", ")} and ${names.at(-1)} are values`} of each row, selected beside the aggregate "${aggregate.outputName}" without a groupBy; ${nested ? `add a groupBy with the columns ${one ? "it reads" : "they read"}` : `add ${groupByOf(plain)}`}, or aggregate ${one ? "it" : "them"} too (minimum(), maximum())`,
  );
};

const queryOptionNames = new Set<keyof QueryOptions<never, never>>([
  "where",
  "orderBy",
  "limit",
  "offset",
  "groupBy",
  "having",
  "distinct",
  "forUpdate",
  "forShare",
]);

/** What the query options of other libraries are here. */
const FOREIGN_OPTIONS: Readonly<Record<string, string>> = Object.freeze({
  take: "write limit",
  top: "write limit",
  skip: "write offset",
  order: "write orderBy",
  order_by: "write orderBy",
  sort: "write orderBy",
  filter: "write where",
  group: "write groupBy",
  select:
    "the fields are chosen by the projection, the first argument: db.posts(({ title, author }) => ({ title, author: author.name }), { where: … })",
  include:
    "a relation is selected in the projection, the first argument: db.posts(({ title, author, comments }) => ({ title, author, comments: comments(({ body }) => ({ body })) }))",
  with: "a relation is selected in the projection, the first argument: db.posts(({ title, author }) => ({ title, author }))",
  columns:
    "the fields are chosen by the projection, the first argument: db.posts(({ id, title }) => ({ id, title }))",
  cursor:
    "pages are read with query.page({ size: 20, after: cursor }) on a query with an orderBy",
  data: "the values of a write are its first argument: update({ … }, { where })",
});

/** The message for an option the query does not have. */
const unknownOption = (name: string): Error =>
  new Error(
    `symmetria: unknown query option "${name}"${Object.hasOwn(FOREIGN_OPTIONS, name) ? `: ${FOREIGN_OPTIONS[name]}` : ""}; the options are ${[...queryOptionNames].join(", ")}`,
  );

/**
 * The options that also receive the projection's fields. A WHERE runs before
 * aggregates and windows exist, so `where` reads the source columns only.
 */
const selectedOptionNames: ReadonlySet<string> = new Set([
  "orderBy",
  "groupBy",
  "having",
]);

/** A nested object, collection or relation: several values, not one to sort or group by. */
const nestedField = (value: unknown): boolean => {
  if (!value || typeof value !== "object" || !(COLUMN_EXPRESSION in value)) {
    return true;
  }

  const { kind } = readColumn(value as SelectedColumn).node;

  return kind === "jsonRows" || kind === "jsonObject";
};

/**
 * The third argument of `orderBy`, `groupBy` and `having` callbacks: the
 * fields the projection callback returned, as the same expressions, so a
 * computed field is written once. Without new fields it is the selection the
 * query already has. Nested results and unknown names fail when they are read.
 */
const selectedFields = (
  projection: unknown,
  plan: SelectPlan,
): Record<string, unknown> => {
  const returned =
    projection && typeof projection === "object" && !Array.isArray(projection)
      ? (projection as Record<string, unknown>)
      : {};
  const fields: Record<string, unknown> = Object.keys(returned).length
    ? returned
    : Object.fromEntries(
        plan.selection.map((expression) => [
          expression.outputName,
          createExpression(expression),
        ]),
      );

  return new Proxy(fields, {
    get: (target, name) => {
      if (typeof name !== "string") {
        return Reflect.get(target, name);
      }

      if (!Object.hasOwn(target, name)) {
        throw new Error(
          `symmetria: "${name}" is not a selected field; the third callback argument holds the projection's fields: ${Object.keys(target).join(", ") || "none"}`,
        );
      }

      if (nestedField(target[name])) {
        throw new Error(
          `symmetria: selected field "${name}" is a nested result; orderBy, groupBy and having take scalar fields`,
        );
      }

      return target[name];
    },
  });
};

/** `{ state: "draft" }`, not a predicate, an ordering or any other handle. */
export const plainRecord = (value: unknown): value is Record<string, unknown> =>
  !!value &&
  typeof value === "object" &&
  Object.getPrototypeOf(value) === Object.prototype &&
  !Object.getOwnPropertySymbols(value).length;

/** The keys other libraries combine conditions with inside a filter object. */
const LOGICAL_KEYS: ReadonlySet<string> = new Set([
  "OR",
  "AND",
  "NOT",
  "$or",
  "$and",
  "$not",
  "$nor",
]);

/**
 * `where: { author: { name: "Ada" } }` as the callback that says it:
 * `author.name.is("Ada")`. Prisma's `is` wrapper is the relation itself and
 * `some`, `none` and `every` are the relation's methods of the same names.
 */
const relationFilter = (relation: string, given: unknown): string => {
  if (!plainRecord(given) || !Object.keys(given).length) {
    return `${relation}.<column>.is(value)`;
  }

  const conditions = Object.entries(given).map(([name, value]) => {
    if (name === "is" && plainRecord(value)) {
      return relationFilter(relation, value);
    }

    if (name === "some" || name === "none" || name === "every") {
      return `${relation}.${name}((row) => …)`;
    }

    return plainRecord(value)
      ? relationFilter(`${relation}.${name}`, value)
      : `${relation}.${name}.is(${written(value)})`;
  });

  return conditions.length === 1
    ? conditions[0]!
    : `[${conditions.join(", ")}]`;
};

/** A column of the source by key, for the object forms of `where` and `orderBy`. */
const sourceColumn = (
  columns: RuntimeScope[string],
  option: string,
  key: string,
  /** What the key was given, for the callback an error writes. */
  given?: unknown,
): RuntimeScope[string][string] => {
  // Prisma's `where: { OR: [...] }` and Mongo's `{ $or: [...] }`.
  if (LOGICAL_KEYS.has(key) && !Object.hasOwn(columns, key)) {
    throw new Error(
      `symmetria: ${option}: "${key}" is not a column: the object form of ${option} compares columns for equality and has no OR, AND or NOT. Combine conditions in a callback with or(), and() and not(): ${option}: ({ id, title }, { or }) => or(id.is(1), title.is("x")); a list of conditions is AND`,
    );
  }

  // An unknown key throws here, with the closest known name; a name every
  // object has (constructor, toString) reads through as no column.
  const column =
    Object.hasOwn(columns, key) || !(key in Object.prototype)
      ? columns[key]
      : undefined;

  if (column === undefined) {
    throw new Error(
      `symmetria: ${option}: "${key}" is not a column; the object form takes column names`,
    );
  }

  if (!column || typeof column !== "object" || !(COLUMN_EXPRESSION in column)) {
    throw new Error(
      `symmetria: ${option}: "${key}" is a relation; the object form takes columns, use a callback for relation paths: ${option}: ({ ${key} }) => ${option === "orderBy" ? `${key}.<column>.ascending` : relationFilter(key, given)}`,
    );
  }

  return column;
};

/**
 * Whether one value of a column may be a JavaScript array: an array, JSON or
 * vector column (a `customType()` by its `base`), or a `customType()` with an
 * `encode` of its own, which decides what its values are (a range as
 * `[from, to]`). Any other column takes a scalar, so an array given for it is
 * a list.
 */
export const takesArray = (
  sqlType: string,
  codec: RuntimeCodec | undefined,
): boolean => {
  const type = codec?.base ?? canonicalType(sqlType);

  return (
    type.endsWith("[]") ||
    type === "json" ||
    type === "jsonb" ||
    isVectorType(type) ||
    (codec !== undefined && !writesAsBuiltIn(codec))
  );
};

/**
 * `where: { state: "draft", editorId: null }`: every key equals its value,
 * `null` is IS NULL and `undefined` leaves the key out, as in query options.
 */
export const equalityPredicates = (
  columns: RuntimeScope[string],
  filter: Record<string, unknown>,
): ShapePredicate =>
  Object.entries(filter).flatMap(([key, value]) => {
    if (value === undefined) {
      return [];
    }

    const column = sourceColumn(columns, "where", key, value);
    const description = readColumn(column);

    if (
      Array.isArray(value) &&
      !takesArray(expressionSqlType(description), description.codec)
    ) {
      throw listForScalar(key, value, description);
    }

    // `{ title: { contains: "x" } }`: the object would be compared for
    // equality, as a value that matches no row.
    if (
      typeof value === "object" &&
      value !== null &&
      !(COLUMN_EXPRESSION in value)
    ) {
      const refused = operatorObject(
        "where",
        key,
        value,
        expressionSqlType(description),
        description.codec,
      );

      if (refused) {
        throw refused;
      }
    }

    return [column.is(value as never)];
  }) as unknown as ShapePredicate;

const DIRECTIONS: Readonly<Record<string, string>> = Object.freeze({
  asc: "ascending",
  ascending: "ascending",
  desc: "descending",
  descending: "descending",
});

/**
 * The error for `orderBy: { author: { name: "asc" } }`: Prisma nests a
 * relation's column (and `{ sort, nulls }`, and `_count`) under its key,
 * where the object form here takes a direction. The message writes the same
 * ordering as a callback.
 */
const nestedOrdering = (
  key: string,
  nested: Record<string, unknown>,
): Error => {
  const path = [key];
  let value: unknown = nested;
  let suffix = "";

  while (plainRecord(value)) {
    const names = Object.keys(value);
    const [name] = names;

    // `{ sort: "desc", nulls: "last" }` of a nullable column.
    if (typeof value.sort === "string") {
      suffix =
        value.nulls === "first"
          ? ".nullsFirst"
          : value.nulls === "last"
            ? ".nullsLast"
            : "";
      value = value.sort;
      break;
    }

    if (names.length !== 1 || name === undefined) {
      value = undefined;
      break;
    }

    // `{ posts: { _count: "desc" } }`: the number of related rows.
    path.push(name === "_count" ? "count()" : name);
    value = value[name];
  }

  const direction = typeof value === "string" ? DIRECTIONS[value] : undefined;
  const root = /^[A-Za-z_$][\w$]*$/.test(key) ? `({ ${key} })` : "(row)";

  return new Error(
    `symmetria: orderBy: "${key}" is given ${JSON.stringify(nested) ?? "an object"}, which is another library's form: the object form of orderBy takes a direction for a column or a selected field, { id: "desc" }. Sort by a relation's column in a callback: orderBy: ${root} => ${
      root === "(row)"
        ? `row[${JSON.stringify(key)}]${path
            .slice(1)
            .map((name) => `.${name}`)
            .join("")}`
        : path.join(".")
    }${path.length === 1 && !suffix ? ".<column>" : ""}.${direction ?? "ascending"}${suffix}`,
  );
};

/** `orderBy: { spent: "desc" }`: selected fields first, as ORDER BY reads output names, then source columns. */
const fieldOrdering = (
  columns: RuntimeScope[string],
  selected: () => object,
  fields: Record<string, unknown>,
): Ordering[] =>
  Object.entries(fields).flatMap(([key, direction]) => {
    if (direction === undefined) {
      return [];
    }

    const ascending = direction === "asc" || direction === "ascending";

    // `{ author: { name: "asc" } }`: a path as another library nests it.
    if (plainRecord(direction)) {
      throw nestedOrdering(key, direction);
    }

    if (!ascending && direction !== "desc" && direction !== "descending") {
      throw new Error(
        `symmetria: orderBy: "${key}" must be "asc" or "desc" ("ascending" or "descending"), received ${JSON.stringify(direction) ?? String(direction)}`,
      );
    }

    const fieldsNow = selected() as Record<string, unknown>;
    const expression = (
      Object.hasOwn(fieldsNow, key)
        ? fieldsNow[key]
        : sourceColumn(columns, "orderBy", key)
    ) as RuntimeScope[string][string];

    return [ascending ? expression.ascending : expression.descending];
  });

const TOOL_STATE = Symbol("symmetria.shape.tools");
const TOOL_SELECTED = Symbol("symmetria.shape.selected");

type ToolState = {
  readonly context: QueryContext;
  columns: RuntimeScope[string] | undefined;
  active: boolean;
};

/** What a shape callback receives next to its columns; each tool is made when it is read. */
class ShapeTools {
  readonly [TOOL_STATE]: ToolState;
  /** Set while an option callback that takes the selected fields runs. */
  [TOOL_SELECTED]: (() => object) | undefined = undefined;

  constructor(state: ToolState) {
    this[TOOL_STATE] = state;
  }
}

const assertActive = (state: ToolState) => {
  if (!state.active || shapeFrame.bindings !== state.context.bindings) {
    throw new Error(
      "symmetria: local JOIN helpers and whereNotNull can only be used inside their shape callback",
    );
  }
};

const joinTool = (
  kind: "LEFT" | "INNER" | "AUTO" | "CROSS" | "FULL",
): PropertyDescriptor => ({
  enumerable: true,
  get(this: ShapeTools) {
    const state = this[TOOL_STATE];

    return (
      input: LocalJoinInput,
      condition?: (columns: RuntimeScope[string]) => ShapePredicate,
    ) => {
      assertActive(state);

      return localJoin(state.context, kind, input, condition);
    };
  },
});

Object.setPrototypeOf(ShapeTools.prototype, shapeExpressions);
Object.defineProperties(ShapeTools.prototype, {
  join: joinTool("AUTO"),
  innerJoin: joinTool("INNER"),
  leftJoin: joinTool("LEFT"),
  crossJoin: joinTool("CROSS"),
  // Not public: a full join makes the root nullable, which the types do not model.
  [FULL_JOIN]: joinTool("FULL"),
  whereNotNull: {
    enumerable: true,
    get(this: ShapeTools) {
      const state = this[TOOL_STATE];

      return (column: SelectedColumn): SelectedColumn => {
        assertActive(state);
        const { context } = state;
        const expression = readColumn(column);
        validateNode(expression.node, context.bindings());
        context.plan = freeze({
          ...context.plan,
          predicates: freeze([
            ...context.plan.predicates,
            freeze(notNullPredicate(expression)),
          ]),
        });

        return column;
      };
    },
  },
  // The source's own columns, for `{ ...row, extra }`; relations are not among them.
  row: {
    enumerable: true,
    get(this: ShapeTools) {
      return { ...this[TOOL_STATE].columns };
    },
  },
  // The selected fields under a name, for the option callbacks that take them.
  selected: {
    get(this: ShapeTools) {
      return this[TOOL_SELECTED]?.();
    },
  },
});
delete (ShapeTools.prototype as { constructor?: unknown }).constructor;
Object.freeze(ShapeTools.prototype);

export const applyShape = (
  context: QueryContext,
  binding: TableBinding,
  callback: ShapeCallback | Record<string, unknown>,
  options?: Record<string, unknown>,
): SelectPlan => {
  if (typeof callback === "object" && options === undefined) {
    options = callback;
    callback = emptyShape;
  }

  if (typeof callback !== "function") {
    throw new Error("symmetria: a shape requires a synchronous callback");
  }

  if (SHAPE_SOURCE in callback && callback[SHAPE_SOURCE] !== binding.table) {
    throw new Error("symmetria: reusable shape belongs to another table");
  }

  if (
    options !== undefined &&
    (!options || typeof options !== "object" || Array.isArray(options))
  ) {
    throw new Error("symmetria: query options must be an object");
  }

  const initialJoinCount = context.plan.joins.length;
  const ancestors = shapeFrame.bindings?.();

  if (
    ancestors &&
    Object.values(context.plan.bindings).some((binding) =>
      containsBinding(ancestors, binding),
    )
  ) {
    throw new Error(
      "symmetria: nested queries require a distinct source occurrence",
    );
  }

  const toolState: ToolState = { context, columns: undefined, active: true };

  let result: Record<string, unknown>;
  let controls: [string, unknown, BuiltConditions?][] | undefined;
  // A projection, an orderBy and a groupBy return no conditions: one they
  // build belongs to no filter callback this shape may stand inside. A
  // `where` and a `having` collect their own.
  const collecting = pauseCollecting();

  try {
    result = evaluateContext(context, () => {
      const columns = context.columns(binding);
      // Tools live only for these callbacks; each is made when it is read.
      const tools = new ShapeTools(toolState);
      toolState.columns = columns;
      const projection = namedRelations(
        callback(columns, tools as never),
      ) as Record<string, unknown>;

      if (options !== undefined) {
        context.options = true;
        let fields: object | undefined;
        const selected = () =>
          (fields ??= selectedFields(projection, context.plan));
        controls = Object.entries(options).map(([name, value]) => {
          if (!queryOptionNames.has(name as keyof QueryOptions<never, never>)) {
            throw unknownOption(name);
          }

          let resolved = value;
          // The conditions a `where` or `having` callback built, checked
          // once its result is read.
          let conditions: BuiltConditions = null;

          if (typeof value === "function") {
            // A callback that throws leaves the collection to the
            // `finally` of this shape, which puts back the one around it.
            if (name === "where") {
              const outer = startCollecting();

              resolved = value(columns, tools);
              conditions = stopCollecting(outer);
            } else if (selectedOptionNames.has(name)) {
              const outer = name === "having" ? startCollecting() : undefined;

              // The same fields under a name, next to the third argument.
              tools[TOOL_SELECTED] = selected;
              resolved = value(columns, tools, selected());
              tools[TOOL_SELECTED] = undefined;

              if (name === "having") {
                conditions = stopCollecting(outer);
              }
            } else {
              resolved = value(columns, tools);
            }
          }

          if (name === "where" && plainRecord(resolved)) {
            return [name, equalityPredicates(columns, resolved), conditions];
          }

          if (name === "orderBy") {
            const entries = Array.isArray(resolved) ? resolved : [resolved];

            if (entries.some(plainRecord)) {
              return [
                name,
                entries.flatMap((entry) =>
                  plainRecord(entry)
                    ? fieldOrdering(columns, selected, entry)
                    : [entry],
                ),
              ];
            }
          }

          return [name, resolved, conditions];
        });
      }

      return projection;
    });
  } finally {
    resumeCollecting(collecting);
    toolState.active = false;
    context.options = false;
  }

  // A promise has a `then` that is a plain function. A row returned whole
  // has one too when a relation is named `then` (the foreign-key column
  // `then_id`): its handle is a function that answers for the relation.
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    (typeof result.then === "function" &&
      !(QUERY_PLAN in result.then) &&
      !(RELATION_SOURCE in result.then))
  ) {
    throw new Error(
      "symmetria: a shape callback must synchronously return an object",
    );
  }

  const fields: Record<string, ProjectionObject[string]> = Object.create(null);
  const entries = Object.entries(result);

  for (const [name] of entries) {
    if (name.startsWith("$")) {
      const option = name.slice(1);

      throw new Error(
        queryOptionNames.has(option as keyof QueryOptions<never, never>)
          ? `symmetria: "${name}" is not a field; query options such as ${option} belong to the second argument: posts(shape, { ${option}: … })`
          : `symmetria: "${name}" cannot be a field name: names starting with "$" are reserved; rename the field`,
      );
    }
  }

  if (SHAPE_SOURCE in callback && !entries.length) {
    throw new Error("symmetria: shape() requires projected fields");
  }

  const settings = controls ?? [];

  // This draft stays private until all controls and projections are validated.
  // Copy once, then freeze the completed plan rather than copying per control.
  let plan = { ...context.plan };

  if (
    settings.some(([name, value]) => name === "forUpdate" && value) &&
    settings.some(([name, value]) => name === "forShare" && value)
  ) {
    throw new Error("symmetria: choose either forUpdate or forShare");
  }

  for (const [name, value, conditions] of settings) {
    switch (name) {
      case "distinct": {
        if (value !== undefined) {
          if (typeof value !== "boolean") {
            throw new Error("symmetria: distinct requires a boolean");
          }

          plan.distinct = value;
        }

        break;
      }
      case "forUpdate":
      case "forShare": {
        if (value !== undefined && value !== false) {
          plan = {
            ...lockPlan(
              plan,
              name === "forUpdate" ? "UPDATE" : "SHARE",
              value === true ? {} : (value as RowLockOptions),
            ),
          };
        }

        break;
      }
      case "where":
      case "having": {
        const clause = name === "where" ? "predicates" : "having";

        if (value !== undefined && value !== null && value !== false) {
          plan[clause] = freeze([
            ...plan[clause],
            ...readShapePredicates(value as ShapePredicate),
          ]);
        }

        if (conditions) {
          unusedConditions(
            conditions,
            name,
            value,
            (options as Record<string, unknown>)[name],
          );
        }

        break;
      }
      case "orderBy": {
        if (value !== undefined) {
          plan.ordering = freeze([
            ...plan.ordering,
            ...readOrdering(value as Ordering, context.bindings()),
          ]);
        }

        break;
      }
      case "groupBy": {
        if (value !== undefined) {
          if (!Array.isArray(value) || !value.length) {
            throw new Error("symmetria: groupBy requires expressions");
          }

          const grouping = value.map(readColumn);
          grouping.forEach((expression) =>
            validateNode(expression.node, context.bindings()),
          );
          plan.grouping = freeze([...plan.grouping, ...grouping]);
        }

        break;
      }
      case "limit":
      case "offset": {
        if (value !== undefined) {
          plan[name === "limit" ? "limit" : "offset"] = countValue(
            name,
            value as number | Parameter<number>,
          );
        }

        break;
      }
      default: {
        throw unknownOption(name);
      }
    }
  }

  for (const [name, value] of entries) {
    fields[name] = value as ProjectionObject[string];
  }

  if (
    !entries.length &&
    !settings.length &&
    context.plan.joins.length === initialJoinCount
  ) {
    throw new Error(
      "symmetria: a shape requires at least one field or query option",
    );
  }

  if (Object.keys(fields).length) {
    plan.selection = readSelection(
      fields,
      context.bindings(),
      fieldMistake(binding, context),
    );
  }

  return freeze(plan);
};

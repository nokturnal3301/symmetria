/**
 * Guard rails for forms other libraries taught (Prisma, Drizzle, Kysely,
 * Mongo, plain JavaScript). Most of them would run and answer wrongly, so
 * each is refused where it is written, with the form to write instead. They
 * only ever read a value that is an object where a column takes none, or
 * build the text of an error: nothing here runs for a valid query.
 */
import { ValueError } from "../../errors";
import { writesAsBuiltIn, type RuntimeCodec } from "../codecs";
import { canonicalType } from "../codecs/type-names";
import type { ExpressionDescription } from "./nodes";

/** A value written `{ … }`: no list, Date, bytes or instance of a class. */
export const isPlainObject = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
};

/**
 * What one value of a built-in scalar type is in JavaScript, by the type's
 * name in the runtime's spelling; undefined for every type whose value may
 * be an object or a list (JSON, arrays, vectors, ranges, geometric types)
 * and for a type the library does not know (a domain, another extension's).
 */
const scalarInput = (type: string): string | undefined => {
  switch (type.replace(/\([^)]*\)$/, "")) {
    case "text":
    case "varchar":
    case "char":
    case "character":
    case "bpchar":
    case "name":
    case "citext":
    case "uuid":
    case "time":
    case "timetz":
    case "interval":
    case "inet":
    case "cidr":
    case "macaddr":
    case "macaddr8":
    case "money":
    case "tsvector":
    case "tsquery":
    case "bit":
    case "varbit":
    case "xml":
      return "a string";
    case "integer":
    case "smallint":
    case "real":
    case "double precision":
      return "a number";
    case "bigint":
      return "a bigint or an integer";
    case "numeric":
      return 'decimal text such as "12.50"';
    case "boolean":
      return "true or false";
    case "enum":
      return "one of its labels";
    case "date":
      return 'text such as "2024-01-31" or a Date';
    case "timestamp":
    case "timestamptz":
      return "a Date or text";
    case "bytea":
      return "a Uint8Array";
    default:
      return undefined;
  }
};

/**
 * What a value of the column is, when it is never a plain object or a list:
 * a built-in scalar type whose values the library writes itself. A
 * `customType()` with an `encode` of its own decides what its values are.
 */
export const scalarValue = (
  sqlType: string,
  codec: RuntimeCodec | undefined,
): string | undefined =>
  codec === undefined || writesAsBuiltIn(codec)
    ? scalarInput(codec?.base ?? canonicalType(sqlType))
    : undefined;

/** A SQL type as an error names it. */
const typeName = (sqlType: string): string =>
  sqlType === "enum" ? "an enum" : sqlType;

/**
 * Whether a value is `{ … }` or `[ … ]` as the code wrote it: a plain
 * object or a list. A Date, bytes and an instance of a class are what their
 * column's codec makes of them, and an object with a `toPostgres()` is what
 * node-postgres writes it as.
 */
const writtenInPlace = (value: object): boolean =>
  Array.isArray(value) ||
  (isPlainObject(value) &&
    typeof (value as { toPostgres?: unknown }).toPostgres !== "function");

/**
 * The error for a plain object or a list given where a column of a scalar
 * type takes one value (a filter, a written value, a key), or undefined when
 * the column may take it. Without this a driver would send the object as its
 * JSON text or as `[object Object]`, which compares with nothing.
 */
export const objectForScalar = (
  value: object,
  sqlType: string,
  codec: RuntimeCodec | undefined,
  subject: string,
  table?: string,
  column?: string,
): ValueError | undefined => {
  if (!writtenInPlace(value)) {
    return undefined;
  }

  const takes = scalarValue(sqlType, codec);

  return takes === undefined
    ? undefined
    : new ValueError(
        `symmetria: ${subject} is ${typeName(sqlType)} and takes ${takes}, received ${Array.isArray(value) ? "an array" : "an object"}`,
        "invalid",
        table,
        column,
      );
};

/** A value as the code that fixes the mistake would write it; `…` for what has no short form. */
export const written = (value: unknown): string => {
  switch (typeof value) {
    case "string":
      return value.length <= 40 ? JSON.stringify(value) : "…";
    case "number":
    case "boolean":
      return String(value);
    case "bigint":
      return `${value}n`;
    default:
      return value === null ? "null" : Array.isArray(value) ? "[…]" : "…";
  }
};

/**
 * Whether a plain object is never a value of the column: a scalar type, or
 * an array whose values the library writes itself, which are lists.
 */
export const takesNoObject = (
  sqlType: string,
  codec: RuntimeCodec | undefined,
): boolean =>
  (codec?.base ?? canonicalType(sqlType)).endsWith("[]")
    ? !!codec?.parameterCast?.endsWith("[]")
    : scalarValue(sqlType, codec) !== undefined;

/** How a column's values are compared, for the method an operator is here. */
type ColumnKind = "text" | "json" | "list" | "other";

const columnKind = (
  sqlType: string,
  codec: RuntimeCodec | undefined,
): ColumnKind => {
  const type = codec?.base ?? canonicalType(sqlType);

  return type.endsWith("[]")
    ? "list"
    : type === "json" || type === "jsonb"
      ? "json"
      : /^(?:text|varchar|char|character|bpchar|name|citext)(?:\(|$)/.test(type)
        ? "text"
        : "other";
};

/** The condition an operator is here, as code: `{ gt: 10 }` is `views.above(10)`. */
type Filter = (
  column: string,
  value: unknown,
  kind: ColumnKind,
  /** Prisma's `mode: "insensitive"` stood beside the operator. */
  insensitive: boolean,
) => string;

const method =
  (name: string): Filter =>
  (column, value) =>
    `${column}.${name}(${written(value)})`;

const textMatch =
  (name: string): Filter =>
  (column, value, _kind, insensitive) =>
    `${column}.${name}(${written(value)}${insensitive ? ", { ignoreCase: true }" : ""})`;

/** The filter operators of Prisma and Mongo, by the key that names each. */
const FILTERS: ReadonlyMap<string, Filter> = new Map<string, Filter>([
  ...(
    [
      ["is", ["equals", "eq", "$eq"]],
      ["isNot", ["not", "ne", "neq", "$ne"]],
      ["above", ["gt", "$gt"]],
      ["atLeast", ["gte", "$gte"]],
      ["below", ["lt", "$lt"]],
      ["atMost", ["lte", "$lte"]],
      ["in", ["in", "$in"]],
      ["notIn", ["notIn", "nin", "$nin"]],
      ["like", ["like", "$like"]],
      ["ilike", ["ilike", "$ilike"]],
      ["has", ["has"]],
      ["overlaps", ["hasSome"]],
      ["contains", ["hasEvery", "array_contains"]],
      ["search", ["search"]],
    ] as const
  ).flatMap(([name, keys]) =>
    keys.map((key): [string, Filter] => [key, method(name)]),
  ),
  ...(
    [
      ["includes", ["string_contains"]],
      ["startsWith", ["startsWith", "string_starts_with"]],
      ["endsWith", ["endsWith", "string_ends_with"]],
    ] as const
  ).flatMap(([name, keys]) =>
    keys.map((key): [string, Filter] => [key, textMatch(name)]),
  ),
  [
    "contains",
    (column, value, kind, insensitive) =>
      kind === "text"
        ? textMatch("includes")(column, value, kind, insensitive)
        : method("contains")(column, value, kind, insensitive),
  ],
  [
    "isEmpty",
    (column, value) =>
      `${column}.length().${value === false ? "above" : "is"}(0)`,
  ],
  [
    "$exists",
    (column, value) => `${column}.${value === false ? "is" : "isNot"}(null)`,
  ],
  ["$regex", (column) => `sql<boolean>\`\${${column}} ~ \${pattern}\``],
  ["between", (column) => `${column}.between(from, to)`],
  ["$between", (column) => `${column}.between(from, to)`],
]);

/** Prisma's `mode` and `path` stand beside an operator and are none themselves. */
const isOperator = (key: string): boolean =>
  FILTERS.has(key) || key === "mode" || key === "path";

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** A column as a callback reads it, and the callback's parameter list. */
const rowColumn = (key: string): { column: string; parameters: string } =>
  IDENTIFIER.test(key)
    ? { column: key, parameters: `({ ${key} })` }
    : { column: `row[${JSON.stringify(key)}]`, parameters: "(row)" };

/**
 * The error for `where: { title: { contains: "x" } }`, or undefined when
 * the value is no operator object. Only for a column that takes no plain
 * object at all (a scalar, an array), where one operator key is enough. A
 * column whose value is itself an object (json, jsonb, a custom type that
 * stores objects) is compared with the object it is given, whatever its
 * keys are called: `{ gte: 1, lte: 5 }` is a document like any other.
 */
export const operatorObject = (
  option: string,
  key: string,
  value: object,
  sqlType: string,
  codec: RuntimeCodec | undefined,
): Error | undefined => {
  if (!isPlainObject(value) || !takesNoObject(sqlType, codec)) {
    return undefined;
  }

  const keys = Object.keys(value);

  if (!keys.some(isOperator)) {
    return undefined;
  }

  const kind = columnKind(sqlType, codec);
  const operators = value as Record<string, unknown>;
  const insensitive = operators.mode === "insensitive";
  const { column, parameters } = rowColumn(key);
  const conditions = keys.flatMap((name) => {
    const filter = FILTERS.get(name);

    return filter ? [filter(column, operators[name], kind, insensitive)] : [];
  });
  const shown = keys
    .map((name) => `${name}: ${written(operators[name])}`)
    .join(", ");

  return new Error(
    `symmetria: ${option}: "${key}" is given the operator object { ${shown} }, which is another library's form: the object form of ${option} only compares for equality (${key} = value). Write the condition in a callback: ${option}: ${parameters} => ${
      conditions.length === 1
        ? conditions[0]
        : conditions.length
          ? `[${conditions.join(", ")}]`
          : `${column}.is(value)`
    }${
      insensitive &&
      !conditions.some((condition) => condition.includes("ignoreCase"))
        ? ` (mode: "insensitive" is { ignoreCase: true } on includes(), startsWith() and endsWith(); for equality compare ${column}.toLowerCase())`
        : ""
    }`,
  );
};

/**
 * The error for `where: { age: [1, 2] }`: a list given, in the object form
 * of `where`, to a column whose value is no list. The object form compares
 * for equality, and a list of values is `in()`.
 */
export const listForScalar = (
  key: string,
  values: readonly unknown[],
  compared: ExpressionDescription,
): ValueError => {
  const { column, parameters } = rowColumn(key);
  const { node } = compared;
  const source = node.kind === "column" ? node.description : undefined;

  return new ValueError(
    `symmetria: where: "${key}" takes one value, received an array: the object form of where compares for equality. For any of several values write a callback: where: ${parameters} => ${column}.in([${values.slice(0, 4).map(written).join(", ")}${values.length > 4 ? ", …" : ""}])`,
    "invalid",
    source?.binding.table.name,
    source?.column.name,
  );
};

/**
 * The new value an update operation of Prisma computes, as code. `whole` is
 * a whole-number column, which Prisma's `divide` divides as PostgreSQL does,
 * dropping the remainder: that is `quotient()` here, where `divide()` gives
 * a decimal the column would not take.
 */
const OPERATIONS: ReadonlyMap<
  string,
  (column: string, value: unknown, whole: boolean) => string
> = new Map([
  ["increment", (column, value) => `${column}.plus(${written(value)})`],
  ["decrement", (column, value) => `${column}.minus(${written(value)})`],
  ["multiply", (column, value) => `${column}.multiply(${written(value)})`],
  [
    "divide",
    (column, value, whole) =>
      `${column}.${whole ? "quotient" : "divide"}(${written(value)})`,
  ],
  [
    "push",
    (column, value) =>
      // Typed as the list it returns, so that the update takes it.
      `sql<${typeof value === "number" ? "number" : typeof value === "string" ? "string" : "unknown"}[]>\`array_append(\${${column}}, \${${typeof value === "string" || typeof value === "number" ? written(value) : "value"}})\``,
  ],
]);

/**
 * The error for `update({ views: { increment: 1 } })`, or undefined when
 * the value is no such object: every key an update operation of another
 * library. For a column that takes no plain object (see `takesNoObject`).
 */
export const operationObject = (
  method: string,
  key: string,
  value: object,
  subject: string,
  table: string | undefined,
  sqlType: string,
  codec: RuntimeCodec | undefined,
): ValueError | undefined => {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const keys = Object.keys(value);

  if (
    !keys.length ||
    !keys.every((name) => OPERATIONS.has(name) || name === "set")
  ) {
    return undefined;
  }

  const operations = value as Record<string, unknown>;
  const shown = keys
    .map((name) => `${name}: ${written(operations[name])}`)
    .join(", ");
  const computed = keys.find((name) => OPERATIONS.has(name));
  const { column, parameters } = rowColumn(key);
  const field = IDENTIFIER.test(key) ? key : JSON.stringify(key);

  return new ValueError(
    `symmetria: ${method}(): ${subject} is given the operation object { ${shown} }, which is another library's form: a column takes its new value. ${
      computed === undefined
        ? `Write the value itself: ${method}({ ${field}: ${written(operations.set)} })`
        : `Compute it from the row in a callback: update(${parameters} => ({ ${field}: ${OPERATIONS.get(computed)!(column, operations[computed], /^(?:smallint|integer|bigint)$/.test(codec?.base ?? canonicalType(sqlType)))} }))`
    }`,
    "invalid",
    table,
    key,
  );
};

/**
 * What a JavaScript operator reads a handle through (`Symbol.toPrimitive`):
 * `views > 10`, `a + b`, `` `${first} ${last}` ``. JavaScript would compare
 * or join the text "[object Object]" and hand back `false` or a string, and
 * a `where` that returns `false` filters nothing. The hint tells the family
 * of the operator, never the operator itself.
 */
export const operatorOnColumn = (subject: string, hint: string): Error =>
  new Error(
    `symmetria: ${subject} was used with a JavaScript operator, which builds no SQL (the result would be false or the text "[object Object]"). ${
      hint === "number"
        ? "For >, >=, < and <= call above(value), atLeast(value), below(value) and atMost(value); for -, * and / call minus(value), multiply(value) and divide(value)"
        : hint === "string"
          ? "A template string or String() does not join text in SQL: call concat(…), or interpolate the column in a sql`` template"
          : "For == call is(value); for + call plus(value) to add numbers and concat(…) to join text"
    }. (=== and ! cannot be caught and build nothing either: write is(value), isNot(value) and not(condition).)${hint === "number" ? "" : " To print a column while debugging, pass it alone: console.log(column); %s and + convert it and throw this"}`,
  );

/** The same for a condition: `a & b`, `a > b`. As text a condition is what it says. */
export const operatorOnCondition = (): Error =>
  new Error(
    "symmetria: a condition was used with a JavaScript operator, which builds no SQL. Combine conditions with and(a, b), or(a, b) and not(a), or return a list, which is AND; && and || keep one of the two conditions and drop the other",
  );

/**
 * A prototype of methods other libraries have and this one does not: each
 * throws what to write instead of the engine's "is not a function". They are
 * inherited from it, never own: no type declares them, `Object.keys()` and
 * the members of the object that inherits them do not list them, and a query
 * pays nothing for them. `subject` names the object a method was called on.
 *
 * Such a member answers `typeof x.name === "function"` and `"name" in x`,
 * and then throws. That is right for a name only another database library
 * has (`findMany`, `selectFrom`, `$disconnect`): whoever probes for it wrote
 * the probe and reads the message. It is wrong for a name that code of
 * others probes as a protocol, which nobody can fix from here, so none of
 * these is ever given one: a well-known symbol (`Symbol.iterator`), a
 * lifecycle name (`end`, `close`, `destroy`, `connect`, `disconnect`), a
 * client's own entry point (`query`, `execute`, `batch`, `run`, `all`), a
 * collection's (`map`, `filter`, `values`, `set`, `add`, `toArray`,
 * `length`), `equals`, `remove`, `then`.
 */
export const foreignMethods = (
  parent: object,
  subject: (self: unknown) => string,
  methods: Readonly<
    Record<string | symbol, (subject: string, name: string) => string>
  >,
): object =>
  Object.freeze(
    Object.create(
      parent,
      Object.fromEntries(
        Reflect.ownKeys(methods).map((key) => {
          const name = typeof key === "symbol" ? `[${key.description}]` : key;

          return [
            key,
            {
              value: Object.defineProperty(
                function (this: unknown): never {
                  throw new Error(
                    `symmetria: ${methods[key]!(subject(this), name)}`,
                  );
                },
                "name",
                { value: name },
              ),
            },
          ];
        }),
      ),
    ),
  );

const named = <Message>(
  names: readonly string[],
  message: Message,
): Record<string, Message> =>
  Object.fromEntries(names.map((name) => [name, message]));

/** What the comparison and arithmetic methods of other query builders are on a column here. */
export const FOREIGN_COLUMN_METHODS: Readonly<
  Record<string, (subject: string, name: string) => string>
> = Object.freeze(
  Object.fromEntries(
    (
      [
        ["is(value)", ["eq"]],
        ["isNot(value)", ["ne", "neq", "notEquals"]],
        ["above(value)", ["gt"]],
        ["atLeast(value)", ["gte"]],
        ["below(value)", ["lt"]],
        ["atMost(value)", ["lte"]],
        ["is(null)", ["isNull"]],
        ["isNot(null)", ["isNotNull"]],
        ["in([…])", ["inArray"]],
        ["notIn([…])", ["notInArray"]],
        ["minus(value)", ["sub", "subtract"]],
        ["multiply(value)", ["mul"]],
        ["divide(value)", ["div"]],
        ["toLowerCase()", ["lower"]],
        ["toUpperCase()", ["upper"]],
      ] as const
    ).flatMap(([method, names]) =>
      names.map((name) => [
        name,
        (subject: string) =>
          `${subject} has no ${name}(): a column compares with is, isNot, above, atLeast, below, atMost, between, in, notIn, like, ilike, startsWith, endsWith and includes, and computes with plus, minus, multiply and divide. Write column.${method}`,
      ]),
    ),
  ),
);

/** What the methods of Prisma, Drizzle and Kysely are on a table or a query here. */
export const FOREIGN_QUERY_METHODS: Readonly<
  Record<string | symbol, (subject: string, name: string) => string>
> = Object.freeze({
  ...named(
    ["findMany", "findAll"],
    (table: string, name: string) =>
      `${table}.${name}() is another library's API. A read is the table called with what to select and its options: await ${table}({ where: { … }, orderBy: { id: "desc" }, limit: 20 }), or ${table}(({ id, title }) => ({ id, title }), { where: … }) to choose the fields`,
  ),
  ...named(
    ["findFirst", "findOne"],
    (table: string, name: string) =>
      `${table}.${name}() is another library's API. Write await ${table}({ where: { … } }).first(), which is the first row or null`,
  ),
  ...named(
    [
      "findUnique",
      "findUniqueOrThrow",
      "findFirstOrThrow",
      "findById",
      "findByPk",
    ],
    (table: string, name: string) =>
      `${table}.${name}() is another library's API. Write await ${table}.find(1), or ${table}.find({ email: "…" }) for a unique key: the row or null. ${table}.get(…) rejects when there is none, and ${table}({ where: { … } }).one() reads one row by any filter`,
  ),
  ...named(
    ["create", "save"],
    (table: string, name: string) =>
      `${table}.${name}() is another library's API. Write await ${table}.insert({ … }), with .returning() for the row it wrote`,
  ),
  ...named(
    ["createMany", "createManyAndReturn", "bulkCreate"],
    (table: string, name: string) =>
      `${table}.${name}() is another library's API. Write await ${table}.insert([{ … }, { … }]), with .returning() for the rows it wrote`,
  ),
  ...named(
    ["updateMany"],
    (table: string, name: string) =>
      `${table}.${name}() is another library's API. Write await ${table}.update({ … }, { where: { … } }), or ${table}.byId(1).update({ … }) for one row`,
  ),
  ...named(
    ["deleteMany"],
    (table: string, name: string) =>
      `${table}.${name}() is another library's API. Write await ${table}.delete({ where: { … } }), or ${table}.byId(1).delete() for one row`,
  ),
  ...named(
    [
      "select",
      "selectAll",
      "from",
      "where",
      "orderBy",
      "limit",
      "offset",
      "groupBy",
      "having",
      "innerJoin",
      "leftJoin",
    ],
    (table: string, name: string) =>
      `${table}.${name}() does not exist: a query is not chained. The fields are its first argument and where, orderBy, limit, offset, groupBy and having are options in the second: ${table.replace(/\(…\)$/, "")}(({ id, title }) => ({ id, title }), { where: ({ id }) => id.above(1), orderBy: { id: "desc" }, limit: 20 })`,
  ),
  ...named(
    ["executeTakeFirst", "executeTakeFirstOrThrow"],
    (table: string, name: string) =>
      `${table}.${name}() does not exist: a query runs when it is awaited, as in await ${table.replace(/\(…\)$/, "")}({ where: { … } }), and .first(), .one() and .maybeOne() read one row`,
  ),
});

/** What the entry points of Drizzle, Kysely and Prisma are on the database here. */
export const FOREIGN_DATABASE_METHODS: Readonly<
  Record<string, (subject: string, name: string) => string>
> = Object.freeze({
  ...named(
    ["select", "selectFrom", "selectDistinct", "from", "with"],
    (_database: string, name: string) =>
      `db.${name}() does not exist: each table of the database is a function. Write await db.posts(({ id, title }) => ({ id, title }), { where: { id: 1 } }) for a table "posts"; query.cte("name") makes a WITH query`,
  ),
  ...named(
    ["insert", "insertInto"],
    (_database: string, name: string) =>
      `db.${name}() does not exist: a write starts from its table. Write await db.posts.insert({ … }) for a table "posts"`,
  ),
  ...named(
    ["update", "updateTable"],
    (_database: string, name: string) =>
      `db.${name}() does not exist: a write starts from its table. Write await db.posts.update({ … }, { where: { … } }) for a table "posts"`,
  ),
  ...named(
    ["delete", "deleteFrom"],
    (_database: string, name: string) =>
      `db.${name}() does not exist: a write starts from its table. Write await db.posts.delete({ where: { … } }) for a table "posts"`,
  ),
  ...named(
    ["transaction"],
    (_database: string, name: string) =>
      `db.${name}() does not exist: write await db.$transaction(async (tx) => { … }) and run every statement on tx`,
  ),
  ...named(
    ["raw", "$queryRaw", "$queryRawUnsafe", "$executeRaw", "$executeRawUnsafe"],
    (_database: string, name: string) =>
      `db.${name}() does not exist: the database has no raw query method. A query takes SQL fragments with the sql tag (db.posts(({ id, title }, { sql }) => ({ id, upper: sql<string>\`upper(\${title})\` }))), and a whole statement of your own runs through the driver: driver.execute({ sql, parameters })`,
  ),
  ...named(
    ["rollback", "$rollback", "commit", "$commit"],
    (_database: string, name: string) =>
      `${name}() does not exist: a transaction has no ${name.replace("$", "")} call. Throw inside the $transaction() callback to roll it back; when the callback returns, its return value commits: await db.$transaction(async (tx) => { await tx.posts.insert({ … }); if (wrong) throw new Error("undo"); return "done"; }). tx.$transaction(…) is a savepoint that rolls back alone`,
  ),
  ...named(
    ["$connect"],
    (_database: string, name: string) =>
      `db.${name}() does not exist: the driver connects when the first query runs`,
  ),
  ...named(
    ["$disconnect"],
    (_database: string, name: string) =>
      `db.${name}() does not exist: write await db.$close()`,
  ),
});

/**
 * `id.in(1, 2)`: the values given as arguments, as SQL's `IN (1, 2)` and
 * other builders take them. For a call whose first argument is a value and
 * no list.
 */
export const variadicList = (
  method: "in" | "notIn",
  values: readonly unknown[],
): Error => {
  // What follows the values is none of them: `values.map(id.in, id)`.
  const end = values.findIndex(
    (value) =>
      !["string", "number", "bigint", "boolean"].includes(typeof value),
  );
  const list = (end === -1 ? values : values.slice(0, end))
    .map(written)
    .join(", ");

  return new Error(
    `symmetria: ${method}() takes one list: write ${method}([${list}]), not ${method}(${list})${list.includes(", ") ? "" : `; for one value ${method === "in" ? "is" : "isNot"}(${list}) says the same`}. A single-column subquery is the other thing ${method}() takes`,
  );
};

/** What the write methods of Drizzle, Kysely and Knex are on an insert, update or delete here. */
export const FOREIGN_WRITE_METHODS: Readonly<
  Record<string, (subject: string, name: string) => string>
> = Object.freeze({
  ...named(
    ["onConflictDoUpdate", "onConflictDoNothing", "onDuplicateKeyUpdate"],
    (_write: string, name: string) =>
      `${name}() is another library's method. Here the conflict key comes first and what to do second: .onConflict("email").${name === "onConflictDoNothing" ? "doNothing()" : 'doUpdate({ name: "New" })'}, where "email" stands for the column (or columns, or a unique key's name) that conflicts; .onConflict("email").${name === "onConflictDoNothing" ? 'doUpdate({ name: "New" })' : "doNothing()"} is the other one, and db.users.upsert(row, { by: "email" }) inserts or overwrites in one call`,
  ),
  ...named(
    ["returningAll"],
    (_write: string, name: string) =>
      `${name}() does not exist: write returning() for the whole row, returning("id", "title") for columns`,
  ),
  ...named(
    ["executeTakeFirst", "executeTakeFirstOrThrow"],
    (_write: string, name: string) =>
      `${name}() does not exist: a write runs when it is awaited. await db.posts.insert(row).returning() is the row it wrote; an update or delete without returning() resolves to { affectedRows }`,
  ),
});

/** What follows `.onConflict(…)` in Knex and Kysely. */
export const FOREIGN_CONFLICT_METHODS: Readonly<
  Record<string, (subject: string, name: string) => string>
> = Object.freeze({
  ...named(
    ["merge", "doUpdateSet"],
    (_conflict: string, name: string) =>
      `${name}() is another library's method: write .doUpdate({ name: "New" }) with the values an existing row takes, or .doUpdate("name") to overwrite that column with the row's own value`,
  ),
  ...named(
    ["ignore"],
    (_conflict: string, name: string) =>
      `${name}() is another library's method: write .doNothing()`,
  ),
});

/**
 * A call that builds a condition, as text can name it: the key of the column
 * it compares and the method, `authorId` and `is` for `p.authorId.is(7)`.
 */
export type ConditionCall = readonly [key: string, method: string];

/**
 * What the text of a callback says about the conditions it built and did
 * not return. At run time `a && b` between two conditions cannot be told
 * from a callback that built two conditions and returned one of them on
 * purpose (a ternary, an early return, a filter picked from a map): only
 * the callback's own text tells them apart. And the text is evidence only
 * where it names the lost condition itself: an `&&` or a `!` on a call
 * `<key>.<method>(` of that very column and method. A method name alone
 * says nothing, because an object of the application may have an `is()` or
 * an `in()` of its own (`user.is("admin")`, Express's `req.is("json")`), and
 * so may an inner function over plain values.
 */
export type CallbackEvidence = {
  /** The lost condition an `&&` stands after, as in `p.id.is(1) && …`: its position, or -1. */
  readonly conjunction: number;
  /** The lost condition a `!` stands before, as in `!p.id.is(1)`: its position, or -1. */
  readonly negation: number;
  /** A body in braces that has no `return`. */
  readonly silent: boolean;
};

const REGEX_BEFORE = new Set("(,=:[!&|?{;*%<>~^");
const REGEX_AFTER_WORD = new Set([
  "return",
  "typeof",
  "case",
  "in",
  "of",
  "do",
  "else",
  "void",
  "delete",
  "throw",
  "new",
  "instanceof",
  "yield",
  "await",
]);
const WORD = /[\w$]/;

/**
 * The code of a function's text: what strings, template literals (outside
 * `${…}`), regular expressions and comments hold is blanked, so that an
 * operator found in what is left is an operator. A scanner, not a parser:
 * a `/` is a division or the start of a regular expression by what stands
 * before it, and where that does not settle it (after `}`), or a regular
 * expression does not end on its line, there is no reading of the text at
 * all: undefined, and the callback gives no evidence.
 */
const codeOnly = (text: string): string | undefined => {
  const out = text.split("");
  // The brace depth at which each open `${` of a template closes.
  const templates: number[] = [];
  let depth = 0;
  let index = 0;
  // The last character of code, where it stands, the word it ends and
  // whether that word is a property's name (`stats.new`), for what a `/` is.
  let last = "";
  let lastIndex = -1;
  let word = "";
  let property = false;
  const slash = (): "division" | "regex" | undefined => {
    if (last === "") {
      return "regex";
    }

    if (WORD.test(last)) {
      return REGEX_AFTER_WORD.has(word) && !property ? "regex" : "division";
    }

    // After a value: a list, a string, a template, a regular expression.
    if (last === "]" || last === '"' || last === "'" || last === "`") {
      return "division";
    }

    // `(a + b) / 2` divides; `if (x) /re/.test(y)` does not.
    if (last === ")") {
      const code = out.slice(0, lastIndex + 1).join("");
      const open = openingBracket(code, lastIndex);

      return open === -1
        ? undefined
        : /(?:^|[^\w$.])(?:if|while|for|with)\s*$/.test(code.slice(0, open))
          ? "regex"
          : "division";
    }

    // `n++ / 2` divides; after a `+` or a `-` alone a value is due.
    if (last === "+" || last === "-") {
      return text[lastIndex - 1] === last ? "division" : "regex";
    }

    return REGEX_BEFORE.has(last) ? "regex" : undefined;
  };

  const blank = (from: number, to: number): void => {
    for (let position = from; position < to; position += 1) {
      out[position] = " ";
    }
  };
  /** Blanks a template's text from `start` to its `${` or its end; returns where code goes on. */
  const template = (start: number): number => {
    let position = start;

    while (position < text.length) {
      const character = text[position];

      if (character === "\\") {
        position += 2;
      } else if (character === "`") {
        blank(start, position);

        return position + 1;
      } else if (character === "$" && text[position + 1] === "{") {
        blank(start, position);
        templates.push(depth);
        depth += 1;

        return position + 2;
      } else {
        position += 1;
      }
    }

    blank(start, position);

    return position;
  };

  while (index < text.length) {
    const character = text[index]!;
    const next = text[index + 1];

    if (character === "/" && (next === "/" || next === "*")) {
      const end =
        next === "/"
          ? text.indexOf("\n", index)
          : text.indexOf("*/", index + 2);
      const stop = end === -1 ? text.length : next === "/" ? end : end + 2;

      blank(index, stop);
      index = stop;
    } else if (character === '"' || character === "'") {
      let end = index + 1;

      while (end < text.length && text[end] !== character) {
        end += text[end] === "\\" ? 2 : 1;
      }

      blank(index + 1, end);
      index = end + 1;
      last = character;
      word = "";
    } else if (character === "`") {
      index = template(index + 1);
      last = character;
      word = "";
    } else if (
      character === "}" &&
      templates.length &&
      templates.at(-1) === depth - 1
    ) {
      templates.pop();
      depth -= 1;
      index = template(index + 1);
      last = "`";
      word = "";
    } else if (character === "/") {
      const kind = slash();

      if (kind === undefined) {
        return undefined;
      }

      if (kind === "division") {
        last = character;
        lastIndex = index;
        word = "";
        index += 1;

        continue;
      }

      let end = index + 1;
      let inClass = false;

      while (end < text.length && text[end] !== "\n") {
        const part = text[end];

        if (part === "\\") {
          end += 1;
        } else if (part === "[") {
          inClass = true;
        } else if (part === "]") {
          inClass = false;
        } else if (part === "/" && !inClass) {
          break;
        }

        end += 1;
      }

      // No end on its line: it was no regular expression.
      if (text[end] !== "/") {
        return undefined;
      }

      blank(index + 1, end);
      index = end + 1;

      while (index < text.length && WORD.test(text[index]!)) {
        index += 1;
      }

      last = '"';
      word = "";
    } else {
      if (character === "{") {
        depth += 1;
      } else if (character === "}") {
        depth -= 1;
      }

      if (WORD.test(character)) {
        if (WORD.test(last) && WORD.test(text[index - 1] ?? "")) {
          word += character;
        } else {
          property = last === ".";
          word = character;
        }

        last = character;
        lastIndex = index;
      } else if (!/\s/.test(character)) {
        last = character;
        lastIndex = index;
        word = "";
      }

      index += 1;
    }
  }

  return out.join("");
};

const OPENING: Readonly<Record<string, string>> = { ")": "(", "]": "[" };
const CLOSING: Readonly<Record<string, string>> = { "(": ")", "[": "]" };

/** The index of the bracket that closes the one at `open`, or -1. */
const closingBracket = (code: string, open: number): number => {
  const opening = code[open]!;
  const closing = CLOSING[opening]!;
  let depth = 0;

  for (let index = open; index < code.length; index += 1) {
    if (code[index] === opening) {
      depth += 1;
    } else if (code[index] === closing && --depth === 0) {
      return index;
    }
  }

  return -1;
};

/** The index of the bracket that opens the one at `close`, or -1. */
const openingBracket = (code: string, close: number): number => {
  const closing = code[close]!;
  const opening = OPENING[closing]!;
  let depth = 0;

  for (let index = close; index >= 0; index -= 1) {
    if (code[index] === closing) {
      depth += 1;
    } else if (code[index] === opening && --depth === 0) {
      return index;
    }
  }

  return -1;
};

/**
 * What stands left of an operator that ends at `end`: a chain of names,
 * member accesses and calls (`p.id.is(1)`, `and(a, b)`, `a`), or a group
 * in parentheses. Empty for anything else, a literal among them.
 */
const operandBefore = (code: string, end: number): string => {
  let start = end;

  while (start > 0 && /\s/.test(code[start - 1]!)) {
    start -= 1;
  }

  const stop = start;

  while (start > 0) {
    const character = code[start - 1]!;

    if (character === ")" || character === "]") {
      const open = openingBracket(code, start - 1);

      if (open === -1) {
        break;
      }

      start = open;
    } else if (WORD.test(character) || character === ".") {
      start -= 1;
    } else if (character === "?" && code[start] === ".") {
      start -= 1;
    } else if (/\s/.test(character) && code[start] === ".") {
      // A chain broken over lines: `p.id\n  .is(1)`.
      start -= 1;
    } else {
      break;
    }
  }

  return code.slice(start, stop).trim();
};

/** What a prefix operator at `start - 1` applies to: the same chains, read forward. */
const operandAfter = (code: string, start: number): string => {
  let end = start;

  while (end < code.length && /\s/.test(code[end]!)) {
    end += 1;
  }

  const from = end;

  while (end < code.length) {
    const character = code[end]!;

    if (character === "(" || character === "[") {
      const close = closingBracket(code, end);

      if (close === -1) {
        break;
      }

      end = close + 1;
    } else if (WORD.test(character) || character === ".") {
      end += 1;
    } else if (character === "?" && code[end + 1] === ".") {
      end += 1;
    } else if (/\s/.test(character) && /^\s*\??\./.test(code.slice(end))) {
      end += 1;
    } else {
      break;
    }
  }

  return code.slice(from, end).trim();
};

/**
 * The comparisons of a column that text is searched for. Left out on
 * purpose, because a string, an array, a Set or a Map has them too and the
 * column's key often names a property of the application's own objects
 * (`filters.title.startsWith("a")`): `includes`, `startsWith`, `endsWith`,
 * `contains`, `overlaps`, `has`, `search`.
 */
const CONDITION_METHODS: ReadonlySet<string> = new Set([
  "is",
  "isNot",
  "above",
  "below",
  "atLeast",
  "atMost",
  "between",
  "in",
  "notIn",
  "like",
  "ilike",
  "isDistinctFrom",
]);

/**
 * Whether an operand's text holds the call `<key>.<method>(`: the key as a
 * whole name directly before the dot (`p.authorId.is(`, `authorId.is(`),
 * with nothing between them but the steps of a JSON path
 * (`meta.path("a").is(`). An operand that is a group or a call of `and()`
 * holds it in its text the same way.
 */
const namesCall = (operand: string, [key, method]: ConditionCall): boolean => {
  if (!CONDITION_METHODS.has(method)) {
    return false;
  }

  for (
    let at = operand.indexOf(key);
    at !== -1;
    at = operand.indexOf(key, at + 1)
  ) {
    let index = at + key.length;

    if (WORD.test(operand[at - 1] ?? "") || WORD.test(operand[index] ?? "")) {
      continue;
    }

    for (;;) {
      const member = /^\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\(/.exec(
        operand.slice(index),
      );

      if (member?.[1] === method) {
        return true;
      }

      const close =
        member?.[1] === "path"
          ? closingBracket(operand, index + member[0].length - 1)
          : -1;

      if (close === -1) {
        break;
      }

      index = close + 1;
    }
  }

  return false;
};

/** What a callback's text holds: the calls an `&&` stands after and a `!` stands before. */
type CallbackText = {
  readonly conjunctions: readonly string[];
  readonly negations: readonly string[];
  readonly silent: boolean;
};

const analysed = new Map<string, CallbackText | null>();

const analyse = (text: string): CallbackText | null => {
  // A bound or a native function has no text of its own.
  if (/\{\s*\[native code\]\s*\}\s*$/.test(text)) {
    return null;
  }

  const code = codeOnly(text);

  if (code === undefined) {
    return null;
  }

  // What follows the parameters: `=> …` or `{ … }`.
  const single = /^\s*(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.exec(code);
  let body: string;

  if (single) {
    body = code.slice(single[0].length - 2);
  } else {
    const open = code.indexOf("(");
    const close = open === -1 ? -1 : closingBracket(code, open);

    if (close === -1) {
      return null;
    }

    body = code.slice(close + 1);
  }

  const conjunctions: string[] = [];
  const negations: string[] = [];

  for (
    let index = body.indexOf("&&");
    index !== -1;
    index = body.indexOf("&&", index + 2)
  ) {
    const operand = operandBefore(body, index);

    // `a &&= b` assigns; a call or a group ends in `)`.
    if (body[index + 2] !== "=" && operand.endsWith(")")) {
      conjunctions.push(operand);
    }
  }

  for (
    let index = body.indexOf("!");
    index !== -1;
    index = body.indexOf("!", index + 1)
  ) {
    const operand = operandAfter(body, index + 1);

    // `!=`, `!==` and `!!value` are no negation of a condition.
    if (
      body[index + 1] !== "=" &&
      body[index + 1] !== "!" &&
      body[index - 1] !== "!" &&
      operand.endsWith(")")
    ) {
      negations.push(operand);
    }
  }

  return {
    conjunctions,
    negations,
    silent:
      /^\s*(?:=>\s*)?\{/.test(body) && !/(?<![.\w$])return(?![\w$])/.test(body),
  };
};

/**
 * What a callback's own text says about the conditions it dropped, or
 * undefined for a function without text (bound, native, a proxy) and for a
 * text that cannot be read with certainty. `lost` holds, for each dropped
 * condition, the calls that build it. Several callbacks that built one
 * filter together (`$scope()` narrowed again) are read as one. Read only
 * once a condition was built and not returned; the same text is read once.
 */
export const callbackEvidence = (
  callback: unknown,
  lost: readonly (readonly ConditionCall[])[],
): CallbackEvidence | undefined => {
  if (Array.isArray(callback)) {
    let merged: CallbackEvidence | undefined;

    for (const part of callback) {
      const evidence = callbackEvidence(part, lost);

      if (evidence) {
        merged = merged
          ? {
              conjunction:
                merged.conjunction === -1
                  ? evidence.conjunction
                  : merged.conjunction,
              negation:
                merged.negation === -1 ? evidence.negation : merged.negation,
              silent: merged.silent && evidence.silent,
            }
          : evidence;
      }
    }

    return merged;
  }

  if (typeof callback !== "function") {
    return undefined;
  }

  let text: string;

  try {
    text = Function.prototype.toString.call(callback);
  } catch {
    return undefined;
  }

  let read = analysed.get(text);

  if (read === undefined) {
    if (analysed.size >= 512) {
      analysed.clear();
    }

    try {
      read = analyse(text);
    } catch {
      read = null;
    }

    analysed.set(text, read);
  }

  if (!read) {
    return undefined;
  }

  /** The first lost condition that one of the operands names. */
  const named = (operands: readonly string[]): number =>
    lost.findIndex((calls) =>
      calls.some((call) =>
        operands.some((operand) => namesCall(operand, call)),
      ),
    );

  return {
    conjunction: named(read.conjunctions),
    negation: named(read.negations),
    silent: read.silent,
  };
};

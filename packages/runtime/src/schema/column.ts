/**
 * Column builders. Property-access magic: `text.unique`, `uuid.v7`, `timestamptz.now`.
 *
 * Modifiers return new frozen column definitions. Runtime codecs live under a
 * symbol; schema assembly normalizes defaults for serializable migration snapshots.
 */

import { isDeepStrictEqual } from "node:util";
import {
  arrayCodec,
  builderEncode,
  codecFor,
  jsonText,
  type Codec,
  type RuntimeCodec,
} from "../query/codecs";
import { canonicalType } from "../query/codecs/type-names";
import type { Decimal } from "../query/expressions/column-types";
import { COLUMN_EXPRESSION } from "../query/expressions/nodes";

export const COLUMN_CODEC = Symbol("symmetria.column.codec");

/**
 * Marks a `sql` template as a raw SQL default. `.default()` looks for this
 * brand, never for a shape: `{ kind: "sql", sql }` is a legitimate JSON value.
 */
export const SQL_DEFAULT: unique symbol = Symbol("symmetria.column.sqlDefault");

/** What `.default()` reads off a `sql` template; `sql` throws on interpolations. */
export type SqlDefault = {
  readonly [SQL_DEFAULT]: true;
  readonly sql: string;
};

/** Type-level metadata carried by every column. Kept flat and minimal on purpose:
 *  every extra field here multiplies type instantiations across the whole schema. */
export type ColumnMetadata = {
  valueType: unknown;
  /** What writes accept when it differs from what reads return: a jsonb(schema)'s input. */
  inputType?: unknown;
  /** The query traits of each element, for an array of a jsonb(schema). */
  element?: unknown;
  /**
   * How values compute when it is not by their type alone: `"float"` for real
   * and double precision, `"json"` for jsonb, `"raw"` for a computed `sql<Value>`.
   */
  numeric?: "float" | "json" | "raw" | undefined;
  /**
   * A `date` column: a calendar date, read as text, which an interval moves
   * (`dueOn.plus("1 month")`). Its value type stays `string`.
   */
  date?: true | undefined;
  notNull: boolean;
  hasDefault: boolean;
  generated?: boolean | undefined;
  primaryKey?: boolean | undefined;
  computed?: boolean | undefined;
};

export type ColumnDefault =
  | { kind: "value"; value: unknown }
  | { kind: "sql"; sql: string };

export type ColumnDefinition = {
  sqlType: string;
  notNull: boolean;
  unique: boolean;
  primaryKey: boolean;
  index?: boolean;
  default?: ColumnDefault;
  enumerationValues?: readonly string[];
  /** PostgreSQL type name set with `oneOf(...).typeName()`; otherwise derived from the table and column. */
  enumerationName?: string;
  /** Collation set with `.collate()`; absent when the type's default applies. */
  collation?: string;
  /** SQL name set with `.named()`; otherwise the schema key decides it. */
  sqlName?: string;
  /** Kept out of whole-row reads: the embedding a `.search()` declaration stores. */
  hidden?: boolean;
};

/** The value a column stores and accepts on write: its input type when it declares one. */
export type ColumnInputType<Metadata extends ColumnMetadata> =
  Metadata extends {
    inputType: infer Input;
  }
    ? Input
    : Metadata["valueType"];

/**
 * The query traits of a column (see `ColumnTraits` in the query expressions):
 * how its values compute and, for a jsonb(schema), the input form it stores.
 * An array of a jsonb(schema) also carries the traits of one element, which
 * `path(index)` reads as the column reads its elements: through the schema.
 */
export type MetadataTraits<Metadata> = (Metadata extends {
  numeric: infer Numeric;
}
  ? { readonly numeric: Numeric }
  : {}) &
  (Metadata extends { date: true } ? { readonly date: true } : {}) &
  (Metadata extends { inputType: infer Input }
    ? { readonly stored: Input } & (Metadata extends { element: infer Element }
        ? { readonly element: Element }
        : {})
    : {});

/** Column metadata carrying an expression's query traits, for computed fields. */
export type TraitsMetadata<Traits> = (Traits extends {
  readonly numeric: infer Numeric extends "float" | "json" | "raw";
}
  ? { numeric: Numeric }
  : {}) &
  (Traits extends { readonly date: true } ? { date: true } : {}) &
  (Traits extends { readonly stored: infer Stored }
    ? { inputType: Stored } & (Traits extends {
        readonly element: infer Element;
      }
        ? { element: Element }
        : {})
    : {});

declare const COLUMN_METADATA: unique symbol;
declare const VALUE_BRAND: unique symbol;
/**
 * The mark of a branded value. An interface, so that it has a name where the
 * `Branded` alias is lost: a foreign key to a branded key holds the value
 * through other types, and TypeScript then writes `string & ValueBrand<"UserId">`
 * into a declaration file. The same mark written out is a symbol key no
 * other file can name.
 */
export interface ValueBrand<Name extends string> {
  readonly [VALUE_BRAND]: Name;
}
export type Branded<Value, Name extends string> = Value & ValueBrand<Name>;

type BrandName<Value> = Value extends { readonly [VALUE_BRAND]: infer Name }
  ? Name
  : never;
/**
 * Whether a value type is decimal text, `Decimal` or a brand of it: what
 * `numeric` columns, sums and decimal arithmetic hold. String literals that
 * merely look numeric, such as an enum label `"1"` or `"NaN"`, are not.
 */
export type IsDecimalText<Value> = [Value] extends [Decimal]
  ? [
      `${number}` &
        ([BrandName<Value>] extends [never]
          ? unknown
          : { readonly [VALUE_BRAND]: BrandName<Value> }),
    ] extends [Value]
    ? true
    : false
  : false;

export interface Column<Metadata extends ColumnMetadata = ColumnMetadata> {
  readonly [COLUMN_METADATA]?: Metadata;
  readonly kind: "column";
  readonly definition: ColumnDefinition;
  readonly [COLUMN_CODEC]?: RuntimeCodec;
  /**
   * The column may hold NULL: its value is typed `| null` and an insert may
   * leave it out. A property, not a call; there is no `.notNull()`, since
   * columns are NOT NULL unless marked.
   *
   * @example
   * table({ id: int.auto, title: text, subtitle: text.nullable });
   */
  readonly nullable: Column<
    Omit<Metadata, "notNull"> & {
      notNull: false;
    }
  >;
  /**
   * A UNIQUE constraint. The column is then a key: `find({ email })`,
   * `by.email()`, `upsert(row, { by: "email" })`.
   *
   * @example
   * table({ id: int.auto, email: text.unique });
   */
  readonly unique: Column<Metadata & { unique: true }>;
  /**
   * A B-tree index on this column alone. An index over several columns is
   * declared with `.indexes()` on the table.
   *
   * @example
   * table({ id: int.auto, name: text.index });
   */
  readonly index: Column<Metadata>;
  /**
   * Makes the column the primary key, when the key is not a column called
   * `id`. A key of several columns is `.primaryKey()` on the table.
   *
   * @example
   * table({ code: text.primaryKey, name: text });
   */
  readonly primaryKey: Column<Metadata & { primaryKey: true }>;
  /**
   * PostgreSQL array of this type (`text.array` → `text[]`, `string[]`); its
   * elements compute like the column (JSON elements as JSON).
   *
   * @example
   * table({ id: int.auto, labels: text.array });
   */
  readonly array: Column<
    {
      valueType: Metadata["valueType"][];
      notNull: Metadata["notNull"];
      hasDefault: false;
    } & (Metadata extends { numeric: infer Numeric }
      ? { numeric: Numeric }
      : {}) &
      // A jsonb(schema) stores its input, element by element.
      (Metadata extends { inputType: infer Input }
        ? { inputType: Input[]; element: MetadataTraits<Metadata> }
        : {})
  >;
  /**
   * A name for the value in TypeScript only, so that one table's id is not
   * passed where another's is expected. Nothing changes in SQL.
   *
   * @example
   * table({ id: uuid.v4.brand("UserId"), name: text });
   */
  readonly brand: <const Name extends string>(
    name: Name,
  ) => Column<
    Omit<Metadata, "valueType"> & {
      valueType: Branded<Metadata["valueType"], Name>;
    }
  >;
  /**
   * The column's SQL name when the key should not decide it, such as `"createdAt"`.
   *
   * @example
   * table({ id: int.auto, legacyCode: text.named("LEGACY_CODE").nullable });
   */
  named(sqlName: string): Column<Metadata>;
  /**
   * The column's collation, such as `text.collate("C")` for byte-order comparison
   * and sorting; text-like columns only (other types throw).
   */
  collate(collation: string): Column<Metadata>;
  /**
   * The value an insert uses when it leaves the column out, which makes the
   * column optional on insert: a value of the column's type, or SQL written
   * with the `sql` tag.
   *
   * @example
   * table({ id: int.auto, active: bool.default(true), addedAt: timestamptz.default(sql`now()`) });
   */
  default(
    value:
      | ColumnInputType<Metadata>
      | (Metadata["notNull"] extends false ? null : never)
      | SqlDefault,
  ): Column<
    Omit<Metadata, "hasDefault" | "generated"> & {
      hasDefault: true;
    }
  >;
}

type DefinitionTransform = (definition: ColumnDefinition) => ColumnDefinition;

const defineGetter = (
  target: object,
  name: string,
  get: () => unknown,
): void => {
  Object.defineProperty(target, name, {
    get,
    enumerable: false,
    configurable: false,
  });
};

/** The sentinel SQL defaults of identity columns: `int.auto` and `int.auto.byDefault`. */
export const IDENTITY_ALWAYS = "identity";
export const IDENTITY_BY_DEFAULT = "identity by default";

/** Whether a column default declares an identity column, of either generation. */
export const isIdentityDefault = (value: ColumnDefault | undefined): boolean =>
  value?.kind === "sql" &&
  (value.sql === IDENTITY_ALWAYS || value.sql === IDENTITY_BY_DEFAULT);

/** Built-in types without collations; `collate()` rejects them. */
const NOT_COLLATABLE =
  /^(enum|integer|bigint|smallint|real|double precision|boolean|uuid|timestamptz|timestamp|date|time|interval|bytea|inet|jsonb|json|numeric|tsvector|vector)(\(|\[|$)/;

/** A name PostgreSQL accepts for a type or collation: nonempty, no null bytes, at most 63 bytes. */
const validName = (name: unknown): name is string =>
  typeof name === "string" &&
  !!name &&
  !name.includes("\0") &&
  Buffer.byteLength(name) <= 63;

/** Marks a column builder function so a schema can explain `price: jsonb` instead of `price: jsonb()`. */
export const COLUMN_BUILDER = Symbol("symmetria.column.builder");

const markBuilder = <Builder extends object>(
  builder: Builder,
  example: string,
): Builder =>
  Object.defineProperty(builder, COLUMN_BUILDER, {
    value: example,
    enumerable: false,
  });

/** The usage example recorded on a marked builder, or undefined. */
export const builderExample = (value: unknown): string | undefined =>
  typeof value === "function" && COLUMN_BUILDER in value
    ? String((value as Record<symbol, unknown>)[COLUMN_BUILDER])
    : undefined;

/** Text that is a SQL expression: a function call, or a keyword that reads the clock. */
const SQL_TEXT =
  /^\s*(?:[a-z_][\w.]*\s*\(.*\)|current_(?:timestamp|date|time)|localtime(?:stamp)?)\s*$/is;

/** The types whose values are never text that looks like a call: a time, a number, a uuid. */
const NOT_TEXT =
  /^(?:timestamptz|timestamp|date|time|timetz|uuid|integer|smallint|bigint|numeric|real|double precision|boolean|interval|inet|bytea)(?:\(|$)/;

/**
 * `timestamptz.default("now()")` and `.default("CURRENT_TIMESTAMP")` declare
 * that text as the column's value: DEFAULT 'now()', which PostgreSQL refuses
 * when the table is created (or, for a text column, stores). A string is a
 * value; SQL is written with the `sql` tag. Text columns, enums, JSON and
 * types with a codec of their own keep any string.
 */
const refuseSqlText = (
  definition: ColumnDefinition,
  codec: RuntimeCodec | undefined,
  value: string,
): void => {
  if (
    codec ||
    definition.enumerationValues ||
    !NOT_TEXT.test(definition.sqlType) ||
    !SQL_TEXT.test(value)
  ) {
    return;
  }

  const expression = value.trim();
  const clock = /^(?:now\s*\(\s*\)|current_timestamp|localtimestamp)$/i.test(
    expression,
  );
  const shortcut =
    clock && /^timestamp/.test(definition.sqlType)
      ? `${builderName(definition.sqlType)}.now`
      : /^gen_random_uuid\s*\(\s*\)$/i.test(expression) &&
          definition.sqlType === "uuid"
        ? "uuid.v4"
        : undefined;

  throw new Error(
    `symmetria: default(${JSON.stringify(value)}) declares the text ${JSON.stringify(value)} as the default value, and a ${definition.sqlType} column takes no such text: a string is a value, not SQL. Write ${shortcut ? `${shortcut}, or ` : ""}default(sql\`${expression}\`) for a SQL expression`,
  );
};

/**
 * `timestamptz.default(now())`, `date.default(today())`: an expression of a
 * query, which lives in a query, where a default is a value or SQL written
 * with the `sql` tag.
 */
const refuseExpressionDefault = (definition: ColumnDefinition): never => {
  throw new Error(
    `symmetria: default() takes a value, and it is given an expression of a query, such as now() or today(). Write ${
      /^timestamp/.test(definition.sqlType)
        ? `${builderName(definition.sqlType)}.now for DEFAULT now(), or default(sql\`…\`) for another SQL expression`
        : definition.sqlType === "date"
          ? "default(sql`CURRENT_DATE`) for the current date, or default(sql`…`) for another SQL expression"
          : "default(sql`…`) for a SQL expression"
    }`,
  );
};

/** How each builder is written, where it is not its SQL type's name. */
const BUILDER_NAMES: Readonly<Record<string, string>> = Object.freeze({
  integer: "int",
  boolean: "bool",
  "double precision": "doublePrecision",
  enum: "oneOf(…)",
  jsonb: "jsonb()",
});

/** A column as a schema writes it: `int`, `numeric(10,2)`, `oneOf(…)`. */
const builderName = (sqlType: string): string =>
  Object.hasOwn(BUILDER_NAMES, sqlType) ? BUILDER_NAMES[sqlType]! : sqlType;

/**
 * What a column says when it is called. Other libraries declare a column by
 * calling its type and its modifiers (`int().primaryKey()`,
 * `text("name").notNull()`); here both are properties.
 */
const columnCalled = (spelling: string, argumentsList: unknown[]): Error =>
  new Error(
    `symmetria: ${spelling} is a column, not a function: write ${spelling} without the parentheses. A column and its modifiers are properties (int.auto, text.unique, int.primaryKey, text.nullable, text.array); only default(value), named("sql_name"), collate(…), numeric(10, 2), varchar(255) and timestamptz(3) take arguments. A column is NOT NULL unless it ends in .nullable${
      typeof argumentsList[0] === "string"
        ? `, and its SQL name comes from its key in table({ … }) (camelCase becomes snake_case): .named(${JSON.stringify(argumentsList[0])}) sets another`
        : ""
    }`,
  );

/**
 * `varchar("name", { length: 255 })`, `numeric({ precision: 10, scale: 2 })`:
 * another library's call of a builder that here takes numbers only.
 */
const refuseForeignCall = (
  builder: string,
  example: string,
  argumentsList: readonly unknown[],
): void => {
  const [first] = argumentsList;

  if (typeof first !== "string" && (typeof first !== "object" || !first)) {
    return;
  }

  throw new Error(
    `symmetria: ${builder}(${typeof first === "string" ? JSON.stringify(first) : "{ … }"}${argumentsList.length > 1 ? ", …" : ""}) is another library's form: write ${example}${
      typeof first === "string"
        ? `. A column's SQL name comes from its key in table({ … }) (camelCase becomes snake_case); .named(${JSON.stringify(first)}) sets another`
        : ""
    }`,
  );
};

/**
 * Modifiers of Drizzle and Prisma that a column has no member for, and what
 * each is here. A column inherits them as functions that throw when called;
 * left uncalled in a table, one is called as a thunk is, and throws there.
 */
const FOREIGN_MODIFIERS: Readonly<Record<string, string>> = Object.freeze({
  notNull:
    "a column is NOT NULL already, so remove it; .nullable is the opposite",
  defaultNow: "write timestamptz.now for DEFAULT now()",
  autoincrement: "write int.auto (or bigint.auto) for an identity column",
  generatedAlwaysAsIdentity:
    "write int.auto (or bigint.auto) for an identity column",
  generatedByDefaultAsIdentity:
    "write int.auto.byDefault for an identity column that takes explicit values",
  defaultRandom: "write uuid.v4 for DEFAULT gen_random_uuid()",
  references:
    "a foreign key is declared by naming the table, author: one(users.posts) or author: users, which creates authorId",
  $type:
    "the TypeScript type of a column is set with brand(name), or jsonb<Type>() for JSON",
  $default:
    "a default computed in JavaScript is not supported; write default(value), or default(sql`…`) for a SQL expression",
  $defaultFn:
    "a default computed in JavaScript is not supported; write default(value), or default(sql`…`) for a SQL expression",
  $onUpdate:
    "a value set on every update is not supported; set it in update(), such as update({ updatedAt: now() })",
});

/** What every column inherits: a function's own members and the modifiers above. */
const columnPrototype: object = Object.freeze(
  Object.create(
    Function.prototype,
    Object.fromEntries(
      Object.entries(FOREIGN_MODIFIERS).map(([name, instead]) => [
        name,
        {
          value: Object.defineProperty(
            () => {
              throw new Error(
                `symmetria: ${name}() is another library's column modifier: ${instead}`,
              );
            },
            "name",
            { value: name },
          ),
        },
      ]),
    ),
  ),
);

const makeColumn = (
  definition: ColumnDefinition,
  extras: Record<string, DefinitionTransform> = {},
  codec?: RuntimeCodec,
  call?: (...argumentsList: never[]) => Column,
  /** The column as the schema wrote it so far, for errors: `int.primaryKey`. */
  spelling = builderName(definition.sqlType),
): Column => {
  // A callable column (`numeric` / `numeric(10, 2)`) is built onto its
  // function. Every other column is a function too, so that calling it
  // (`int()`, `text.unique()`) says what to write instead of "is not a
  // function"; its type has no call signature.
  const column = Object.assign(
    call ??
      ((...argumentsList: unknown[]): never => {
        throw columnCalled(spelling, argumentsList);
      }),
    {
      kind: "column" as const,
      definition: Object.freeze({ ...definition }),
      ...(codec ? { [COLUMN_CODEC]: codec } : {}),
      brand: (name: string) => {
        if (!name) {
          throw new Error("symmetria: brand() requires a name");
        }

        return column;
      },
    },
  );

  Object.setPrototypeOf(column, columnPrototype);
  // What a debugger and an error print for it: `[Function: int.primaryKey]`.
  Object.defineProperty(column, "name", { value: spelling });

  const chain = (nextDefinition: ColumnDefinition, step: string) =>
    makeColumn(nextDefinition, extras, codec, undefined, `${spelling}${step}`);

  defineGetter(column, "nullable", () =>
    chain({ ...definition, notNull: false }, ".nullable"),
  );
  defineGetter(column, "unique", () =>
    chain({ ...definition, unique: true }, ".unique"),
  );
  defineGetter(column, "index", () =>
    chain({ ...definition, index: true }, ".index"),
  );
  defineGetter(column, "primaryKey", () =>
    chain({ ...definition, primaryKey: true }, ".primaryKey"),
  );
  defineGetter(column, "array", () => {
    if (definition.enumerationValues || definition.sqlType.endsWith("[]")) {
      throw new Error(
        "symmetria: arrays are available for scalar, non-enum column types",
      );
    }

    if (isVectorType(definition.sqlType)) {
      throw new Error("symmetria: vector columns cannot be arrays");
    }

    if (isIdentityDefault(definition.default)) {
      throw new Error("symmetria: identity columns cannot be arrays");
    }

    return makeColumn(
      {
        sqlType: `${definition.sqlType}[]`,
        notNull: definition.notNull,
        unique: false,
        primaryKey: false,
        ...(definition.sqlName !== undefined
          ? { sqlName: definition.sqlName }
          : {}),
        ...(definition.collation !== undefined
          ? { collation: definition.collation }
          : {}),
      },
      {},
      arrayCodec(definition.sqlType, codec ?? codecFor(definition.sqlType)),
      undefined,
      `${spelling}.array`,
    );
  });

  for (const [name, transform] of Object.entries(extras)) {
    defineGetter(column, name, () => chain(transform(definition), `.${name}`));
  }

  Object.defineProperty(column, "named", {
    value: (sqlName: string) => {
      if (typeof sqlName !== "string" || !sqlName) {
        throw new Error("symmetria: named() expects the column's SQL name");
      }

      return chain(
        { ...definition, sqlName },
        `.named(${JSON.stringify(sqlName)})`,
      );
    },
    enumerable: false,
  });

  Object.defineProperty(column, "collate", {
    value: (collation: string) => {
      if (!validName(collation)) {
        throw new Error(
          'symmetria: collate() expects a collation name, such as "C"',
        );
      }

      if (
        definition.enumerationValues ||
        NOT_COLLATABLE.test(definition.sqlType)
      ) {
        throw new Error(
          `symmetria: collate() needs a text column; ${definition.sqlType} has no collation`,
        );
      }

      return chain(
        { ...definition, collation },
        `.collate(${JSON.stringify(collation)})`,
      );
    },
    enumerable: false,
  });

  // Enum columns can name their PostgreSQL type, which several columns may share.
  if (definition.enumerationValues) {
    Object.defineProperty(column, "typeName", {
      value: (name: string) => {
        if (!validName(name)) {
          throw new Error(
            'symmetria: typeName() expects the enum type\'s SQL name, such as "Role"',
          );
        }

        return chain(
          { ...definition, enumerationName: name },
          `.typeName(${JSON.stringify(name)})`,
        );
      },
      enumerable: false,
    });
  }

  Object.defineProperty(column, "default", {
    value: (value: unknown) => {
      // Only a branded `sql` template is raw SQL; a plain object of the
      // same shape is a value, as a jsonb column may well store one.
      const isSql =
        typeof value === "object" && value !== null && SQL_DEFAULT in value;

      if (typeof value === "string") {
        refuseSqlText(definition, codec, value);
      }

      // A `sql` template is an expression too; its brand makes it a default.
      if (
        !isSql &&
        typeof value === "object" &&
        value !== null &&
        COLUMN_EXPRESSION in value
      ) {
        refuseExpressionDefault(definition);
      }

      return chain(
        {
          ...definition,
          default: isSql
            ? { kind: "sql", sql: (value as SqlDefault).sql }
            : { kind: "value", value },
        },
        ".default(…)",
      );
    },
    enumerable: false,
  });

  return Object.freeze(column) as unknown as Column;
};

const base = (
  sqlType: string,
  extras?: Record<string, DefinitionTransform>,
): Column => {
  return makeColumn(
    { sqlType, notNull: true, unique: false, primaryKey: false },
    extras,
  );
};

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

export interface UuidColumn
  extends Column<{
    valueType: string;
    notNull: true;
    hasDefault: false;
  }> {
  /**
   * A UUID the database generates: `DEFAULT gen_random_uuid()`.
   *
   * @example
   * table({ id: uuid.v4, name: text });
   */
  readonly v4: Column<{ valueType: string; notNull: true; hasDefault: true }>;
  /** default uuidv7() (PostgreSQL 18+) */
  readonly v7: Column<{ valueType: string; notNull: true; hasDefault: true }>;
}

/** `GENERATED ALWAYS AS IDENTITY`; `.byDefault` also accepts explicit values. */
export interface IdentityColumn<Value>
  extends Column<{
    valueType: Value;
    notNull: true;
    hasDefault: true;
    generated: true;
  }> {
  /**
   * `GENERATED BY DEFAULT AS IDENTITY`: inserts may supply their own value, as
   * with `serial`, so code that writes explicit ids keeps working.
   */
  readonly byDefault: Column<{
    valueType: Value;
    notNull: true;
    hasDefault: true;
  }>;
}

export interface IntegerColumn
  extends Column<{
    valueType: number;
    notNull: true;
    hasDefault: false;
  }> {
  /**
   * An identity column: PostgreSQL numbers the rows
   * (`GENERATED ALWAYS AS IDENTITY`) and an insert leaves the column out.
   * Not `serial()`, not `.autoincrement()`, not `int().primaryKey()`.
   *
   * @example
   * table({ id: int.auto, title: text });
   */
  readonly auto: IdentityColumn<number>;
}

export interface BigintColumn
  extends Column<{
    valueType: bigint;
    notNull: true;
    hasDefault: false;
  }> {
  /**
   * An identity column: PostgreSQL numbers the rows
   * (`GENERATED ALWAYS AS IDENTITY`) and an insert leaves the column out.
   *
   * @example
   * table({ id: bigint.auto, title: text });
   */
  readonly auto: IdentityColumn<bigint>;
}

export interface TimestampWithTimeZoneColumn
  extends Column<{
    valueType: Date;
    notNull: true;
    hasDefault: false;
  }> {
  /**
   * `DEFAULT now()`: the time of the insert, unless the insert gives one.
   *
   * @example
   * table({ id: int.auto, createdAt: timestamptz.now });
   */
  readonly now: Column<{ valueType: Date; notNull: true; hasDefault: true }>;
}

/**
 * A `uuid` column, read as a string. `uuid.v4` makes the database generate
 * the value, which suits a primary key.
 *
 * @example
 * table({ id: uuid.v4, token: uuid.unique });
 */
export const uuid = base("uuid", {
  v4: (definition) => ({
    ...definition,
    default: { kind: "sql", sql: "gen_random_uuid()" },
  }),
  v7: (definition) => ({
    ...definition,
    default: { kind: "sql", sql: "uuidv7()" },
  }),
}) as UuidColumn;

/**
 * A `text` column. Builders are used as they are, not called: `text`,
 * `text.nullable`, `text.unique`. Not `text()`, not `text("name")`: the
 * column's name is its key in `table()`.
 *
 * @example
 * table({ id: int.auto, title: text, subtitle: text.nullable });
 */
export const text = base("text") as Column<{
  valueType: string;
  notNull: true;
  hasDefault: false;
}>;

/** `.auto` and `.auto.byDefault` of the integer builders. */
const identityExtras: Record<string, DefinitionTransform> = {
  auto: (definition) => ({
    ...definition,
    default: { kind: "sql", sql: IDENTITY_ALWAYS },
  }),
  byDefault: (definition) => {
    if (!isIdentityDefault(definition.default)) {
      throw new Error(
        "symmetria: byDefault follows auto, as in int.auto.byDefault",
      );
    }

    return {
      ...definition,
      default: { kind: "sql", sql: IDENTITY_BY_DEFAULT },
    };
  },
};

/**
 * An `integer` column, read as a number. `int.auto` is an identity key.
 *
 * @example
 * table({ id: int.auto, stock: int.default(0) });
 */
export const int = base("integer", identityExtras) as IntegerColumn;

/**
 * A `bigint` column, read as a JavaScript `bigint` (`10n`), which
 * `JSON.stringify` refuses without a replacer. Writes and comparisons also
 * take a safe integer number.
 *
 * @example
 * table({ id: bigint.auto, views: bigint.default(0n) });
 */
export const bigint = base("bigint", identityExtras) as BigintColumn;

/**
 * A `boolean` column. In `where` the column is a condition by itself.
 *
 * @example
 * table({ id: int.auto, active: bool.default(true) });
 */
export const bool = base("boolean") as Column<{
  valueType: boolean;
  notNull: true;
  hasDefault: false;
}>;

/** Floats compute in double precision: dividing one keeps the fraction as a number. */
export type FloatColumn = Column<{
  valueType: number;
  numeric: "float";
  notNull: true;
  hasDefault: false;
}>;
export type StringColumn = Column<{
  valueType: string;
  notNull: true;
  hasDefault: false;
}>;

/** 16-bit integer; `smallint.auto` is an identity column like `int.auto`. */
export const smallint = base("smallint", identityExtras) as IntegerColumn;
/** Single-precision float; `NaN` and `±Infinity` round-trip. */
export const real = base("real") as FloatColumn;
/** Double-precision float; `NaN` and `±Infinity` round-trip. */
export const doublePrecision = base("double precision") as FloatColumn;
/**
 * A calendar date: read and written as text, and marked as a date so that an
 * interval moves it (`dueOn.plus("1 month")`), as it moves `today()`.
 */
export type DateColumn = Column<{
  valueType: string;
  date: true;
  notNull: true;
  hasDefault: false;
}>;
/**
 * Calendar date as `YYYY-MM-DD` text: no time zone shifts on either driver.
 *
 * @example
 * table({ id: int.auto, day: date.nullable }); // read and written as "2026-03-15"
 */
export const date = base("date") as DateColumn;
/** Time of day as `HH:MM:SS[.ffffff]` text. */
export const time = base("time") as StringColumn;
/** Interval in PostgreSQL's text form, such as `1 day 02:00:00`. */
export const interval = base("interval") as StringColumn;
/** Binary data as `Uint8Array`. */
export const bytea = base("bytea") as Column<{
  valueType: Uint8Array;
  notNull: true;
  hasDefault: false;
}>;
/** IPv4 or IPv6 address as text, such as `10.0.0.1` or `::1/128`. */
export const inet = base("inet") as StringColumn;

const nowDefault: Record<string, DefinitionTransform> = {
  now: (definition) => ({
    ...definition,
    default: { kind: "sql", sql: "now()" },
  }),
};

/** A timestamp builder usable bare (`timestamptz`) or with fractional-second precision (`timestamptz(3)`). */
const timestampBuilder = (sqlType: "timestamptz" | "timestamp") =>
  makeColumn(
    { sqlType, notNull: true, unique: false, primaryKey: false },
    nowDefault,
    undefined,
    (precision?: number, ...rest: unknown[]) => {
      refuseForeignCall(
        sqlType,
        `${sqlType}, or ${sqlType}(3) for a precision`,
        [precision, ...rest],
      );

      if (
        precision !== undefined &&
        (!Number.isInteger(precision) || precision < 0 || precision > 6)
      ) {
        throw new Error(
          `symmetria: ${sqlType} precision must be an integer between 0 and 6`,
        );
      }

      return base(
        precision === undefined ? sqlType : `${sqlType}(${precision})`,
        nowDefault,
      );
    },
  );

/** `timestamp with time zone`, read as a `Date`. */
export type TimestamptzColumn = TimestampWithTimeZoneColumn &
  ((precision?: number) => TimestampWithTimeZoneColumn);

/**
 * `timestamp with time zone`, read and written as a `Date`.
 * `timestamptz.now` defaults to the time of the insert; `timestamptz(3)`
 * sets the precision.
 *
 * @example
 * table({ id: int.auto, createdAt: timestamptz.now, seenAt: timestamptz.nullable });
 */
export const timestamptz = timestampBuilder("timestamptz") as TimestamptzColumn;

/**
 * `timestamp without time zone`, read and written as UTC `Date` values: the
 * convention of Prisma, Drizzle and Rails, and what Bun.SQL already does.
 * `timestamp(3)` sets millisecond precision, as Prisma declares it.
 */
export const timestamp = timestampBuilder("timestamp") as TimestamptzColumn;

export type VarcharMetadata = {
  valueType: string;
  notNull: true;
  hasDefault: false;
};
/** `varchar` alone is PostgreSQL `character varying` without a limit; `varchar(255)` sets one. */
export type VarcharColumn = Column<VarcharMetadata> &
  ((length: number) => Column<VarcharMetadata>);

/**
 * `varchar` without a limit, or `varchar(255)` with one; read as a string.
 *
 * @example
 * table({ id: int.auto, code: varchar(8).unique });
 */
export const varchar: VarcharColumn = makeColumn(
  { sqlType: "varchar", notNull: true, unique: false, primaryKey: false },
  {},
  undefined,
  (length: number, ...rest: unknown[]) => {
    refuseForeignCall("varchar", "varchar(255), or varchar without a limit", [
      length,
      ...rest,
    ]);

    if (!Number.isSafeInteger(length) || length <= 0) {
      throw new Error("symmetria: varchar length must be a positive integer");
    }

    return base(`varchar(${length})`);
  },
) as VarcharColumn;

/** Minimal Standard Schema contract (https://standardschema.dev): Zod, Valibot, ArkType and friends. */
export type StandardSchema<Output = unknown, Input = unknown> = {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => StandardResult<Output> | Promise<StandardResult<Output>>;
    /** Type-only: the schema's input and output, when it declares them. */
    readonly types?:
      | { readonly input: Input; readonly output: Output }
      | undefined;
  };
};
// Matches the Standard Schema V1 spec, whose optional members include undefined
// (required for compatibility under exactOptionalPropertyTypes).
type StandardIssue = {
  readonly message: string;
  readonly path?:
    | readonly (PropertyKey | { readonly key: PropertyKey })[]
    | undefined;
};
type StandardResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly StandardIssue[] };
/** The `value` of `validate`'s successful results; a failure result widened with `value?: undefined` adds nothing. */
type ValidatedOutput<Schema> = Schema extends {
  readonly "~standard": { readonly validate: (value: unknown) => infer Result };
}
  ? Exclude<Awaited<Result>, { readonly issues: readonly unknown[] }> extends {
      readonly value: infer Output;
    }
    ? Output
    : never
  : never;
/** The value a schema returns after its transforms: its declared output type, else what `validate` returns. */
export type StandardOutput<Schema> = Schema extends {
  readonly "~standard": { readonly types?: infer Types };
}
  ? NonNullable<Types> extends { readonly output: infer Output }
    ? Output
    : ValidatedOutput<Schema>
  : ValidatedOutput<Schema>;
/** The value a schema validates before its transforms; its output when it declares no input type. */
export type StandardInput<Schema> = Schema extends {
  readonly "~standard": { readonly types?: infer Types };
}
  ? NonNullable<Types> extends { readonly input: infer Input }
    ? Input
    : StandardOutput<Schema>
  : StandardOutput<Schema>;

/** JSON values compute in double precision and order as jsonb. */
export type JsonbColumn<Value> = Column<{
  valueType: Value;
  numeric: "json";
  notNull: true;
  hasDefault: false;
}>;
/**
 * Reads return the schema's output; writes, filters, `contains()` and paths
 * take its input, which is what is stored.
 */
export type SchemaJsonbColumn<Schema> = Column<{
  valueType: StandardOutput<Schema>;
  inputType: StandardInput<Schema>;
  numeric: "json";
  notNull: true;
  hasDefault: false;
}>;

const formatIssue = (issue: StandardIssue): string => {
  const path = (issue.path ?? [])
    .map((segment) =>
      String(
        typeof segment === "object" && segment !== null && "key" in segment
          ? segment.key
          : segment,
      ),
    )
    .join(".");

  return path ? `${path}: ${issue.message}` : issue.message;
};

/**
 * `jsonb<Value>()` trusts the type; `jsonb(schema)` validates every written and
 * read value with a Standard Schema. The database stores the schema's input
 * form: a write is validated but stored as given, so transforms run once, on
 * read, and reads return the schema's output.
 */
export const jsonb: {
  /**
   * A `jsonb` column typed by hand: what it holds is trusted to be `Value`.
   * Read a key with `path()`, change one with `set()`.
   *
   * @example
   * table({ id: int.auto, meta: jsonb<{ theme?: string }>().nullable });
   */
  <Value>(): JsonbColumn<Value>;
  /**
   * A `jsonb` column checked by a Standard Schema (Zod, Valibot, ArkType) on
   * every write and read: `jsonb(z.object({ theme: z.string() }))`.
   */
  <Schema extends StandardSchema>(schema: Schema): SchemaJsonbColumn<Schema>;
} = (schema?: StandardSchema): never => {
  if (!schema) {
    return base("jsonb") as never;
  }

  if (typeof schema["~standard"]?.validate !== "function") {
    throw new Error("symmetria: jsonb() expects a Standard Schema object");
  }

  const validate = (value: unknown): unknown => {
    const result = schema["~standard"].validate(value);

    if (result instanceof Promise) {
      throw new Error("symmetria: jsonb() schemas must validate synchronously");
    }

    if (result.issues) {
      throw new Error(
        `symmetria: invalid jsonb value: ${result.issues.map(formatIssue).join("; ")}`,
      );
    }

    return result.value;
  };

  return makeColumn(
    { sqlType: "jsonb", notNull: true, unique: false, primaryKey: false },
    {},
    Object.freeze({
      // Storing the output would run the transforms again on every read.
      encoding: schema,
      encode: (value: unknown) => {
        const text = jsonText(value);
        // Check the document a read will actually see. When serialization
        // changes the input (a Date, toJSON(), even -0), both forms must pass.
        const stored: unknown = JSON.parse(text);
        if (!isDeepStrictEqual(value, stored)) {
          validate(value);
        }
        validate(stored);
        return text;
      },
      decode: validate,
      storedJson: true as const,
      parameterCast: "jsonb" as const,
    }),
  ) as never;
};

// The call form preserves enum labels as a literal union through a const type parameter.

export interface EnumerationColumn<Value extends string>
  extends Column<{
    valueType: Value;
    notNull: true;
    hasDefault: false;
  }> {
  /**
   * The PostgreSQL type's name, such as Prisma's `"Role"`; without it the type is
   * `<table>_<column>_enum`. Columns naming the same type share one, so their
   * labels must match.
   */
  typeName(name: string): EnumerationColumn<Value>;
}

/**
 * A PostgreSQL enum column: its labels are the arguments and its value is
 * their union. Not `oneOf(["a", "b"])`: each label is an argument.
 *
 * @example
 * table({ id: int.auto, state: oneOf("draft", "published").default("draft") });
 */
export const oneOf = <const Values extends readonly [string, ...string[]]>(
  ...values: Values
): EnumerationColumn<Values[number]> => {
  // `oneOf(["a", "b"])` (Zod's and Drizzle's list) would declare one label
  // that is a list.
  const list = (values as readonly unknown[]).find((value) =>
    Array.isArray(value),
  ) as readonly unknown[] | undefined;

  if (list) {
    const labels = list.map((label) => JSON.stringify(label)).join(", ");

    throw new Error(
      `symmetria: oneOf() takes its labels as arguments, not as a list: write oneOf(${labels})${
        typeof values[0] === "string"
          ? `; the PostgreSQL type is named with oneOf(${labels}).typeName(${JSON.stringify(values[0])})`
          : ""
      }`,
    );
  }

  return makeColumn({
    sqlType: "enum",
    notNull: true,
    unique: false,
    primaryKey: false,
    enumerationValues: values,
  }) as EnumerationColumn<Values[number]>;
};

export const isColumn = (value: unknown): value is Column => {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    (value as { kind?: unknown }).kind === "column"
  );
};

/** Decimal text (`"202.10"`), kept exact; see `Decimal`. */
export type NumericMetadata = {
  valueType: Decimal;
  notNull: true;
  hasDefault: false;
};
/** `numeric` alone is unconstrained; `numeric(10, 2)` fixes precision and scale. */
export type NumericColumn = Column<NumericMetadata> &
  ((precision?: number, scale?: number) => Column<NumericMetadata>);

/**
 * A `numeric` column: an exact decimal, read and written as text
 * (`"19.90"`), never as a float. `numeric(10, 2)` fixes precision and scale.
 *
 * @example
 * table({ id: int.auto, price: numeric(10, 2).nullable });
 */
export const numeric: NumericColumn = makeColumn(
  { sqlType: "numeric", notNull: true, unique: false, primaryKey: false },
  {},
  undefined,
  (precision?: number, scale?: number) => {
    refuseForeignCall(
      "numeric",
      "numeric(10, 2) for a precision and scale, or numeric alone",
      scale === undefined ? [precision] : [precision, scale],
    );

    if (
      precision !== undefined &&
      (!Number.isInteger(precision) || precision < 1 || precision > 1000)
    ) {
      throw new Error(
        "symmetria: numeric precision must be between 1 and 1000",
      );
    }

    if (
      scale !== undefined &&
      (precision === undefined ||
        !Number.isInteger(scale) ||
        scale < 0 ||
        scale > precision)
    ) {
      throw new Error(
        "symmetria: numeric scale must be between zero and precision",
      );
    }

    return base(
      precision === undefined
        ? "numeric"
        : `numeric(${precision}${scale === undefined ? "" : `,${scale}`})`,
    );
  },
) as NumericColumn;

/**
 * How `customType()` values are read and written: an application codec, the
 * `base` type the values have (a domain's base type, such as
 * `"numeric(30,10)"`), or both. With `base` alone, values read and write as
 * that type's builder does them; with both, `decode` receives the value as the
 * base type reads it and `encode`'s result is written as the base type. The
 * base is not part of the DDL: the column keeps the type it is declared with.
 */
export type CustomTypeOptions<Value> =
  | (Codec<Value> & { readonly base?: string | undefined })
  | {
      readonly base: string;
      readonly encode?: undefined;
      readonly decode?: undefined;
    };

const sameValue = (value: unknown): unknown => value;

/** A customType codec over a base type: the base's codec, then the application's. */
const baseCodec = (
  sqlType: string,
  declaredBase: unknown,
  codec: Partial<Codec<unknown>>,
): RuntimeCodec => {
  if (typeof declaredBase !== "string" || !declaredBase.trim()) {
    throw new Error(
      `symmetria: customType("${sqlType}") base must be a SQL type name such as "numeric(30,10)"`,
    );
  }

  if (!codec.encode !== !codec.decode) {
    throw new Error(
      `symmetria: customType("${sqlType}") takes encode and decode together, or neither with a base`,
    );
  }

  const base = canonicalType(declaredBase);
  const inner = codecFor(base);
  const { encode, decode } = codec;

  if (!encode || !decode) {
    return Object.freeze(
      inner
        ? { ...inner, sqlType, base }
        : {
            encode: sameValue,
            decode: sameValue,
            passthrough: true,
            sqlType,
            base,
          },
    );
  }

  return Object.freeze({
    ...inner,
    sqlType,
    base,
    // A custom conversion does not use the base type's parameter identity.
    ...(inner?.encoding ? { encoding: encode } : {}),
    encode: inner
      ? (value: unknown) => {
          const encoded = encode(value);

          return encoded == null ? encoded : inner.encode(encoded as never);
        }
      : encode,
    decode: inner ? (value: unknown) => decode(inner.decode(value)) : decode,
  });
};

/**
 * A column of a PostgreSQL type that has no builder: the type's SQL name,
 * and how its values are written (`encode`) and read (`decode`).
 *
 * @example
 * const citext = customType<string>("citext", { encode: (value) => value, decode: String });
 * table({ id: int.auto, handle: citext.unique });
 */
export const customType = <Value>(
  sqlType: string,
  options: CustomTypeOptions<Value>,
): Column<{ valueType: Value; notNull: true; hasDefault: false }> => {
  // Plain JavaScript may leave the options out (or pass null): the column
  // then reads and writes values as any column of that SQL type does.
  if (options === undefined || options === null) {
    return makeColumn({
      sqlType,
      notNull: true,
      unique: false,
      primaryKey: false,
    }) as Column<{ valueType: Value; notNull: true; hasDefault: false }>;
  }

  const { base, ...codec } = options;

  return makeColumn(
    { sqlType, notNull: true, unique: false, primaryKey: false },
    {},
    base === undefined
      ? Object.freeze({ ...(codec as Codec<Value>), sqlType })
      : baseCodec(sqlType, base, codec as Partial<Codec<unknown>>),
  ) as Column<{ valueType: Value; notNull: true; hasDefault: false }>;
};

/** A stored full-text document; `search()` and `searchRank()` use it directly, without `to_tsvector()`. */
export type TsVector = Branded<string, "tsvector">;

/**
 * `tsvector` column. Write it with `sql.of(tsvector)\`to_tsvector('english', ${title})\``
 * or keep it current with a trigger; read values are PostgreSQL's lexeme text.
 */
export const tsvector = customType<TsVector>("tsvector", {
  // A builder's encode: a tsvector value is text, never a list.
  encode: builderEncode((value: TsVector) => value),
  decode: (value) => String(value) as TsVector,
});

/** pgvector's types: `vector(n)` and, in half precision, `halfvec(n)`. */
export const isVectorType = (sqlType: string): boolean =>
  /^(?:vector|halfvec)(?:\(|$)/.test(sqlType);

/** A pgvector embedding; declared with `vector(n)` from `symmetria/vector`, written as `number[]`. */
export type Vector = Branded<number[], "vector">;

/** The same column, kept out of whole-row reads; see `ColumnDefinition.hidden`. */
export const hiddenColumn = (column: Column): Column =>
  makeColumn(
    { ...column.definition, hidden: true },
    {},
    (column as { [COLUMN_CODEC]?: RuntimeCodec })[COLUMN_CODEC],
  );

/**
 * A column whose codec also controls parameter casts; for package entries such as
 * `symmetria/vector`. Not part of the public API.
 * @internal
 */
export const typedColumn = <Value>(
  sqlType: string,
  codec: RuntimeCodec,
): Column<{ valueType: Value; notNull: true; hasDefault: false }> =>
  makeColumn(
    { sqlType, notNull: true, unique: false, primaryKey: false },
    {},
    Object.freeze({ ...codec, sqlType: codec.sqlType ?? sqlType }),
  ) as Column<{ valueType: Value; notNull: true; hasDefault: false }>;

markBuilder(jsonb, "jsonb<Value>() or jsonb(standardSchema)");
markBuilder(oneOf, 'oneOf("draft", "published")');
markBuilder(customType, 'customType<Value>("sql_type", { encode, decode })');

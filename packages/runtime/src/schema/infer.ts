/**
 * Row inference for standalone table() declarations, used by index, check and
 * computed callbacks. Public schema and query inference lives in model.ts and query/select/types.ts.
 * NonNullable removes optionality allowed by the ColumnInput type;
 * undefined definitions are rejected during runtime schema assembly.
 */

import type {
  ColumnInputType,
  ColumnMetadata,
  Column,
  IsDecimalText,
  MetadataTraits,
  TsVector,
  Vector,
} from "./column";
import type { SelectedColumn } from "../query/expressions/nodes";
import type { UpdateValues } from "../query/write/types";
import type { Marker } from "./slots";
import type {
  PrimaryKeyNames,
  ReferenceBuilder,
  ReferenceFlags,
  SelfReference,
  Table,
} from "./table";

type Flatten<Value> = {
  [PropertyName in keyof Value]: Value[PropertyName];
} & {};

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

type ReadColumn<Columns, ColumnName extends keyof Columns> = NonNullable<
  Columns[ColumnName]
>;

type ColumnMetadataOf<Definition> =
  Definition extends Column<infer Metadata> ? Metadata : never;

type ScalarColumnNames<Columns> = {
  [ColumnName in keyof Columns & string]: ReadColumn<
    Columns,
    ColumnName
  > extends { kind: "column" }
    ? ColumnName
    : never;
}[keyof Columns & string];

/** Slots and many-to-many declarations describe relations; the row has no column for them. */
type MarkerNames<Columns> = {
  [ColumnName in keyof Columns & string]: ReadColumn<
    Columns,
    ColumnName
  > extends Marker
    ? ColumnName
    : never;
}[keyof Columns & string];

type TableReferenceNames<Columns> = Exclude<
  keyof Columns & string,
  ScalarColumnNames<Columns> | MarkerNames<Columns>
>;

type TableColumnValue<Definition> =
  ColumnMetadataOf<Definition> extends infer Metadata extends ColumnMetadata
    ? Metadata["notNull"] extends true
      ? Metadata["valueType"]
      : Metadata["valueType"] | null
    : never;

/** What a write accepts: a jsonb(schema)'s input type, otherwise the read type. */
type TableColumnWriteValue<Definition> =
  ColumnMetadataOf<Definition> extends infer Metadata extends ColumnMetadata
    ? Metadata["notNull"] extends true
      ? ColumnInputType<Metadata>
      : ColumnInputType<Metadata> | null
    : never;

/**
 * The query traits of the columns that have any (float, jsonb and date
 * columns, a jsonb(schema)'s stored input), so query columns compute and
 * compare like the SQL columns. References and other columns have none.
 */
export type TableTraits<Columns> = {
  [ColumnName in keyof Columns & string as ReadColumn<
    Columns,
    ColumnName
  > extends Column<infer Metadata>
    ? Metadata extends
        | { numeric: unknown }
        | { inputType: unknown }
        | { date: true }
      ? ColumnName
      : never
    : never]: MetadataTraits<ColumnMetadataOf<ReadColumn<Columns, ColumnName>>>;
};

// ---------------------------------------------------------------------------
// Reference targets
// ---------------------------------------------------------------------------

type TargetColumnsOf<Value, SelfColumns> =
  Value extends Table<infer Columns>
    ? Columns
    : Value extends () => Table<infer Columns>
      ? Columns
      : Value extends SelfReference<ReferenceFlags>
        ? SelfColumns
        : Value extends ReferenceBuilder<infer Columns, ReferenceFlags>
          ? Columns
          : never;

type ReferenceFlagsOf<Value> =
  Value extends ReferenceBuilder<Record<string, unknown>, infer Flags>
    ? Flags
    : Value extends SelfReference<infer Flags>
      ? Flags
      : {};

type PrimaryKeyType<Columns> = ColumnMetadataOf<
  ReadColumn<Columns, PrimaryKeyNames<Columns>[number] & keyof Columns>
>["valueType"];

type TableReferenceTarget<
  Columns,
  ColumnName extends keyof Columns,
> = TargetColumnsOf<ReadColumn<Columns, ColumnName>, Columns>;

/** The value a reference stores: the target's primary key, or its `by()` column. */
type ReferencedType<Columns, ColumnName extends keyof Columns> =
  ReferenceFlagsOf<ReadColumn<Columns, ColumnName>> extends {
    by: infer By extends string;
  }
    ? TableReferenceTarget<Columns, ColumnName>[By &
        keyof TableReferenceTarget<Columns, ColumnName>] extends Column<
        infer Metadata
      >
      ? Metadata["valueType"]
      : unknown
    : PrimaryKeyType<TableReferenceTarget<Columns, ColumnName>>;

// ---------------------------------------------------------------------------
// Write values
// ---------------------------------------------------------------------------

/**
 * Writes accept safe integers wherever a column stores bigint, plain arrays
 * for vectors and strings for decimals. A tsvector has no JavaScript value to
 * write, so it takes the SQL expression that builds it wherever it is
 * written: in a nested insert and a typed input as in a flat insert.
 */
export type WriteValue<Value> = [NonNullable<Value>] extends [never]
  ? Value
  : NonNullable<Value> extends Vector
    ? Value | readonly number[]
    : IsDecimalText<NonNullable<Value>> extends true
      ? // Decimal columns read exact text and accept any string on write.
        Value | string
      : NonNullable<Value> extends readonly (infer Element)[]
        ? IsDecimalText<Element> extends true
          ? // Elements are never null: the array codec refuses one.
            Value | readonly string[]
          :
              | Value
              | (NonNullable<Value> extends readonly bigint[]
                  ? (bigint | number)[]
                  : never)
        : NonNullable<Value> extends TsVector
          ? Value | SelectedColumn<Value>
          : Value | (bigint extends NonNullable<Value> ? number : never);
/**
 * What an object literal has without naming it: `constructor`, `toString` and
 * the other members of Object.prototype. TypeScript compares such an inherited
 * member with an optional key of the same name, so a column, relation or JSON
 * key called `constructor` would make every object that leaves it out a type
 * error. A key that may be left out therefore admits the inherited member
 * beside its own values; for every other name this is `never`.
 */
export type Inherited<Name> = Name extends keyof Object ? Object[Name] : never;
/**
 * Whether a key of a write input may be left out. An empty object inherits
 * `constructor` and the like, so `{} extends …` would compare the inherited
 * member for those names; there the key's own `undefined` tells instead.
 */
export type Omissible<
  Shape,
  Name extends keyof Shape,
> = Name extends keyof Object
  ? undefined extends Shape[Name]
    ? true
    : false
  : {} extends Pick<Shape, Name>
    ? true
    : false;
export type Writable<Shape> = {
  [PropertyName in keyof Shape]:
    | WriteValue<Shape[PropertyName]>
    // Only where the column may be left out: a required one must be named.
    | (PropertyName extends keyof Object
        ? undefined extends Shape[PropertyName]
          ? Object[PropertyName]
          : never
        : never);
} & {};
/** Optional write fields also accept `undefined`, which means "omitted". */
export type Omittable<Shape> = {
  [PropertyName in keyof Shape]?: Shape[PropertyName] | undefined;
};

// ---------------------------------------------------------------------------
// Row / Insert
// ---------------------------------------------------------------------------

/** The row a read returns; with `Write`, the values a write accepts. */
export type RowOf<Columns, Write extends boolean = false> = Flatten<
  {
    [ColumnName in ScalarColumnNames<Columns>]: Write extends true
      ? TableColumnWriteValue<ReadColumn<Columns, ColumnName>>
      : TableColumnValue<ReadColumn<Columns, ColumnName>>;
  } & {
    [ColumnName in TableReferenceNames<Columns> as `${ColumnName}Id`]: ReferenceFlagsOf<
      ReadColumn<Columns, ColumnName>
    > extends {
      nullable: true;
    }
      ? ReferencedType<Columns, ColumnName> | null
      : ReferencedType<Columns, ColumnName>;
  }
>;

type OptionalNamesOf<Columns> = {
  [ColumnName in keyof Columns & string]: ReadColumn<
    Columns,
    ColumnName
  > extends { kind: "column" }
    ? ColumnMetadataOf<
        ReadColumn<Columns, ColumnName>
      >["hasDefault"] extends true
      ? ColumnName
      : ColumnMetadataOf<
            ReadColumn<Columns, ColumnName>
          >["notNull"] extends false
        ? ColumnName
        : never
    : ReadColumn<Columns, ColumnName> extends Marker
      ? never
      : ReferenceFlagsOf<ReadColumn<Columns, ColumnName>> extends {
            nullable: true;
          }
        ? `${ColumnName}Id`
        : never;
}[keyof Columns & string];

type GeneratedNamesOf<Columns> = {
  [ColumnName in ScalarColumnNames<Columns>]: ColumnMetadataOf<
    ReadColumn<Columns, ColumnName>
  > extends { generated: true } | { computed: true }
    ? ColumnName
    : never;
}[ScalarColumnNames<Columns>];

/** Insert input for a standalone table(): defaults, nullable fields and nullable references are optional. */
export type InsertOf<Columns> = Writable<
  Omit<
    RowOf<Columns, true>,
    OptionalNamesOf<Columns> | GeneratedNamesOf<Columns>
  > &
    Omittable<
      Pick<
        RowOf<Columns, true>,
        Exclude<OptionalNamesOf<Columns>, GeneratedNamesOf<Columns>> &
          keyof RowOf<Columns, true>
      >
    > & { [ColumnName in GeneratedNamesOf<Columns>]?: undefined }
>;

/**
 * The row type of a schema table (`Infer<typeof db.users>`) or a standalone table (`Infer<typeof users>`).
 *
 * @example
 * import type { Infer } from "symmetria";
 * type User = Infer<typeof db.users>; // { id: number; email: string; … }
 */
export type Infer<Source> = Source extends { readonly $row: infer Row }
  ? Row
  : Source extends Table<infer Columns>
    ? RowOf<Columns>
    : never;

/**
 * The insert input of a schema table or a standalone table.
 *
 * @example
 * import type { InferInsert } from "symmetria";
 * const input: InferInsert<typeof db.users> = { email: "ada@x.io", name: "Ada" };
 */
export type InferInsert<Source> = Source extends {
  readonly $insert: infer Input;
}
  ? Input
  : Source extends Table<infer Columns>
    ? InsertOf<Columns>
    : never;

/**
 * The `update()` / `doUpdate()` input: every insert field optional, SQL expressions and `defaultValue` allowed.
 *
 * @example
 * import type { InferUpdate } from "symmetria";
 * const patch: InferUpdate<typeof db.posts> = { title: "Hi", state: "published" };
 */
export type InferUpdate<Source> =
  InferInsert<Source> extends infer Input extends Record<string, unknown>
    ? UpdateValues<Input>
    : never;

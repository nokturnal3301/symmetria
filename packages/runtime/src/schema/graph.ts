import type {
  ColumnInputType,
  ColumnMetadata as ColumnTypeMetadata,
  Column,
} from "./column";
import {
  TABLE,
  type TABLE_JUNCTION,
  type ColumnInput,
  type ReferenceFlags,
  type Table,
  type PrimaryKeyNames,
  type TABLE_RELATIONS,
  type TABLE_SEARCH,
  type ConditionRelation,
  type ReferenceBuilder,
  type SelfReference,
  type JunctionColumns,
} from "./table";
import type { ManyThrough, Marker, Slot } from "./slots";
import type { Inherited, Omittable, Writable } from "./infer";
import type { LinkOptions, LinkMetadata, Link } from "./links";
import type { IsUnion } from "../query/expressions/column-types";

export type { IsUnion };

export type TableReferences<
  TableNames extends string,
  Values extends Record<TableNames, unknown>,
  Shapes extends Record<TableNames, unknown> = Record<TableNames, unknown>,
> = {
  readonly [TableName in TableNames]: Link<
    TableName,
    false,
    false,
    undefined,
    Values[TableName],
    Shapes[TableName]
  >;
};
export type KeyInference<Value> =
  | {
      readonly id?: Column<{
        valueType: Value;
        notNull: boolean;
        hasDefault: boolean;
      }>;
      readonly [name: string]: unknown;
    }
  | {
      readonly [TABLE]: {
        readonly keyValue?: Value;
        readonly columns: Record<string, unknown>;
      };
    };
export type TableDefinition = Record<
  string,
  Column<ColumnTypeMetadata> | LinkMetadata
>;
export type SchemaDefinitions = Record<string, TableDefinition>;
export type InputDefinitions = Record<
  string,
  Record<string, Exclude<ColumnInput, undefined> | LinkMetadata>
>;
/**
 * The schema names of the tables among `Names` whose columns are `Columns`. A
 * table declared with `table()` has no name of its own, so a reference finds
 * its target by its columns; tables with the same columns all match.
 */
type TablesWithColumns<
  Definition,
  Columns,
  Names extends StringKeys<Definition>,
> = {
  [Name in Names]: [Definition[Name]] extends [Columns]
    ? [Columns] extends [Definition[Name]]
      ? Name
      : never
    : never;
}[Names];
export type MatchingTable<Definition, Columns> = TablesWithColumns<
  Definition,
  Columns,
  StringKeys<Definition>
>;
/**
 * The tables that declare each slot name, as `[slot, table, columns]`, read
 * from the whole schema once.
 */
export type SlotTables<Definition> = {
  [Entry in {
    [Name in keyof Definition & string]: {
      [Key in SlotKeys<Definition[Name]>]: [Key, Name, Definition[Name]];
    }[SlotKeys<Definition[Name]>];
  }[keyof Definition & string] as Entry[0]]: Entry;
};
/** The slot of the target a reference claims: `one(users.posts)` and `link()` carry its name in their flags. */
export type ClaimedSlot<Columns, Flags> = Flags extends
  | { inverse: infer Key extends keyof Columns & string }
  | { through: infer Key extends keyof Columns & string }
  ? Columns[Key] extends Slot
    ? Key
    : never
  : never;
/**
 * The table whose slot a claim names. Only the tables that declare a slot of
 * that name are compared, so a schema of many tables is not compared with
 * itself for every reference. Nothing here asks for `keyof Definition`:
 * TypeScript computes it anew each time, once per table of the schema.
 */
export type SlotTable<Definition, Columns, Key extends string> =
  SlotTables<Definition> extends { [SlotName in Key]: infer Candidate }
    ? Candidate extends [unknown, infer Name, infer Declared]
      ? [Declared] extends [Columns]
        ? [Columns] extends [Declared]
          ? Name
          : never
        : never
      : never
    : never;
/** The table a reference points at: by the slot it claims, otherwise by its columns alone. */
export type ReferencedTable<Definition, Columns, Flags> = [
  ClaimedSlot<Columns, Flags>,
] extends [never]
  ? MatchingTable<Definition, Columns>
  : SlotTable<Definition, Columns, ClaimedSlot<Columns, Flags>>;
/** Condition relations declared with `.relations()`, read from the table's phantom key. */
export type ConditionDeclarations<Columns> = Columns extends {
  readonly [TABLE_RELATIONS]: infer Declarations;
}
  ? Declarations
  : {};
/** A condition target is a schema name (keyed link) or a column record matched to its table. */
export type ConditionTargetName<Definition, Target> = Target extends string
  ? Target
  : MatchingTable<Definition, Target>;
export type NormalizedConditions<Definition, Columns> = Columns extends {
  readonly [TABLE_RELATIONS]: infer Declarations;
}
  ? {
      readonly [TABLE_RELATIONS]: {
        [Name in keyof Declarations]: Declarations[Name] extends ConditionRelation<
          infer Target,
          infer Many,
          infer Inverse
        >
          ? ConditionRelation<
              ConditionTargetName<Definition, Target>,
              Many,
              Inverse
            >
          : never;
      };
    }
  : {};
/** The slots a table body declares. */
export type SlotKeys<Columns> = {
  [Key in keyof Columns & string]: Columns[Key] extends Slot ? Key : never;
}[keyof Columns & string];
/**
 * The slots each table has claimed by a reference or a many-to-many
 * declaration of any table, by table name. Read from the whole schema once: a
 * scan per self-reference would grow with the square of the schema.
 */
export type ClaimedSlots<Definition> = {
  [ClaimEntry in {
    [Name in keyof Definition]: {
      [Key in keyof Definition[Name]]: Definition[Name][Key] extends ReferenceBuilder<
        infer Target,
        infer Flags
      >
        ? [ClaimedSlot<Target, Flags>] extends [never]
          ? never
          : [
              SlotTable<Definition, Target, ClaimedSlot<Target, Flags>>,
              ClaimedSlot<Target, Flags>,
            ]
        : Definition[Name][Key] extends ManyThrough<
              infer Target,
              infer SlotKey,
              unknown
            >
          ? [SlotTable<Definition, Target, SlotKey>, SlotKey]
          : never;
    }[keyof Definition[Name]];
  }[keyof Definition] as ClaimEntry[0] & string]: ClaimEntry[1];
};
/**
 * `maybe(self.children)`: the property name cannot be read from `self`, so the
 * claim takes the table's one slot that nothing else claims.
 */
export type SelfSlotFlags<
  Definition,
  Name extends keyof Definition,
  Flags,
> = Flags extends { selfSlot: true }
  ? Exclude<
      SlotKeys<Definition[Name]>,
      Name extends keyof ClaimedSlots<Definition>
        ? ClaimedSlots<Definition>[Name]
        : never
    > extends infer Key extends string
    ? [Key] extends [never]
      ? Flags
      : IsUnion<Key> extends true
        ? Flags
        : Flags & { inverse: Key } & (Definition[Name][Key &
              keyof Definition[Name]] extends Slot<"one">
              ? { unique: true }
              : {})
    : Flags
  : Flags;
/** `tags: many(tags.posts)` declarations: the junction tables schema() adds. */
export type ThroughEntries<Definition> = {
  [Name in keyof Definition & string]: {
    [Key in keyof Definition[Name] &
      string]: Definition[Name][Key] extends ManyThrough<
      infer Target,
      infer SlotKey,
      infer Extra
    >
      ? {
          source: Name;
          key: Key;
          target: SlotTable<Definition, Target, SlotKey>;
          slot: SlotKey;
          extra: Extra;
        }
      : never;
  }[keyof Definition[Name] & string];
}[keyof Definition & string];
/**
 * The junction of `posts.tags: many(tags.posts)` is `postsTags`: a reference
 * to each table, keyed by the name the other side knows its rows by.
 *
 * It takes the schema, not its many-to-many declarations: TypeScript walks a
 * type's arguments each time the type is carried into another one, and the
 * declarations of a large schema are a long union to walk.
 */
export type AutoJunctions<Definition> = {
  [Entry in ThroughEntries<Definition> as `${Entry["source"]}${Capitalize<Entry["key"]>}`]: JunctionColumns<
    {
      [Key in Entry["slot"]]: LinkMetadata<
        Entry["source"],
        { through: Entry["key"] }
      >;
    } & {
      [Key in Entry["key"]]: LinkMetadata<
        Entry["target"],
        { through: Entry["slot"] }
      >;
    } & Entry["extra"]
  >;
};
export type NormalizeDefinitions<Definition extends InputDefinitions> =
  Definition extends SchemaDefinitions
    ? Definition
    : NormalizedTables<Definition> &
        ([ThroughEntries<Definition>] extends [never]
          ? unknown
          : AutoJunctions<Definition>);
/**
 * The keys of a table body that become columns: every key but the slots and
 * the many-to-many declarations. A union computed once per table: a key
 * filter in the mapped type itself (`as`) runs again for every `keyof`.
 */
type BodyColumnKeys<Columns> = {
  [Key in keyof Columns & string]: Columns[Key] extends Marker ? never : Key;
}[keyof Columns & string];
export type NormalizedTables<Definition extends InputDefinitions> = {
  [Name in keyof Definition]: {
    [ColumnName in BodyColumnKeys<
      Definition[Name]
    >]: Definition[Name][ColumnName] extends Column | LinkMetadata
      ? Definition[Name][ColumnName]
      : Definition[Name][ColumnName] extends SelfReference<infer Flags>
        ? LinkMetadata<Name & string, SelfSlotFlags<Definition, Name, Flags>>
        : Definition[Name][ColumnName] extends ReferenceBuilder<
              infer TargetColumns,
              infer Flags
            >
          ? LinkMetadata<
              ReferencedTable<Definition, TargetColumns, Flags>,
              Flags
            >
          : Definition[Name][ColumnName] extends
                | Table<infer TargetColumns>
                | (() => Table<infer TargetColumns>)
            ? LinkMetadata<MatchingTable<Definition, TargetColumns>, {}>
            : never;
  } & Pick<
    Definition[Name],
    Exclude<Extract<keyof Definition[Name], symbol>, typeof TABLE_RELATIONS>
  > &
    NormalizedConditions<Definition, Definition[Name]>;
};
export type StringKeys<Value> = keyof Value & string;
export type Simplify<Value> = {
  [PropertyName in keyof Value]: Value[PropertyName];
} & {};
export type ReferenceColumnNames<Columns> = {
  [ColumnName in StringKeys<Columns>]: Columns[ColumnName] extends LinkMetadata
    ? ColumnName
    : never;
}[StringKeys<Columns>];
export type ReferenceTarget<Reference> =
  Reference extends LinkMetadata<infer TableName, LinkOptions>
    ? TableName
    : never;
export type ReferenceOptions<Reference> =
  Reference extends LinkMetadata<string, infer Options> ? Options : {};
/** The metadata of a column declaration. */
export type MetadataOf<Definition> =
  Definition extends Column<infer Metadata> ? Metadata : never;
// A conditional (not a plain union alias) so editors print the resolved value
// type, such as `"cart" | "paid"`, instead of `ColumnValue<Column<…>>`.
export type ColumnValue<Definition> =
  Definition extends Column<infer Metadata>
    ? Metadata["notNull"] extends false
      ? Metadata["valueType"] | null
      : Metadata["valueType"]
    : never;
/** What a write accepts: a jsonb(schema)'s input type, otherwise the read type. */
export type ColumnWriteValue<Definition> =
  Definition extends Column<infer Metadata>
    ? Metadata["notNull"] extends false
      ? ColumnInputType<Metadata> | null
      : ColumnInputType<Metadata>
    : never;
export type PrimaryKeyValue<
  Definition extends SchemaDefinitions,
  TableName extends StringKeys<Definition>,
> = MetadataOf<
  Definition[TableName][PrimaryKeyNames<Definition[TableName]>[number] &
    keyof Definition[TableName]]
>["valueType"];

/** The value a reference column stores: the target's primary key or its `by()` column. */
export type ReferencedValue<Definition extends SchemaDefinitions, Reference> =
  ReferenceOptions<Reference> extends { by: infer By extends string }
    ? MetadataOf<
        Definition[ReferenceTarget<Reference> & StringKeys<Definition>][By &
          keyof Definition[ReferenceTarget<Reference> & StringKeys<Definition>]]
      >["valueType"]
    : PrimaryKeyValue<
        Definition,
        ReferenceTarget<Reference> & StringKeys<Definition>
      >;
/** The `by()` column of a reference, or undefined when it targets the primary key. */
export type ReferenceBy<Reference> =
  ReferenceOptions<Reference> extends { by: infer By extends string }
    ? By
    : undefined;
/** For an M:N relation, the `by()` column of the junction's reference to the target. */
export type ThroughBy<
  Definition extends SchemaDefinitions,
  Origin,
> = Origin extends `through:${infer Junction}.${infer ColumnName}`
  ? ReferenceBy<
      Definition[Junction & StringKeys<Definition>][Exclude<
        ReferenceColumnNames<Definition[Junction & StringKeys<Definition>]>,
        ColumnName
      > &
        keyof Definition[Junction & StringKeys<Definition>]]
    >
  : undefined;

/**
 * The row a read returns; with `Write`, the values a write accepts (a
 * jsonb(schema)'s input). Declared as TableRow and exported as Row: `Row` is
 * a type parameter in many modules, and the bundled declarations rename a
 * type that shares its name with one, by adding a number to it; that name
 * is what errors and hovers would then print.
 */
export type TableRow<
  Definition extends SchemaDefinitions,
  TableName extends StringKeys<Definition>,
  Write extends boolean = false,
> = Simplify<
  {
    [ColumnName in Exclude<
      StringKeys<Definition[TableName]>,
      ReferenceColumnNames<Definition[TableName]>
    >]: Write extends true
      ? ColumnWriteValue<Definition[TableName][ColumnName]>
      : ColumnValue<Definition[TableName][ColumnName]>;
  } & {
    [ColumnName in ReferenceColumnNames<
      Definition[TableName]
    > as `${ColumnName}Id`]:
      | ReferencedValue<Definition, Definition[TableName][ColumnName]>
      | (ReferenceOptions<Definition[TableName][ColumnName]> extends {
          nullable: true;
        }
          ? null
          : never);
  }
>;

export type { TableRow as Row };

export type OptionalColumnNames<Columns> = {
  [ColumnName in StringKeys<Columns>]: Columns[ColumnName] extends LinkMetadata
    ? ReferenceOptions<Columns[ColumnName]> extends { nullable: true }
      ? `${ColumnName}Id`
      : never
    : MetadataOf<Columns[ColumnName]>["hasDefault"] extends true
      ? ColumnName
      : MetadataOf<Columns[ColumnName]>["notNull"] extends false
        ? ColumnName
        : never;
}[StringKeys<Columns>];

export type GeneratedColumns<Columns> = {
  [ColumnName in StringKeys<Columns>]: Columns[ColumnName] extends Column<
    infer Metadata
  >
    ? Metadata extends { generated: true } | { computed: true }
      ? ColumnName
      : never
    : never;
}[StringKeys<Columns>];
/** Writes accept safe integers wherever a column stores bigint, including bigint arrays. */
export type Insert<
  Definition extends SchemaDefinitions,
  TableName extends StringKeys<Definition>,
> = Writable<
  Omit<
    TableRow<Definition, TableName, true>,
    | OptionalColumnNames<Definition[TableName]>
    | GeneratedColumns<Definition[TableName]>
  > &
    Omittable<
      Pick<
        TableRow<Definition, TableName, true>,
        Exclude<
          OptionalColumnNames<Definition[TableName]>,
          GeneratedColumns<Definition[TableName]>
        > &
          keyof TableRow<Definition, TableName, true>
      >
    > & { [ColumnName in GeneratedColumns<Definition[TableName]>]?: undefined }
> &
  SearchEmbeddings<Definition[TableName]>;

/** The embedding of each search that matches meaning; computed by its model unless given. */
type SearchEmbeddings<Columns> = Columns extends {
  readonly [TABLE_SEARCH]: infer Searches;
}
  ? {
      [Name in keyof Searches as Searches[Name] extends {
        readonly meaning: true;
      }
        ? Name
        : never]?: readonly number[] | null | undefined | Inherited<Name>;
    }
  : {};

/**
 * References schema() cannot resolve, as `[why, "<table>.<column>"]`. `missing`:
 * no table of the schema has the columns the reference points at. `ambiguous`:
 * several tables have those columns and nothing tells them apart. A claim of a
 * slot (`one(statuses.tasks)`) is never ambiguous: each of those tables
 * declares the slot and gets one of the claims.
 */
export type DirectReferenceErrors<Definition extends InputDefinitions> = {
  [Name in keyof Definition & string]: {
    [ColumnName in keyof Definition[Name] &
      string]: Definition[Name][ColumnName] extends
      | Column
      | LinkMetadata
      | SelfReference<ReferenceFlags>
      | Slot
      ? never
      : Definition[Name][ColumnName] extends ManyThrough<
            infer Target,
            infer SlotKey,
            unknown
          >
        ? [SlotTable<Definition, Target, SlotKey>] extends [never]
          ? ["missing", `${Name}.${ColumnName}`]
          : never
        : NormalizedTables<Definition>[Name][ColumnName &
              keyof NormalizedTables<Definition>[Name]] extends LinkMetadata<
              infer Target
            >
          ? [Target] extends [never]
            ? ["missing", `${Name}.${ColumnName}`]
            : IsUnion<Target> extends true
              ? Definition[Name][ColumnName] extends ReferenceBuilder<
                  infer TargetColumns,
                  infer Flags
                >
                ? [ClaimedSlot<TargetColumns, Flags>] extends [never]
                  ? ["ambiguous", `${Name}.${ColumnName}`]
                  : never
                : ["ambiguous", `${Name}.${ColumnName}`]
              : never
          : never;
  }[keyof Definition[Name] & string];
}[keyof Definition & string];
/** The names of the errors of one kind. */
type ErrorNames<Errors, Kind extends string> = Errors extends [Kind, infer Name]
  ? Name
  : never;
/**
 * One required property per mistake: its name is the sentence TypeScript
 * prints. The template spells the names out, where the bare union would
 * print as the type that computed it.
 */
type ErrorProperty<Message extends string, Names> = [Names] extends [never]
  ? unknown
  : { readonly [Sentence in Message]: `${Names & string}` };
export type ValidateDirectReferences<Definition extends InputDefinitions> =
  Definition extends SchemaDefinitions
    ? unknown
    : DirectReferenceErrors<Definition> extends infer Errors
      ? [Errors] extends [never]
        ? unknown
        : ErrorProperty<
            "A reference points at a table that is not in this schema; pass that table to schema() as well",
            ErrorNames<Errors, "missing">
          > &
            ErrorProperty<
              "Ambiguous table reference: several tables have the same columns; claim a slot with one(<table>.<slot>), use a keyed callback or branded primary keys",
              ErrorNames<Errors, "ambiguous">
            >
      : never;
/** Only junction() declarations expose M:N through relations. */
export type IsJunctionTable<Columns> = Columns extends {
  readonly [TABLE_JUNCTION]: true;
}
  ? true
  : false;

export type RelationDefinition<Name, Target, Many, Nullable, Origin> = {
  name: Name;
  target: Target;
  many: Many;
  nullable: Nullable;
  origin: Origin;
};

export type ForwardRelations<
  Definition extends SchemaDefinitions,
  TableName extends StringKeys<Definition>,
> = {
  [ColumnName in ReferenceColumnNames<
    Definition[TableName]
  >]: RelationDefinition<
    ColumnName,
    ReferenceTarget<Definition[TableName][ColumnName]>,
    false,
    ReferenceOptions<Definition[TableName][ColumnName]> extends {
      nullable: true;
    }
      ? true
      : false,
    `forward:${TableName}.${ColumnName}`
  >;
}[ReferenceColumnNames<Definition[TableName]>];

export type ReverseRelationName<Reference, Source, Destination> =
  ReferenceOptions<Reference> extends { inverse: infer Name extends string }
    ? Name
    : Source extends Destination
      ? never
      : Source;

/**
 * A junction of a table with itself (followers / following): both keys point
 * at one table, so their reverse collections would share the junction's name
 * there. It has none; its rows are read through the junction table.
 */
export type IsSelfJunction<Columns> =
  IsJunctionTable<Columns> extends true
    ? IsUnion<
        ReferenceTarget<Columns[ReferenceColumnNames<Columns>]>
      > extends true
      ? false
      : true
    : false;

export type ReverseEdges<
  Definition extends SchemaDefinitions,
  SourceName extends StringKeys<Definition>,
> =
  IsSelfJunction<Definition[SourceName]> extends true
    ? never
    : PlainReverseEdges<Definition, SourceName>;

export type PlainReverseEdges<
  Definition extends SchemaDefinitions,
  SourceName extends StringKeys<Definition>,
> = {
  [ColumnName in ReferenceColumnNames<Definition[SourceName]>]: [
    ReverseRelationName<
      Definition[SourceName][ColumnName],
      SourceName,
      ReferenceTarget<Definition[SourceName][ColumnName]>
    >,
  ] extends [never]
    ? never
    : RelationDefinition<
        ReverseRelationName<
          Definition[SourceName][ColumnName],
          SourceName,
          ReferenceTarget<Definition[SourceName][ColumnName]>
        >,
        SourceName,
        ReferenceOptions<Definition[SourceName][ColumnName]> extends {
          unique: true;
        }
          ? false
          : true,
        ReferenceOptions<Definition[SourceName][ColumnName]> extends {
          unique: true;
        }
          ? true
          : false,
        `reverse:${SourceName}.${ColumnName}`
      > & { owner: ReferenceTarget<Definition[SourceName][ColumnName]> };
}[ReferenceColumnNames<Definition[SourceName]>];

export type JunctionEdges<
  Definition extends SchemaDefinitions,
  JunctionName extends StringKeys<Definition>,
> =
  IsJunctionTable<Definition[JunctionName]> extends true
    ? {
        [ColumnName in ReferenceColumnNames<
          Definition[JunctionName]
        >]: RelationDefinition<
          // Named by the declaration (`tags: many(tags.posts)`), else after the other table.
          ReferenceOptions<Definition[JunctionName][ColumnName]> extends {
            through: infer Through extends string;
          }
            ? Through
            : ReferenceTarget<
                Definition[JunctionName][Exclude<
                  ReferenceColumnNames<Definition[JunctionName]>,
                  ColumnName
                >]
              >,
          ReferenceTarget<
            Definition[JunctionName][Exclude<
              ReferenceColumnNames<Definition[JunctionName]>,
              ColumnName
            >]
          >,
          true,
          false,
          `through:${JunctionName}.${ColumnName}`
        > & { owner: ReferenceTarget<Definition[JunctionName][ColumnName]> };
      }[ReferenceColumnNames<Definition[JunctionName]>]
    : never;

/** Edges of `.relations()` declarations: the forward side and, with `.inverse()`, a collection on the target. */
export type ConditionEdges<
  Definition extends SchemaDefinitions,
  TableName extends StringKeys<Definition>,
> = {
  [Name in keyof ConditionDeclarations<Definition[TableName]> &
    string]: ConditionDeclarations<
    Definition[TableName]
  >[Name] extends ConditionRelation<infer Target, infer Many, infer Inverse>
    ?
        | (RelationDefinition<
            Name,
            ConditionTargetName<Definition, Target>,
            Many,
            true,
            `condition:${TableName}.${Name}`
          > & { owner: TableName })
        | (Inverse extends string
            ? RelationDefinition<
                Inverse,
                TableName,
                true,
                true,
                `condition-reverse:${TableName}.${Name}`
              > & { owner: ConditionTargetName<Definition, Target> }
            : never)
    : never;
}[keyof ConditionDeclarations<Definition[TableName]> & string];

export type RelationEdges<Definition extends SchemaDefinitions> = {
  [TableName in StringKeys<Definition>]:
    | (ForwardRelations<Definition, TableName> & { owner: TableName })
    | ReverseEdges<Definition, TableName>
    | JunctionEdges<Definition, TableName>
    | ConditionEdges<Definition, TableName>;
}[StringKeys<Definition>];
export type EdgesByOwner<Definition extends SchemaDefinitions> = {
  [Edge in RelationEdges<Definition> as Edge["owner"] & string]: Edge;
};
export type RelationMap = Record<
  string,
  Record<
    string,
    {
      target: string;
      many: boolean;
      nullable: boolean;
    }
  >
>;
export type GraphFromGroups<
  TableNames extends string,
  Groups extends Record<
    string,
    RelationDefinition<string, string, boolean, boolean, string>
  >,
> = {
  [TableName in TableNames]: {
    [Relation in Groups[TableName] as Relation["name"] & string]: Relation &
      RelationDefinition<string, string, boolean, boolean, string>;
  };
};
// Pad absent owners once; a conditional inside each table's mapped type makes
// contextual schema inference re-evaluate the entire graph quadratically.
export type RelationGraph<Definition extends SchemaDefinitions> =
  GraphFromGroups<
    StringKeys<Definition>,
    EdgesByOwner<Definition> & {
      [TableName in Exclude<
        StringKeys<Definition>,
        keyof EdgesByOwner<Definition>
      >]: never;
    }
  >;

type UnionToIntersection<Union> = (
  Union extends unknown
    ? (value: Union) => void
    : never
) extends (value: infer Intersection) => void
  ? Intersection
  : never;
type LastOf<Union> =
  UnionToIntersection<
    Union extends unknown ? () => Union : never
  > extends () => infer Last
    ? Last
    : never;
/** A tuple with one element per member of a union: its length counts them. */
type Counted<Union, Count extends readonly unknown[] = []> = [Union] extends [
  never,
]
  ? Count
  : Counted<Exclude<Union, LastOf<Union>>, [...Count, unknown]>;
/**
 * Whether a relation name stands for one relation. A name is declared once per
 * table that carries it; tables with the same columns carry it together (a
 * reference cannot say which of them it means), so the declarations are
 * counted against those tables. `twice`: more declarations than tables.
 * `missing`: fewer, so one of the tables has a slot nothing claims.
 */
type RelationNameState<Edge> = [Edge] extends [{ owner: infer Owner }]
  ? IsUnion<Edge> extends true
    ? [Counted<Edge>, Counted<Owner>] extends [
        infer Edges extends readonly unknown[],
        infer Owners extends readonly unknown[],
      ]
      ? Edges["length"] extends Owners["length"]
        ? never
        : Edges extends [...Owners, ...unknown[]]
          ? "twice"
          : "missing"
      : never
    : IsUnion<Owner> extends true
      ? "missing"
      : never
  : never;
/** Relation names that do not stand for one relation, as `[why, table, name]`. */
export type RelationNameErrors<Relations extends RelationMap> = {
  [TableName in StringKeys<Relations>]: {
    [RelationName in StringKeys<Relations[TableName]>]: [
      RelationNameState<Relations[TableName][RelationName]>,
    ] extends [never]
      ? never
      : [
          RelationNameState<Relations[TableName][RelationName]>,
          TableName,
          RelationName,
        ];
  }[StringKeys<Relations[TableName]>];
}[StringKeys<Relations>];
/** `<table>.<name>` of the relation names used twice: `Slots` picks the declared slots among them or leaves them out. */
type NamesUsedTwice<Errors, Declared, Slots extends boolean> = Errors extends [
  "twice",
  infer TableName extends string,
  infer Name extends string,
]
  ? (
      TableName extends keyof Declared
        ? Name extends SlotKeys<Declared[TableName]>
          ? true
          : false
        : false
    ) extends Slots
    ? `${TableName}.${Name}`
    : never
  : never;

/**
 * `Declared` is the schema as written, before its slots are lowered to
 * relations: with it a name used twice is reported as the slot it is.
 */
export type ValidateSchema<
  Definition extends SchemaDefinitions,
  Declared = {},
> =
  RelationNameErrors<RelationGraph<Definition>> extends infer Errors
    ? [Errors] extends [never]
      ? unknown
      : ErrorProperty<
          "A slot is claimed twice; each reference needs a slot of its own, such as edited: many for maybe(<table>.edited)",
          NamesUsedTwice<Errors, Declared, true>
        > &
          ErrorProperty<
            "Name ambiguous inverse relations with .inverse()",
            NamesUsedTwice<Errors, Declared, false>
          >
    : never;

/**
 * Slots no table claims, as `<table>.<slot>`. Tables with the same columns
 * share the claims of a slot: when there are fewer claims than tables, every
 * one of them is listed, since the types cannot tell which was left out.
 */
export type UnclaimedSlots<
  Definition extends InputDefinitions,
  Relations extends RelationMap = RelationGraph<
    NormalizeDefinitions<Definition>
  >,
> =
  | {
      [Name in keyof Definition & string]: Relations extends {
        [TableName in Name]: infer Declared;
      }
        ? Exclude<
            SlotKeys<Definition[Name]>,
            keyof Declared
          > extends infer Key extends string
          ? Key extends unknown
            ? `${Name}.${Key}`
            : never
          : never
        : never;
    }[keyof Definition & string]
  | (RelationNameErrors<Relations> extends infer Errors
      ? Errors extends [
          "missing",
          infer TableName extends string,
          infer Name extends string,
        ]
        ? // Not a slot: the reference is reported as ambiguous instead.
          TableName extends keyof Definition
          ? Name extends SlotKeys<Definition[TableName]>
            ? `${TableName}.${Name}`
            : never
          : never
        : never
      : never);
export type ValidateSlots<Definition extends InputDefinitions> =
  Definition extends SchemaDefinitions
    ? unknown
    : ErrorProperty<
        "A slot is never claimed; on the other table write one(<table>.<slot>), maybe(...) or many(...)",
        UnclaimedSlots<Definition>
      >;

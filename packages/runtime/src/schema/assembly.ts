/**
 * Snapshot assembler. The public schema() in model.ts lowers reusable declarations
 * into fresh table handles before calling this.
 * Tables get their names from the object keys,
 * relations are derived from FK shape:
 *   - `author: users`      → posts.author + reverse users.posts
 *   - `user: users.unique` → 1:1, reverse is a single object
 *   - `junction({ post, tag })` → composite PK over both FKs and M:N through relations
 *
 * Colliding reverse names require overrides; self-reference reverses are created
 * only when explicitly named. Public schema() translates .inverse() modifiers
 * into overrides before assembly.
 */

import {
  COLUMN_CODEC,
  isColumn,
  type ColumnDefinition,
  type ColumnDefault,
} from "./column";
import {
  TABLE,
  isColumnReference,
  isReferenceInput,
  isTable,
  tableState,
  type ColumnReference,
  type OnDeleteAction,
  type OnUpdateAction,
  type ReferenceFlags,
  type ReferenceInput,
  type TableState,
  type Table,
} from "./table";
import {
  applyIndexes,
  index,
  lookupIndexed,
  type IndexSnapshot,
} from "./indexes";
import { quoteIdentifier } from "../query/compile";
import { applyChecks, type CheckSnapshot } from "./checks";

export type ColumnSnapshot = {
  name: string;
  sqlName: string;
  sqlType: string;
  notNull: boolean;
  unique: boolean;
  primaryKey: boolean;
  default?: ColumnDefault;
  enumerationValues?: readonly string[];
  /** The enum's PostgreSQL type name when declared with `typeName()`. */
  enumerationName?: string;
  /** Non-default collation declared with `.collate()`. */
  collation?: string;
  references?: {
    table: string;
    column: string;
    onDelete: OnDeleteAction;
    /** Present only when it differs from PostgreSQL's default `no action`. */
    onUpdate?: Exclude<OnUpdateAction, "no action">;
  };
  /** Not part of the row: read and written only when named (a search's embedding). */
  hidden?: true;
  /**
   * The expression PostgreSQL computes and stores the column from
   * (`GENERATED ALWAYS AS (…) STORED`); such a column is never written.
   */
  generated?: string;
  /**
   * What a search's embedding is made of: the model's name and the SQL names
   * of the columns whose text it embeds. Stored embeddings describe that text
   * as that model reads it, so migrations clear them when either changes.
   */
  embedding?: { model: string; sources: readonly string[] };
};

export type RelationSnapshot =
  | {
      name: string;
      kind: "one";
      target: string;
      foreignKey: string;
      nullable: boolean;
      reverse?: false;
    }
  | {
      name: string;
      kind: "one" | "many";
      target: string;
      foreignKey: string;
      reverse: true;
    }
  | {
      name: string;
      kind: "through";
      target: string;
      junction: string;
      sourceForeignKey: string;
      targetForeignKey: string;
    }
  /** Declared with `.relations()`: joined by a predicate, no foreign key, never part of DDL. */
  | {
      name: string;
      kind: "condition";
      target: string;
      many: boolean;
      nullable: true;
      reverse?: false;
    }
  | {
      name: string;
      kind: "condition";
      target: string;
      many: true;
      nullable: true;
      reverse: true;
      /** The forward condition relation on `target` whose predicate this side reuses. */
      inverseOf: string;
    };

export type TableSnapshot = {
  name: string;
  sqlName: string;
  junction: boolean;
  columns: ColumnSnapshot[];
  relations: RelationSnapshot[];
  indexes?: readonly IndexSnapshot[];
  checks?: readonly CheckSnapshot[];
  primaryKey?: readonly string[];
};

/**
 * A table's primary-key columns in declared key order: the order given to
 * `.primaryKey()` when there is one (the snapshot keeps it as SQL names),
 * otherwise the order of the columns.
 */
export const primaryKeyColumns = (
  table: TableSnapshot,
): readonly ColumnSnapshot[] =>
  table.primaryKey
    ? table.primaryKey.map(
        (name) => table.columns.find((column) => column.sqlName === name)!,
      )
    : table.columns.filter((column) => column.primaryKey);

/**
 * The unique indexes that identify a row by column values, each with its
 * columns in key order: a partial index covers only some rows, and an
 * expression key has no column to compare a value with.
 */
export const uniqueColumnIndexes = (
  table: TableSnapshot,
): readonly {
  readonly name: string;
  readonly columns: readonly ColumnSnapshot[];
}[] =>
  (table.indexes ?? []).flatMap((definition) => {
    if (!definition.unique || definition.where) {
      return [];
    }

    // The direction of a key orders the index; it is as unique either way.
    const columns = definition.keys.map((key) => {
      const name = key.replace(
        /\s+(?:ASC|DESC)(?:\s+NULLS\s+(?:FIRST|LAST))?$|\s+NULLS\s+(?:FIRST|LAST)$/i,
        "",
      );

      return table.columns.find(
        (column) => quoteIdentifier(column.sqlName) === name,
      );
    });

    return columns.every((column) => column !== undefined)
      ? [{ name: definition.name, columns }]
      : [];
  });

export type SchemaSnapshot = {
  tables: TableSnapshot[];
  /** Extensions the schema relies on, sorted; absent when none are declared. */
  extensions?: readonly string[];
  /** `"preserve"` when keys are SQL names as written; absent for snake_case. */
  casing?: "preserve";
};

/**
 * How schema keys become SQL names: `"snake_case"` (default) turns `createdAt`
 * into `created_at` and `author` into `author_id`; `"preserve"` keeps keys as
 * written (`createdAt`, `authorId`), the convention of Prisma-created databases.
 */
export type Casing = "snake_case" | "preserve";

/** The SQL name a key produces under a casing. */
export const sqlKey = (key: string, casing?: Casing | "preserve"): string =>
  casing === "preserve" ? key : snakeCase(key);

export type SchemaOverrides<SchemaDefinition> = Partial<
  Record<keyof SchemaDefinition & string, Record<string, ColumnReference>>
>;

/** A condition relation with its target already resolved to a table key (see conditions.ts). */
export type ConditionRelationInput = {
  readonly name: string;
  readonly target: string;
  readonly many: boolean;
  readonly inverse?: string;
};
export type SchemaConditions<SchemaDefinition> = Partial<
  Record<keyof SchemaDefinition & string, readonly ConditionRelationInput[]>
>;

export const snakeCase = (name: string): string => {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
};

/**
 * The key of a table that declares none with `.primaryKey()`: the foreign keys
 * of a junction, else the columns marked as primary key, else a column named
 * `id`. Reference keys are the declared ones (`author`, not `authorId`).
 */
export const inferredPrimaryKey = (
  junction: boolean,
  scalars: readonly {
    readonly key: string;
    readonly definition: ColumnDefinition;
  }[],
  references: readonly string[],
): readonly string[] => {
  if (junction) {
    return references.map((key) => `${key}Id`);
  }

  const marked = scalars
    .filter((column) => column.definition.primaryKey)
    .map((column) => column.key);

  return marked.length
    ? marked
    : scalars.some((column) => column.key === "id")
      ? ["id"]
      : [];
};

type ResolvedReference = {
  key: string;
  target: AnalyzedTable;
  flags: ReferenceFlags;
  self: boolean;
  /** The target column the foreign key points at (primary key or `by()` column); set in pass 4. */
  targetColumn?: { key: string; sqlName: string; definition: ColumnDefinition };
};

type AnalyzedTable = {
  key: string;
  state: TableState;
  scalars: Array<{ key: string; definition: ColumnDefinition }>;
  references: ResolvedReference[];
  isJunction: boolean;
  keys: readonly string[];
  primaryKey?: { key: string; sqlName: string; definition: ColumnDefinition };
};

/** The column a reference points at: its `by()` column (unique or the key) or the target's primary key. */
const referencedColumn = (
  table: AnalyzedTable,
  reference: ResolvedReference,
  casing: Casing,
): NonNullable<ResolvedReference["targetColumn"]> => {
  const { by } = reference.flags;

  if (by === undefined) {
    if (!reference.target.primaryKey) {
      throw new Error(
        `symmetria: "${table.key}.${reference.key}" references "${reference.target.key}", which has no primary key`,
      );
    }

    return reference.target.primaryKey;
  }

  const scalar = reference.target.scalars.find((column) => column.key === by);

  if (!scalar) {
    throw new Error(
      `symmetria: "${table.key}.${reference.key}" references unknown column "${reference.target.key}.${by}"`,
    );
  }

  if (
    !scalar.definition.unique &&
    !(reference.target.keys.length === 1 && reference.target.keys[0] === by)
  ) {
    throw new Error(
      `symmetria: "${table.key}.${reference.key}" references "${reference.target.key}.${by}", which must be a unique column or the primary key`,
    );
  }

  return {
    key: scalar.key,
    sqlName: scalar.definition.sqlName ?? sqlKey(scalar.key, casing),
    definition: scalar.definition,
  };
};

export const assembleSchema = <
  const SchemaDefinition extends Record<string, Table<Record<string, unknown>>>,
>(
  tables: SchemaDefinition,
  overrides: SchemaOverrides<SchemaDefinition> = {},
  conditions: SchemaConditions<SchemaDefinition> = {},
  casing: Casing = "snake_case",
): SchemaSnapshot => {
  const nameOf = (key: string, named?: string): string => {
    const sqlName = named ?? sqlKey(key, casing);
    quoteIdentifier(sqlName);

    return sqlName;
  };

  // -- pass 1: claim names, index states ------------------------------------
  const analyzedTables: AnalyzedTable[] = [];
  const tablesByState = new Map<TableState, AnalyzedTable>();

  for (const [key, handle] of Object.entries(tables)) {
    const state = tableState(handle);

    if (state.key !== undefined) {
      throw new Error(
        `symmetria: table "${state.key}" is already part of a schema (passed as "${key}")`,
      );
    }

    state.key = key;
    state.sqlName = nameOf(key, state.named);
    const analyzedTable: AnalyzedTable = {
      key,
      state,
      scalars: [],
      references: [],
      isJunction: state.junction,
      keys: [],
    };
    analyzedTables.push(analyzedTable);
    tablesByState.set(state, analyzedTable);
  }

  const tableSqlNames = new Map<string, string>();

  for (const analyzedTable of analyzedTables) {
    const sqlName = analyzedTable.state.sqlName!;
    const previous = tableSqlNames.get(sqlName);

    if (previous !== undefined) {
      throw new Error(
        `symmetria: tables "${previous}" and "${analyzedTable.key}" both map to SQL name "${sqlName}"; rename one or set it with .named()`,
      );
    }

    tableSqlNames.set(sqlName, analyzedTable.key);
  }

  // -- pass 2: classify columns, resolve reference targets ------------------
  for (const analyzedTable of analyzedTables) {
    for (const [key, value] of Object.entries(analyzedTable.state.columns)) {
      if (isColumn(value)) {
        analyzedTable.scalars.push({ key, definition: value.definition });
      } else if (isTable(value)) {
        analyzedTable.references.push({
          key,
          target: resolveTarget(
            tablesByState,
            value[TABLE] as TableState,
            analyzedTable,
          ),
          flags: {},
          self: false,
        });
      } else if (isReferenceInput(value)) {
        const reference = value as ReferenceInput;

        if (reference.target === "self") {
          analyzedTable.references.push({
            key,
            target: analyzedTable,
            flags: reference.flags,
            self: true,
          });
        } else if (typeof reference.target === "function") {
          analyzedTable.references.push({
            key,
            target: resolveTarget(
              tablesByState,
              tableState(reference.target()),
              analyzedTable,
            ),
            flags: reference.flags,
            self: false,
          });
        } else {
          analyzedTable.references.push({
            key,
            target: resolveTarget(
              tablesByState,
              reference.target,
              analyzedTable,
            ),
            flags: reference.flags,
            self: false,
          });
        }
      } else if (typeof value === "function") {
        analyzedTable.references.push({
          key,
          target: resolveTarget(
            tablesByState,
            tableState(value()),
            analyzedTable,
          ),
          flags: {},
          self: false,
        });
      } else {
        throw new Error(
          `symmetria: "${analyzedTable.key}.${key}" is not a column, table reference or thunk (got ${value === null ? "null" : typeof value})`,
        );
      }
    }

    if (analyzedTable.isJunction && analyzedTable.references.length !== 2) {
      throw new Error(
        `symmetria: junction "${analyzedTable.key}" requires exactly two table references`,
      );
    }

    const marked = analyzedTable.scalars
      .filter((column) => column.definition.primaryKey)
      .map((column) => column.key);
    const keys =
      analyzedTable.state.primaryKey ??
      inferredPrimaryKey(
        analyzedTable.isJunction,
        analyzedTable.scalars,
        analyzedTable.references.map((reference) => reference.key),
      );
    analyzedTable.keys = keys;

    if (
      analyzedTable.state.primaryKey &&
      marked.some((name) => !keys.includes(name))
    ) {
      throw new Error("symmetria: conflicting primary-key declarations");
    }

    for (const name of keys) {
      const scalar = analyzedTable.scalars.find(
        (column) => column.key === name,
      );
      const reference = analyzedTable.references.find(
        (column) => `${column.key}Id` === name,
      );

      if (!scalar && !reference) {
        throw new Error(`symmetria: unknown primary-key column "${name}"`);
      }

      if ((scalar && !scalar.definition.notNull) || reference?.flags.nullable) {
        throw new Error("symmetria: primary-key columns cannot be nullable");
      }
    }

    for (const scalar of analyzedTable.scalars) {
      scalar.definition = {
        ...scalar.definition,
        primaryKey: keys.includes(scalar.key),
      };
    }

    const primaryKeyColumn =
      keys.length === 1
        ? analyzedTable.scalars.find((column) => column.key === keys[0])
        : undefined;

    if (primaryKeyColumn) {
      analyzedTable.primaryKey = {
        key: primaryKeyColumn.key,
        sqlName: nameOf(
          primaryKeyColumn.key,
          primaryKeyColumn.definition.sqlName,
        ),
        definition: primaryKeyColumn.definition,
      };
    }
  }

  // -- pass 3: relations ----------------------------------------------------
  type RelationEntry = RelationSnapshot & { origin: string };
  const relations = new Map<string, RelationEntry[]>(
    analyzedTables.map((analyzedTable) => [analyzedTable.key, []]),
  );
  const namedRelations = new Set<string>(); // `${sourceKey}.${foreignKey}` edges already named via overrides

  const columnNames = new Map(
    analyzedTables.map((analyzedTable) => [
      analyzedTable.key,
      new Set([
        ...analyzedTable.scalars.map((column) => column.key),
        ...analyzedTable.references.map((reference) => `${reference.key}Id`),
      ]),
    ]),
  );

  const addRelation = (tableKey: string, relation: RelationEntry) => {
    const list = relations.get(tableKey)!;

    // A column of the same name would shadow the relation in every shape:
    // names the user chose are rejected, automatic reverse and M:N names are
    // left out (they were unreachable anyway) and can be named with .inverse().
    if (columnNames.get(tableKey)?.has(relation.name)) {
      if (
        relation.origin.startsWith("reverse of ") ||
        relation.origin.startsWith("M:N through ")
      ) {
        return;
      }

      throw new Error(
        `symmetria: relation "${tableKey}.${relation.name}" (${relation.origin}) clashes with a column of the same name; rename the column or name the relation with .inverse()`,
      );
    }

    const clash = list.find(
      (existingRelation) => existingRelation.name === relation.name,
    );

    if (clash) {
      // A junction's keys take no .inverse(): its collections are named by
      // the slots that link() or many() join.
      const through = clash.kind === "through" || relation.kind === "through";
      // The two sides of one junction that joins a table with itself: a slot
      // of the table cannot name the other slot of the same table, so only
      // link() joins them.
      const itself = through && clash.origin === relation.origin;
      const advice =
        clash.kind === "condition" || relation.kind === "condition"
          ? "Rename the condition relation in relations()."
          : itself
            ? `Give each side its own name: declare two slots on "${tableKey}" and ` +
              `join them, link(${tableKey}.<slot>, ${tableKey}.<slot>)`
            : through
              ? "Give each collection its own name: declare them as slots of " +
                "their tables and join the slots, link(<table>.<slot>, <table>.<slot>) " +
                "or <slot>: many(<table>.<slot>)"
              : "Give each its own name: declare the relations as slots " +
                `(one(${tableKey}.<name>), many(${tableKey}.<name>)) or name the reverse side ` +
                `on the reference with .inverse("<name>")`;

      throw new Error(
        `symmetria: relation name "${relation.name}" on "${tableKey}" is ambiguous ` +
          `(${clash.origin} vs ${relation.origin}). ${advice}`,
      );
    }

    list.push(relation);
  };

  // forward relations + overrides first (explicit names win the namespace)
  for (const analyzedTable of analyzedTables) {
    for (const reference of analyzedTable.references) {
      addRelation(analyzedTable.key, {
        name: reference.key,
        kind: "one",
        target: reference.target.key,
        foreignKey: `${reference.key}Id`,
        nullable: reference.flags.nullable === true,
        origin: `${analyzedTable.key}.${reference.key}`,
      });
    }
  }

  for (const [tableKey, definitions] of Object.entries(overrides) as Array<
    [string, Record<string, ColumnReference>]
  >) {
    if (!relations.has(tableKey)) {
      throw new Error(
        `symmetria: overrides refer to unknown table "${tableKey}"`,
      );
    }

    for (const [relationName, columnReference] of Object.entries(definitions)) {
      if (!isColumnReference(columnReference)) {
        throw new Error(
          `symmetria: override "${tableKey}.${relationName}" must be a column reference`,
        );
      }

      const source = tablesByState.get(columnReference.table);

      if (!source) {
        throw new Error(
          `symmetria: override "${tableKey}.${relationName}" points outside this schema`,
        );
      }

      const reference = source.references.find(
        (candidate) => candidate.key === columnReference.key,
      );

      if (!reference) {
        throw new Error(
          `symmetria: override "${tableKey}.${relationName}": "${source.key}.${columnReference.key}" is not a reference column`,
        );
      }

      if (source.isJunction) {
        const other = source.references.find(
          (candidate) => candidate !== reference,
        );

        if (!other) {
          throw new Error(
            `symmetria: junction "${source.key}" needs two reference columns`,
          );
        }

        if (
          reference.target.key !== tableKey &&
          other.target.key !== tableKey
        ) {
          throw new Error(
            `symmetria: override "${tableKey}.${relationName}": junction "${source.key}" does not touch "${tableKey}"`,
          );
        }

        const [sourceReference, targetReference] =
          reference.target.key === tableKey
            ? [reference, other]
            : [other, reference];

        addRelation(tableKey, {
          name: relationName,
          kind: "through",
          target: targetReference.target.key,
          junction: source.key,
          sourceForeignKey: `${sourceReference.key}Id`,
          targetForeignKey: `${targetReference.key}Id`,
          origin: `override through ${source.key}`,
        });

        namedRelations.add(`${source.key}.${sourceReference.key}:through`);
      } else {
        if (reference.target.key !== tableKey) {
          throw new Error(
            `symmetria: override "${tableKey}.${relationName}": "${source.key}.${columnReference.key}" references "${reference.target.key}", not "${tableKey}"`,
          );
        }

        addRelation(tableKey, {
          name: relationName,
          kind: reference.flags.unique ? "one" : "many",
          target: source.key,
          foreignKey: `${reference.key}Id`,
          reverse: true,
          origin: `override reverse of ${source.key}.${reference.key}`,
        });

        namedRelations.add(`${source.key}.${reference.key}:reverse`);
      }
    }
  }

  // condition relations: explicit names, so they also precede auto-derived reverses
  for (const [tableKey, entries] of Object.entries(conditions) as Array<
    [string, readonly ConditionRelationInput[] | undefined]
  >) {
    if (!relations.has(tableKey)) {
      throw new Error(
        `symmetria: condition relations refer to unknown table "${tableKey}"`,
      );
    }

    for (const entry of entries ?? []) {
      if (!relations.has(entry.target)) {
        throw new Error(
          `symmetria: relation "${tableKey}.${entry.name}" points to unknown table "${entry.target}"`,
        );
      }

      addRelation(tableKey, {
        name: entry.name,
        kind: "condition",
        target: entry.target,
        many: entry.many,
        nullable: true,
        origin: `condition ${tableKey}.${entry.name}`,
      });

      if (entry.inverse !== undefined) {
        addRelation(entry.target, {
          name: entry.inverse,
          kind: "condition",
          target: tableKey,
          many: true,
          nullable: true,
          reverse: true,
          inverseOf: entry.name,
          origin: `inverse of condition ${tableKey}.${entry.name}`,
        });
      }
    }
  }

  // auto-derived reverse + through relations
  for (const analyzedTable of analyzedTables) {
    // A junction of a table with itself (followers / following): both keys
    // point at one table, so the two reverse collections would share the
    // junction's name there. The many-to-many relations carry the two
    // directions; the link rows are read through the junction table itself.
    const selfJunction =
      analyzedTable.isJunction &&
      analyzedTable.references.length === 2 &&
      analyzedTable.references[0]!.target.key ===
        analyzedTable.references[1]!.target.key;

    for (const reference of analyzedTable.references) {
      if (reference.self || selfJunction) {
        continue;
      } // self-reference reverses must be named explicitly

      if (namedRelations.has(`${analyzedTable.key}.${reference.key}:reverse`)) {
        continue;
      }

      addRelation(reference.target.key, {
        name: analyzedTable.key,
        kind: reference.flags.unique ? "one" : "many",
        target: analyzedTable.key,
        foreignKey: `${reference.key}Id`,
        reverse: true,
        origin: `reverse of ${analyzedTable.key}.${reference.key}`,
      });
    }

    if (analyzedTable.isJunction) {
      const [firstReference, secondReference] = analyzedTable.references as [
        ResolvedReference,
        ResolvedReference,
      ];

      for (const [sourceReference, targetReference] of [
        [firstReference, secondReference],
        [secondReference, firstReference],
      ] as const) {
        if (
          namedRelations.has(
            `${analyzedTable.key}.${sourceReference.key}:through`,
          )
        ) {
          continue;
        }

        addRelation(sourceReference.target.key, {
          name: targetReference.target.key,
          kind: "through",
          target: targetReference.target.key,
          junction: analyzedTable.key,
          sourceForeignKey: `${sourceReference.key}Id`,
          targetForeignKey: `${targetReference.key}Id`,
          origin: `M:N through ${analyzedTable.key}`,
        });
      }
    }
  }

  // -- pass 4: column snapshots ---------------------------------------------
  const tableSnapshots: TableSnapshot[] = analyzedTables.map(
    (analyzedTable) => {
      const columns: ColumnSnapshot[] = analyzedTable.scalars.map((column) => ({
        name: column.key,
        sqlName: nameOf(column.key, column.definition.sqlName),
        sqlType: column.definition.sqlType,
        notNull: column.definition.notNull,
        unique: column.definition.unique,
        primaryKey: column.definition.primaryKey,
        ...(column.definition.default !== undefined
          ? { default: column.definition.default }
          : {}),
        ...(column.definition.enumerationValues !== undefined
          ? { enumerationValues: column.definition.enumerationValues }
          : {}),
        ...(column.definition.enumerationName !== undefined
          ? { enumerationName: column.definition.enumerationName }
          : {}),
        ...(column.definition.collation !== undefined
          ? { collation: column.definition.collation }
          : {}),
        ...(column.definition.hidden ? { hidden: true as const } : {}),
      }));

      for (const reference of analyzedTable.references) {
        const targetColumn = referencedColumn(analyzedTable, reference, casing);
        reference.targetColumn = targetColumn;
        const sqlName =
          reference.flags.column ??
          (casing === "preserve"
            ? `${reference.key}Id`
            : `${snakeCase(reference.key)}_id`);

        try {
          quoteIdentifier(sqlName);
        } catch (error) {
          throw new Error(
            `symmetria: "${analyzedTable.key}.${reference.key}" column name "${sqlName}" is not a valid SQL identifier: ${(error as Error).message.replace(/^symmetria: /, "")}`,
          );
        }

        // A foreign-key column takes the referenced key's type and collation.
        columns.push({
          name: `${reference.key}Id`,
          sqlName,
          sqlType: targetColumn.definition.sqlType,
          ...(targetColumn.definition.collation !== undefined
            ? { collation: targetColumn.definition.collation }
            : {}),
          notNull: reference.flags.nullable !== true,
          unique: reference.flags.unique === true,
          primaryKey: analyzedTable.keys.includes(`${reference.key}Id`),
          references: {
            table: reference.target.state.sqlName!,
            column: targetColumn.sqlName,
            onDelete: reference.flags.onDelete ?? "restrict",
            ...(reference.flags.onUpdate &&
            reference.flags.onUpdate !== "no action"
              ? { onUpdate: reference.flags.onUpdate }
              : {}),
          },
        });
      }

      // CREATE TABLE lists columns in declaration order, references included.
      const positions = new Map(
        Object.keys(analyzedTable.state.columns).map((key, position) => [
          key,
          position,
        ]),
      );
      const referenceKeys = new Map(
        analyzedTable.references.map((reference) => [
          `${reference.key}Id`,
          reference.key,
        ]),
      );
      const positionOf = (column: ColumnSnapshot) =>
        positions.get(column.name) ??
        positions.get(referenceKeys.get(column.name) ?? "") ??
        Number.MAX_SAFE_INTEGER;
      columns.sort((left, right) => positionOf(left) - positionOf(right));

      const sqlNames = new Set<string>();

      for (const column of columns) {
        if (sqlNames.has(column.sqlName)) {
          throw new Error(
            `symmetria: "${analyzedTable.key}" declares two columns named "${column.sqlName}"`,
          );
        }

        sqlNames.add(column.sqlName);
      }

      const tableRelations = relations
        .get(analyzedTable.key)!
        .map(({ origin: _origin, ...relation }) => relation);

      return {
        name: analyzedTable.key,
        sqlName: analyzedTable.state.sqlName!,
        junction: analyzedTable.isJunction,
        columns,
        relations: tableRelations,
        ...(analyzedTable.state.primaryKey
          ? {
              primaryKey: analyzedTable.state.primaryKey.map(
                (name) =>
                  columns.find((column) => column.name === name)?.sqlName ??
                  nameOf(name),
              ),
            }
          : {}),
      };
    },
  );

  // Columns that name the same enum type share it, so their labels must agree.
  const namedEnumerations = new Map<
    string,
    { column: string; values: readonly string[] }
  >();

  for (const table of tableSnapshots) {
    for (const column of table.columns) {
      if (column.enumerationName === undefined) {
        continue;
      }

      const location = `${table.name}.${column.name}`;
      const values = column.enumerationValues ?? [];
      const declared = namedEnumerations.get(column.enumerationName);

      if (!declared) {
        namedEnumerations.set(column.enumerationName, {
          column: location,
          values,
        });
        continue;
      }

      if (JSON.stringify(declared.values) !== JSON.stringify(values)) {
        const labels = (list: readonly string[]) =>
          list.map((value) => JSON.stringify(value)).join(", ");

        throw new Error(
          `symmetria: enum type "${column.enumerationName}" has different labels on "${declared.column}" (${labels(declared.values)}) and "${location}" (${labels(values)}); columns sharing a type need the same labels in the same order`,
        );
      }
    }
  }

  // Codepoint sort — locale-independent, so snapshot diffs are stable everywhere.
  const snapshot: SchemaSnapshot = {
    tables: [...tableSnapshots].sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    ),
    ...(casing === "preserve" ? { casing: "preserve" as const } : {}),
  };

  const snapshotsByName = new Map(
    tableSnapshots.map((table) => [table.name, table]),
  );

  for (const analyzedTable of analyzedTables) {
    const tableSnapshot = snapshotsByName.get(analyzedTable.key)!;
    const indexedScalars = analyzedTable.scalars
      .filter(
        (column) =>
          column.definition.index &&
          !column.definition.unique &&
          !(column.definition.primaryKey && analyzedTable.primaryKey),
      )
      .map((column) => column.key);
    // A reference gets an index by itself unless its lookups already have
    // one: the primary key starts with its column (its only column, or the
    // first key of a junction or of a composite key), the reference is
    // unique, or a declared index leads with the column. Asked again after
    // the table's index callbacks, which declare such indexes.
    const unindexedReferences = () =>
      analyzedTable.references
        .filter(
          (reference) =>
            reference.flags.index &&
            !lookupIndexed(
              tableSnapshot,
              tableSnapshot.columns.find(
                (column) => column.name === `${reference.key}Id`,
              )!,
            ),
        )
        .map((reference) => `${reference.key}Id`);

    if (
      !analyzedTable.state.indexCallbacks.length &&
      !analyzedTable.state.checkCallbacks.length &&
      !indexedScalars.length &&
      !unindexedReferences().length
    ) {
      continue;
    }

    const codecs = Object.fromEntries(
      [
        ...analyzedTable.scalars.map(
          (column) =>
            [column.key, analyzedTable.state.columns[column.key]] as const,
        ),
        ...analyzedTable.references.map(
          (reference) =>
            [
              `${reference.key}Id`,
              reference.target.state.columns[reference.targetColumn!.key],
            ] as const,
        ),
      ].flatMap(([name, column]) =>
        isColumn(column) && column[COLUMN_CODEC]
          ? [[name, column[COLUMN_CODEC]]]
          : [],
      ),
    );

    for (const callback of analyzedTable.state.indexCallbacks) {
      applyIndexes(
        snapshot,
        { [analyzedTable.key]: codecs },
        (scope) => callback(scope[analyzedTable.key]!),
        analyzedTable.key,
      );
    }

    const indexedColumns = [...indexedScalars, ...unindexedReferences()];

    // Automatic indexes are named after the SQL column, like foreign key
    // constraints; that of a junction's second key after both of its keys.
    if (indexedColumns.length) {
      applyIndexes(
        snapshot,
        { [analyzedTable.key]: codecs },
        (scope) =>
          Object.fromEntries(
            indexedColumns.map((column) => [
              column,
              index(scope[analyzedTable.key]![column]!),
            ]),
          ),
        analyzedTable.key,
        true,
      );
    }

    for (const callback of analyzedTable.state.checkCallbacks) {
      applyChecks(
        snapshot,
        { [analyzedTable.key]: codecs },
        analyzedTable.key,
        callback,
      );
    }
  }

  return snapshot;
};

const resolveTarget = (
  tablesByState: Map<TableState, AnalyzedTable>,
  state: TableState,
  source: AnalyzedTable,
): AnalyzedTable => {
  const found = tablesByState.get(state);

  if (!found) {
    throw new Error(
      `symmetria: "${source.key}" references a table that is not part of this schema() call`,
    );
  }

  return found;
};

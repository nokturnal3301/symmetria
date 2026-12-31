/**
 * Drift detection: compares the live catalog with the expected snapshot and reports findings by kind.
 */
import { normalizeResult, quoteIdentifier } from "symmetria/internal";
import type { QueryExecutor, SchemaSnapshot } from "symmetria";
import { embeddingTrigger, indexSQL } from "./ddl";
import { readCatalog, readExtensions } from "./catalog";
import {
  readIndexDetails,
  type IndexDetailRow,
} from "../introspection/catalog";
import { servedBy, servingText, type Serving } from "./index-cover";
import {
  readRowSecurity,
  rowSecurityFinding,
  rowSecurityFound,
} from "./row-security";
import { constraintDrift, TEMPORAL_KEY_NOTE } from "./drift-constraints";
import {
  enclosed,
  expressionsMatch,
  plannedExpressions,
} from "./drift-expressions";
import {
  migrationSnapshot,
  objectName,
  parseMigrationSnapshot,
  type MigrationSnapshot,
} from "./snapshot";
import {
  definitionAccepted,
  definitionText,
  generationAccepted,
  rowSecurityEntry,
  unmanagedEntry,
  unmanagedObjects,
  type UnmanagedMatch,
  type UnmanagedObject,
} from "./unmanaged";

export type DriftKind =
  | "missing-table"
  | "extra-table"
  | "missing-column"
  | "extra-column"
  | "type-mismatch"
  | "collation-mismatch"
  | "nullability-mismatch"
  | "default-mismatch"
  | "identity-mismatch"
  | "missing-constraint"
  | "extra-constraint"
  | "constraint-mismatch"
  | "invalid-constraint"
  | "missing-enum"
  | "extra-enum"
  | "enum-mismatch"
  | "invalid-index"
  | "missing-index"
  | "index-mismatch"
  | "extra-index"
  | "missing-embedding-trigger"
  | "missing-extension"
  | "row-security";
export type DriftFinding = {
  readonly kind: DriftKind;
  readonly table: string;
  readonly column?: string;
  readonly expected?: string;
  readonly actual?: string;
  /** What the difference is and what to do about it, where the kind alone does not say. */
  readonly note?: string;
};
export type DriftOptions = {
  readonly execute: QueryExecutor;
  readonly snapshot: SchemaSnapshot | MigrationSnapshot;
  /** Schema to inspect; defaults to the connection's current_schema(). */
  readonly schemaName?: string;
  /** Schema containing the migration journal; defaults to public. */
  readonly metadataSchema?: string;
  readonly metadataTable?: string;
  /**
   * Undeclared tables to leave out, such as `_prisma_migrations`, PostGIS
   * `spatial_ref_sys` or another service's tables. Declared tables are always compared.
   */
  readonly ignoreTables?: readonly string[];
  /**
   * Objects the schema cannot declare and the database keeps on purpose (see
   * UnmanagedObject): a generated column's expression, an undeclared
   * constraint or index of that exact name, row-level security the project
   * vouches for (with `rowsVisible`). They are no findings.
   */
  readonly unmanaged?: readonly UnmanagedObject[];
  /**
   * SQL names of the tables the application's schema declares with
   * `rowSecurity: false` (what `declaredVisible(schema)` returns): each one
   * that has row-level security enabled in the database is a finding of its
   * own kind, `row-security`, unless `unmanaged` holds
   * `{ table, rowSecurity: true }` for it. Left out, row-level security is
   * not looked at, and such an entry is listed as stale.
   */
  readonly rowsVisible?: readonly string[];
};

/** What a comparison found: the differences, and what each `unmanaged` entry stands for. */
export type DriftReport = {
  readonly findings: DriftFinding[];
  /**
   * The `unmanaged` entries in the order given, each with what it accepts or
   * as stale. An entry whose object no longer reads as the entry says is
   * left out here: a finding reports it.
   */
  readonly unmanaged: UnmanagedMatch[];
};

/** The text without parentheses around all of it: `((a))` is `a`. */
const unwrapped = (text: string): string => {
  let current = text;

  while (current.startsWith("(") && current.endsWith(")")) {
    let depth = 0;
    let closes = -1;

    for (let index = 0; index < current.length; index += 1) {
      const char = current[index];

      if (char === '"' || char === "'") {
        index = current.indexOf(char, index + 1);

        if (index < 0) {
          return current;
        }
      } else if (char === "(") {
        depth += 1;
      } else if (char === ")" && (depth -= 1) === 0) {
        closes = index;
        break;
      }
    }

    if (closes !== current.length - 1) {
      return current;
    }

    current = current.slice(1, -1).trim();
  }

  return current;
};

/**
 * A declared key's ordering and collation. PostgreSQL stores a key's top-level
 * `COLLATE` as the key's collation, not in its expression, and EXPLAIN does not
 * print collations, so the collation is compared on its own.
 */
const indexKey = (key: string) => {
  const ordering = /(?:\s+(ASC|DESC))?(?:\s+NULLS\s+(FIRST|LAST))?$/i.exec(
    key,
  )!;
  const descending = ordering[1]?.toUpperCase() === "DESC";
  const expression = key.slice(0, ordering.index);
  // `((name COLLATE "C"))` is the same key: parentheses around it say nothing.
  const collated =
    /^\((.*)\s+COLLATE\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)\)$/is.exec(
      `(${unwrapped(expression.trim())})`,
    );

  return {
    expression: collated ? `(${collated[1]})` : expression,
    collation: collated
      ? collated[2]!.startsWith('"')
        ? collated[2]!.slice(1, -1).replaceAll('""', '"')
        : collated[2]!.toLowerCase()
      : null,
    descending,
    nullsFirst: ordering[2]
      ? ordering[2].toUpperCase() === "FIRST"
      : descending,
  };
};

// A Map: a user type may be called `constructor`.
const typeAliases: ReadonlyMap<string, string> = new Map([
  ["int", "integer"],
  ["int4", "integer"],
  ["serial", "integer"],
  ["int8", "bigint"],
  ["bigserial", "bigint"],
  ["int2", "smallint"],
  ["bool", "boolean"],
  ["timestamptz", "timestamp with time zone"],
  ["timestamp", "timestamp without time zone"],
  ["varchar", "character varying"],
  ["char", "character"],
  ["decimal", "numeric"],
  ["dec", "numeric"],
  ["float8", "double precision"],
  ["float4", "real"],
  ["varbit", "bit varying"],
  ["time", "time without time zone"],
  ["timetz", "time with time zone"],
]);

/** Compare declared and catalog types after resolving aliases such as timestamptz. */
export const normalizeSqlType = (sqlType: string): string => {
  const text = sqlType.trim().toLowerCase().replace(/\s+/g, " ");

  if (text.endsWith("[]")) {
    return `${normalizeSqlType(text.slice(0, -2))}[]`;
  }

  // Bare bit means bit(1); the catalog spelling "bit" (also pg_catalog.bit)
  // without a length is unconstrained. With a length both name the same type.
  if (text === "bit") {
    return "bit(1)";
  }
  if (text === "pg_catalog.bit") {
    return '"bit"';
  }
  const quoted =
    /^(?:pg_catalog\s*\.\s*)?"(bit|varbit)"\s*(\(\s*\d+\s*\))?$/.exec(text);
  if (quoted) {
    return quoted[1] === "bit" && !quoted[2]
      ? '"bit"'
      : normalizeSqlType(`${quoted[1]}${quoted[2] ?? ""}`);
  }

  // Precision may sit before a time-zone suffix: `time(3) without time zone`.
  const match =
    /^([a-z_][a-z0-9_. ]*?)(\(.*?\))?( with(?:out)? time zone)?$/.exec(text);

  if (!match) {
    return text;
  }

  const base = `${match[1]!.trim()}${match[3] ?? ""}`;
  const qualified = base.includes(".")
    ? base.slice(base.indexOf(".") + 1)
    : base;

  const name = typeAliases.get(qualified) ?? qualified;
  // format_type() prints modifiers without spaces: `numeric(12, 2)` is `numeric(12,2)`.
  const modifiers = match[2]?.replace(/\s+/g, "") ?? "";

  // FLOAT(p) specifies binary precision, not decimal places.
  if (base === "float") {
    return modifiers && Number(modifiers.slice(1, -1)) <= 24
      ? "real"
      : "double precision";
  }

  // A precision without a scale has scale 0, as PostgreSQL stores it.
  return name === "numeric" && /^\(\d+\)$/.test(modifiers)
    ? `${name}${modifiers.slice(0, -1)},0)`
    : `${name}${modifiers}`;
};

/** A type name to_regtype() can always parse: one word, optionally in a schema, optionally an array. */
const RESOLVABLE_TYPE = /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?(?:\[\])*$/i;

/**
 * The type each declared SQL type resolves to on this connection, by OID,
 * keyed by the declared spelling. Length and precision are left out of the
 * lookup (they are compared by name), and so are spellings of several words,
 * which are built-in types: a statement that fails would abort the
 * transaction an adoption or repair compares in.
 */
const typeIdentities = async (
  execute: DriftOptions["execute"],
  sqlTypes: readonly string[],
): Promise<ReadonlyMap<string, string>> => {
  const names = new Map(
    [...new Set(sqlTypes)].flatMap((sqlType) => {
      const name = sqlType.trim().replace(/\s*\([^)]*\)/, "");

      return RESOLVABLE_TYPE.test(name) ? [[sqlType, name] as const] : [];
    }),
  );
  const distinct = [...new Set(names.values())];

  if (!distinct.length) {
    return new Map();
  }

  const rows = normalizeResult(
    await execute({
      sql: `SELECT declared.name, to_regtype(declared.name)::oid AS oid FROM (VALUES ${distinct.map((_, position) => `($${position + 1}::text)`).join(", ")}) AS declared(name)`,
      parameters: distinct,
    }),
  ).rows as { name: string; oid: number | string | null }[];
  const resolved = new Map(
    rows.flatMap((row) =>
      row.oid === null ? [] : [[row.name, String(row.oid)] as const],
    ),
  );

  return new Map(
    [...names].flatMap(([sqlType, name]) =>
      resolved.has(name) ? [[sqlType, resolved.get(name)!] as const] : [],
    ),
  );
};

/** The `ignoreTables` entries to leave out: a table the schema declares is always compared. */
export const undeclaredTables = (
  ignoreTables: readonly string[] | undefined,
  snapshot: Pick<MigrationSnapshot, "tables">,
): string[] =>
  (ignoreTables ?? []).filter(
    (name) => !snapshot.tables.some((table) => table.name === name),
  );

/**
 * What the schema has for the lookups of an index it does not declare, when
 * the index is a plain btree over columns: an index a reference got by
 * itself next to a declared index that leads with the same column, or a
 * junction's index on its second key alone, both of which earlier releases
 * created and the schema no longer declares.
 */
const servedIndex = (
  table: MigrationSnapshot["tables"][number],
  live: IndexDetailRow,
): { columns: string[]; serving: Serving } | undefined => {
  if (
    live.nulls_not_distinct ||
    live.opclasses.some((opclass) => opclass !== null) ||
    live.collations.some((collation) => collation !== null)
  ) {
    return undefined;
  }

  // pg_get_indexdef() quotes a name only where it must.
  const columns = live.keys.map((key) =>
    table.columns.find(
      (column) =>
        key.trim() === column.name ||
        key.trim() === quoteIdentifier(column.name),
    ),
  );

  if (!columns.every((column) => column !== undefined)) {
    return undefined;
  }

  const serving = servedBy(
    {
      name: live.index_name,
      sqlName: live.index_name,
      unique: live.is_unique,
      method: live.method as never,
      keys: columns.map((column, position) => {
        const bits = live.options[position] ?? 0;
        const descending = !!(bits & 1);
        const nullsFirst = !!(bits & 2);

        return `${quoteIdentifier(column.name)}${descending ? " DESC" : ""}${nullsFirst !== descending ? ` NULLS ${nullsFirst ? "FIRST" : "LAST"}` : ""}`;
      }),
      include: live.included,
      ...(live.predicate === null ? {} : { where: live.predicate }),
    },
    table,
  );

  return serving
    ? { columns: columns.map((column) => column.name), serving }
    : undefined;
};

/**
 * A NULL written with one type and nothing else: `NULL::integer`,
 * `(NULL)::text`, `CAST(NULL AS timestamp with time zone)`. Anything more is
 * a default PostgreSQL stores (`NULL::integer::text`, `NULL::boolean OR
 * NULL`), or one that may fail where it is planned (a sequence that is not
 * there, a division by zero), and is compared as it is, without asking.
 */
const NAME_PART = String.raw`(?:"(?:[^"]|"")+"|[a-z_][\w$]*)`;
const TYPE_WORDS =
  "precision|varying|character|char|with|without|time|zone|year|month|day|hour|minute|second|to";
const ONE_TYPE = String.raw`(?:${NAME_PART}\s*\.\s*)?${NAME_PART}(?:\s+(?:${TYPE_WORDS})\b)*(?:\s*\(\s*\d+(?:\s*,\s*-?\d+)?\s*\))?(?:\s+with(?:out)?\s+time\s+zone\b)?(?:\s*\[\s*\d*\s*\])*`;
const TYPED_NULL = new RegExp(
  String.raw`^[\s(]*(?:NULL[\s)]*(?:::\s*${ONE_TYPE})?|CAST\s*\(\s*NULL\s+AS\s+${ONE_TYPE}\s*\))[\s)]*$`,
  "i",
);
/** NULL with no type, which PostgreSQL reads as the column's own. */
const BARE_NULL = /^[\s(]*NULL[\s)]*$/i;

/**
 * Whether PostgreSQL stores no default for one written as a typed NULL: it
 * leaves out the constant NULL of exactly the column's type (`NULL::integer`
 * for an integer, `NULL::int4` too), and nothing else. A NULL of another
 * type is stored with its cast (`NULL::bigint` for an integer), and so is
 * any NULL for a column with a length or a precision (`NULL::varchar(5)`
 * for a varchar(5)), where it passes through the function that applies
 * them; an interval takes its precision into the constant. One PostgreSQL
 * refuses (`NULL::varchar(0)`, a type that is not there) is no such NULL
 * either: it is compared as it is, and reported.
 */
const storesNoDefault = async (
  declared: string,
  columnType: string,
  modified: boolean,
  tableName: string,
  options: DriftOptions,
): Promise<boolean> => {
  if (modified && !/^interval\b/i.test(columnType)) {
    return false;
  }

  try {
    const [written, bare] = await plannedExpressions(
      [
        BARE_NULL.test(declared) ? `NULL::${columnType}` : declared,
        `NULL::${columnType}`,
      ],
      tableName,
      options,
    );

    return written !== undefined && written === bare && /^NULL::/.test(written);
  } catch (error) {
    const state =
      error && typeof error === "object"
        ? ["code", "errno"]
            .map((field) => String((error as Record<string, unknown>)[field]))
            .find((value) => /^[0-9A-Z]{5}$/.test(value))
        : undefined;

    // What PostgreSQL says of the expression itself: a value out of range, a
    // syntax or type error, a feature it does not have.
    if (state !== undefined && /^(?:22|42|0A)/.test(state)) {
      return false;
    }

    throw error;
  }
};

/**
 * Detect manual changes: tables, columns, types, nullability and declared indexes
 * are compared between the live catalog and the expected snapshot.
 */
export const detectDrift = async (
  options: DriftOptions,
): Promise<DriftFinding[]> => (await inspectDrift(options)).findings;

/**
 * detectDrift() with what the `unmanaged` entries stand for: each object an
 * entry accepts is left out of the findings and listed with what the database
 * holds, and an entry that accepts nothing is listed as stale.
 */
export const inspectDrift = async (
  options: DriftOptions,
): Promise<DriftReport> => {
  const unmanaged = unmanagedObjects(options.unmanaged);
  /** What each entry stands for, once something in the database needed it. */
  const found = new Map<UnmanagedObject, string>();
  /** Entries whose object reads otherwise than they say: reported as findings. */
  const refused = new Set<UnmanagedObject>();
  const expected =
    "version" in options.snapshot
      ? parseMigrationSnapshot(options.snapshot)
      : migrationSnapshot(options.snapshot);
  const catalog = await readCatalog({
    ...options,
    ignoreTables: undeclaredTables(options.ignoreTables, expected),
    declaredTables: expected.tables.map((table) => table.name),
  });
  const columns = catalog.columns;
  const indexes = await readIndexDetails(options);
  const findings: DriftFinding[] = [];
  const actualTables = new Map<
    string,
    Map<string, { type: string; notNull: boolean }>
  >();

  for (const table of catalog.tables) {
    actualTables.set(table.name, new Map());
  }

  for (const row of columns) {
    const table = actualTables.get(row.table_name) ?? new Map();
    table.set(row.column_name, { type: row.data_type, notNull: row.not_null });
    actualTables.set(row.table_name, table);
  }

  const declaredTypes = await typeIdentities(
    options.execute,
    expected.tables.flatMap((table) =>
      table.columns.flatMap((column) =>
        column.enumeration ? [] : [column.sqlType],
      ),
    ),
  );
  // Read only when a declared type resolved: the OIDs of a column's types.
  const liveTypes = declaredTypes.size
    ? new Map(
        (
          normalizeResult(
            await options.execute({
              sql: `SELECT relation.relname AS table_name, attribute.attname AS column_name, attribute.atttypid::oid AS type_oid
                FROM pg_attribute attribute JOIN pg_class relation ON relation.oid = attribute.attrelid
                JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
                WHERE namespace.nspname = COALESCE($1, current_schema()) AND relation.relkind IN ('r', 'p')
                  AND attribute.attnum > 0 AND NOT attribute.attisdropped`,
              parameters: [options.schemaName ?? null],
            }),
          ).rows as {
            table_name: string;
            column_name: string;
            type_oid: number | string;
          }[]
        ).map((row) => [
          `${row.table_name}.${row.column_name}`,
          String(row.type_oid),
        ]),
      )
    : new Map<string, string>();

  for (const table of expected.tables) {
    const actual = actualTables.get(table.name);

    if (!actual) {
      findings.push({ kind: "missing-table", table: table.name });
      continue;
    }

    for (const column of table.columns) {
      const live = actual.get(column.name);

      if (!live) {
        findings.push({
          kind: "missing-column",
          table: table.name,
          column: column.name,
        });
        continue;
      }

      const details = catalog.columns.find(
        (entry) =>
          entry.table_name === table.name && entry.column_name === column.name,
      )!;
      const expectedType = normalizeSqlType(
        column.enumeration ?? column.sqlType,
      );
      const actualType = normalizeSqlType(live.type);
      // The names compare without their schema, so a type of the same name
      // from another schema is told apart by what PostgreSQL resolves it to.
      const declaredType = declaredTypes.get(column.sqlType);
      const liveType = liveTypes.get(`${table.name}.${column.name}`);
      const otherType =
        declaredType !== undefined &&
        liveType !== undefined &&
        declaredType !== liveType;

      if (
        column.enumeration
          ? details.enum_name !== column.enumeration ||
            details.enum_schema !== null
          : expectedType !== actualType || otherType
      ) {
        findings.push({
          kind: "type-mismatch",
          table: table.name,
          column: column.name,
          expected:
            otherType && expectedType === actualType
              ? column.sqlType
              : expectedType,
          // Both names are the same without their schema: show them in full.
          actual:
            otherType && expectedType === actualType ? live.type : actualType,
        });
      }

      if ((column.collation ?? null) !== details.collation) {
        findings.push({
          kind: "collation-mismatch",
          table: table.name,
          column: column.name,
          expected: column.collation ?? "default",
          actual: details.collation ?? "default",
        });
      }

      if (column.notNull !== live.notNull) {
        findings.push({
          kind: "nullability-mismatch",
          table: table.name,
          column: column.name,
          expected: column.notNull ? "NOT NULL" : "NULL",
          actual: live.notNull ? "NOT NULL" : "NULL",
        });
      }

      if (
        details.identity !==
        (column.identity ? (column.identityByDefault ? "d" : "a") : "")
      ) {
        findings.push({
          kind: "identity-mismatch",
          table: table.name,
          column: column.name,
          expected: column.identity
            ? column.identityByDefault
              ? "GENERATED BY DEFAULT"
              : "GENERATED ALWAYS"
            : "none",
          actual:
            details.identity === "a"
              ? "GENERATED ALWAYS"
              : details.identity === "d"
                ? "GENERATED BY DEFAULT"
                : "none",
        });
      }

      // A generated column keeps its expression where a default would be.
      // `DEFAULT NULL` is no default: PostgreSQL does not store it.
      const declared =
        column.generated ??
        (column.default !== undefined && /^\s*NULL\s*$/i.test(column.default)
          ? undefined
          : column.default);
      const columnType = column.enumeration
        ? quoteIdentifier(column.enumeration)
        : column.sqlType;
      // Nor does it store a NULL written with the column's type
      // (`NULL::integer`, `CAST(NULL AS text)`): where the database holds no
      // default, one that PostgreSQL would not store is the same. Only a
      // default that is such a NULL by its text is put to PostgreSQL.
      const expected =
        declared !== undefined &&
        column.generated === undefined &&
        details.default === null &&
        !details.generated &&
        TYPED_NULL.test(declared) &&
        (await storesNoDefault(
          declared,
          columnType,
          !column.enumeration && column.sqlType.includes("("),
          table.name,
          options,
        ))
          ? undefined
          : declared;
      // `DEFAULT CURRENT_TIMESTAMP` is `.now`: both are the transaction's
      // start, which PostgreSQL prints in the spelling it was written in.
      const transactionStart = (text: string | null | undefined): boolean =>
        text !== null &&
        text !== undefined &&
        /^\s*(?:now\(\)|CURRENT_TIMESTAMP|transaction_timestamp\(\))\s*$/i.test(
          text,
        );
      const stored = (
        generated: boolean,
        expression: string,
        virtual = false,
      ): string =>
        generated
          ? `GENERATED ALWAYS AS (${expression}) ${virtual ? "VIRTUAL" : "STORED"}`
          : expression;

      if (
        (expected === undefined) !== (details.default === null) ||
        (column.generated !== undefined) !== details.generated ||
        (expected !== undefined &&
          details.default !== null &&
          !(
            column.generated === undefined &&
            transactionStart(expected) &&
            transactionStart(details.default)
          ) &&
          !(await expressionsMatch(
            [`${enclosed(expected)}::${columnType}`],
            [`${enclosed(details.default)}::${columnType}`],
            table.name,
            options,
          )))
      ) {
        // An unmanaged generated column: the schema declares a plain column
        // without a default, and the database computes it. Only that is
        // accepted; with an expression in the entry, only that expression.
        const entry =
          details.generated &&
          details.default !== null &&
          column.generated === undefined &&
          expected === undefined
            ? unmanagedEntry(unmanaged, "column", table.name, column.name)
            : undefined;

        if (
          entry &&
          (await generationAccepted(
            entry,
            details.default!,
            table.name,
            options,
          ))
        ) {
          found.set(entry, stored(true, details.default!, details.virtual));
        } else {
          if (entry) {
            refused.add(entry);
          }

          findings.push({
            kind: "default-mismatch",
            table: table.name,
            column: column.name,
            ...(entry?.generated !== undefined
              ? { expected: stored(true, entry.generated) }
              : expected === undefined
                ? {}
                : {
                    expected: stored(column.generated !== undefined, expected),
                  }),
            ...(details.default === null
              ? {}
              : {
                  actual: stored(
                    details.generated,
                    details.default,
                    details.virtual,
                  ),
                }),
          });
        }
      }
    }

    for (const columnName of actual.keys()) {
      if (!table.columns.some((column) => column.name === columnName)) {
        findings.push({
          kind: "extra-column",
          table: table.name,
          column: columnName,
        });
      }
    }

    const liveIndexes = indexes.filter((row) => row.table_name === table.name);

    for (const index of catalog.indexes.filter(
      (index) =>
        index.table_name === table.name && (!index.valid || !index.ready),
    )) {
      findings.push({
        kind: "invalid-index",
        table: table.name,
        actual: index.name,
      });
    }

    for (const finding of await constraintDrift(
      table,
      catalog.constraints,
      options,
    )) {
      // An unmanaged constraint: one the schema does not declare, under the
      // exact name the entry gives, and reading as the entry says.
      // So is a temporal key the schema declares as the plain key it can.
      const named =
        finding.kind === "extra-constraint"
          ? finding.actual
          : finding.note === TEMPORAL_KEY_NOTE
            ? finding.expected
            : undefined;
      const entry =
        named !== undefined
          ? unmanagedEntry(unmanaged, "constraint", table.name, named)
          : undefined;
      const live = entry
        ? catalog.constraints.find(
            (row) =>
              row.table_name === table.name && row.name === entry.constraint,
          )
        : undefined;

      if (!entry || !live) {
        findings.push(finding);
      } else if (definitionAccepted(entry, live.definition)) {
        found.set(entry, definitionText(live.definition));
      } else {
        refused.add(entry);
        findings.push({
          kind: "constraint-mismatch",
          table: table.name,
          expected: `${entry.constraint} ${definitionText(entry.definition!)}`,
          actual: live.definition,
        });
      }
    }

    for (const definition of table.indexes) {
      const live = liveIndexes.find(
        (row) => row.index_name === definition.sqlName,
      );

      if (!live) {
        findings.push({
          kind: "missing-index",
          table: table.name,
          expected: definition.sqlName,
        });
        continue;
      }

      const declaredKeys = definition.keys.map(indexKey);

      if (
        definition.unique !== live.is_unique ||
        live.nulls_not_distinct ||
        definition.method !== live.method ||
        declaredKeys.length !== live.keys.length ||
        definition.include.length !== live.included.length ||
        // A declared class matches by name, also the type's default one
        // (`text_ops`), which the catalog otherwise reports as no class.
        declaredKeys.some((_key, position) => {
          const declared = definition.opclasses?.[position] ?? null;

          return declared === null
            ? (live.opclasses[position] ?? null) !== null
            : declared !== live.opclass_names[position];
        }) ||
        !sameStorage(definition.with, live.reloptions) ||
        declaredKeys.some(
          (key, position) =>
            key.descending !== !!(live.options[position]! & 1) ||
            key.nullsFirst !== !!(live.options[position]! & 2) ||
            key.collation !== (live.collations[position] ?? null),
        ) ||
        !(await expressionsMatch(
          [
            ...declaredKeys.map((key) => key.expression),
            ...definition.include,
            definition.where ?? "TRUE",
          ],
          [...live.keys, ...live.included, live.predicate ?? "TRUE"],
          table.name,
          options,
        ))
      ) {
        findings.push({
          kind: "index-mismatch",
          table: table.name,
          expected: indexSQL(table, definition),
          actual: live.definition,
        });
      }
    }

    for (const { index_name: name } of liveIndexes) {
      const declared =
        table.indexes.some((definition) => definition.sqlName === name) ||
        catalog.indexes.some(
          (index) =>
            index.table_name === table.name &&
            index.name === name &&
            index.constraint,
        );

      if (declared) {
        continue;
      }

      // An unmanaged index: undeclared, under the exact name the entry
      // gives, and reading as the entry says.
      const entry = unmanagedEntry(unmanaged, "index", table.name, name);
      const definition = entry
        ? liveIndexes.find((row) => row.index_name === name)!.definition
        : undefined;

      if (!entry || definition === undefined) {
        const served = servedIndex(
          table,
          liveIndexes.find((row) => row.index_name === name)!,
        );
        const own =
          served?.columns.length === 1 &&
          name === objectName(table.name, served.columns[0]!, "idx");
        const missing = served
          ? findings.find(
              (finding) =>
                finding.kind === "missing-index" &&
                finding.table === table.name &&
                finding.expected === served.serving.name,
            )
          : undefined;

        // The index the schema declares in its place is the one missing.
        if (served && missing) {
          findings[findings.indexOf(missing)] = {
            ...missing,
            note: `the database has index "${name}", on ${listedColumns(served.columns)} alone, where the schema declares this one; build this one, then drop that one.`,
          };
        }

        findings.push({
          kind: "extra-index",
          table: table.name,
          actual: name,
          ...(served
            ? {
                note: `the schema declares no index on ${listedColumns(served.columns)} alone: lookups by ${served.columns.length === 1 ? "it" : "them"} use ${servingText(served.serving)}, which starts with the same ${served.columns.length === 1 ? "column" : "columns"}${own ? "; earlier releases of symmetria created this index as well" : ""}. Drop it (DROP INDEX ${quoteIdentifier(name)}), or keep it by declaring it: .indexes() on the table, or the indexes option of schema().`,
              }
            : {}),
        });
      } else if (definitionAccepted(entry, definition)) {
        found.set(entry, definitionText(definition));
      } else {
        refused.add(entry);
        findings.push({
          kind: "index-mismatch",
          table: table.name,
          expected: definitionText(entry.definition!),
          actual: definition,
        });
      }
    }
  }

  for (const name of actualTables.keys()) {
    if (!expected.tables.some((table) => table.name === name)) {
      findings.push({ kind: "extra-table", table: name });
    }
  }

  const guarded = expected.tables.flatMap((table) => {
    const trigger = embeddingTrigger(table);
    return trigger && actualTables.has(table.name)
      ? [{ table: table.name, trigger: trigger.name }]
      : [];
  });
  if (guarded.length) {
    const active = normalizeResult(
      await options.execute({
        sql: `SELECT c.relname AS relation, t.tgname AS name
          FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_proc p ON p.oid = t.tgfoid
          WHERE n.nspname = COALESCE($1, current_schema())
            AND NOT t.tgisinternal AND t.tgenabled IN ('O', 'A')
            AND p.pronamespace = n.oid AND p.proname = t.tgname`,
        parameters: [options.schemaName ?? null],
      }),
    ).rows;
    for (const { table, trigger } of guarded) {
      if (
        !active.some((row) => row.relation === table && row.name === trigger)
      ) {
        findings.push({
          kind: "missing-embedding-trigger",
          table,
          expected: trigger,
        });
      }
    }
  }

  for (const enumeration of expected.enumerations) {
    const live = catalog.enumerations.find(
      (entry) => entry.name === enumeration.name,
    );

    if (!live) {
      findings.push({ kind: "missing-enum", table: enumeration.name });
    } else if (
      JSON.stringify(live.values) !== JSON.stringify(enumeration.values)
    ) {
      findings.push({
        kind: "enum-mismatch",
        table: enumeration.name,
        expected: JSON.stringify(enumeration.values),
        actual: JSON.stringify(live.values),
      });
    }
  }

  for (const enumeration of catalog.enumerations) {
    if (
      !expected.enumerations.some((entry) => entry.name === enumeration.name)
    ) {
      findings.push({ kind: "extra-enum", table: enumeration.name });
    }
  }

  if (expected.extensions?.length) {
    const installed = new Set(
      (await readExtensions(options)).map((extension) => extension.name),
    );

    for (const name of expected.extensions) {
      if (!installed.has(name)) {
        findings.push({ kind: "missing-extension", table: name });
      }
    }
  }

  // What the application declares of the database rather than what the
  // snapshot holds: reported whatever else differs, unless an entry vouches
  // for the table, which is then listed with what the database has.
  if (options.rowsVisible?.length) {
    for (const state of await readRowSecurity({
      execute: options.execute,
      tables: options.rowsVisible,
      ...(options.schemaName === undefined
        ? {}
        : { schemaName: options.schemaName }),
    })) {
      const entry = rowSecurityEntry(unmanaged, state.table);

      if (entry) {
        found.set(entry, rowSecurityFound(state));
      } else {
        findings.push(rowSecurityFinding(state));
      }
    }
  }

  return {
    findings,
    unmanaged: unmanaged
      .filter((entry) => !refused.has(entry))
      .map(
        (entry): UnmanagedMatch =>
          found.has(entry)
            ? { ...entry, found: found.get(entry)! }
            : { ...entry, stale: true },
      ),
  };
};

/** `"a"`, `"a" and "b"`, `"a", "b" and "c"`. */
const listedColumns = (names: readonly string[]): string =>
  names
    .map((name) => `"${name}"`)
    .join(", ")
    .replace(/, ([^,]*)$/, " and $1");

/** `WITH (m = 16)` versus pg_class.reloptions `["m=16"]`, compared as normalized name=value sets. */
const sameStorage = (
  declared: Readonly<Record<string, string | number>> | undefined,
  live: readonly string[] | null,
): boolean => {
  const normalize = (entries: readonly string[]) =>
    entries
      .map((entry) => {
        const separator = entry.indexOf("=");

        return `${entry.slice(0, separator).trim().toLowerCase()}=${entry
          .slice(separator + 1)
          .trim()
          .replace(/^'(.*)'$/, "$1")}`;
      })
      .sort();
  const expected = normalize(
    Object.entries(declared ?? {}).map(([name, value]) => `${name}=${value}`),
  );
  const actual = normalize(live ?? []);

  return JSON.stringify(expected) === JSON.stringify(actual);
};

/**
 * What to do about differences that may be objects the schema cannot declare
 * (a generated column where a plain one is declared, an undeclared
 * constraint or index): `pull` knows which they are and lists them. Undefined
 * when no finding is of that kind.
 */
export const unmanagedHint = (
  findings: readonly DriftFinding[],
): string | undefined =>
  findings.some(
    (finding) =>
      finding.kind === "extra-constraint" ||
      // One with a note is an index the schema can declare, and says how.
      (finding.kind === "extra-index" && finding.note === undefined) ||
      (finding.kind === "default-mismatch" &&
        finding.expected === undefined &&
        !!finding.actual?.startsWith("GENERATED ALWAYS AS (")),
  )
    ? "If the database holds objects the schema cannot declare (a generated column, a composite foreign key, an exclusion constraint, an index it cannot name), `symmetria pull` lists them in the module's `unmanaged` export; with that list in the config (`unmanaged`), drift, adopt and repair leave them as the database has them."
    : undefined;

export const formatDriftFindings = (
  findings: readonly DriftFinding[],
): string =>
  findings.length
    ? findings
        .map((finding) => {
          const target = `${quoteIdentifier(finding.table)}${finding.column ? `.${quoteIdentifier(finding.column)}` : ""}`;
          const details =
            finding.expected !== undefined || finding.actual !== undefined
              ? ` (expected ${finding.expected ?? "nothing"}, found ${finding.actual ?? "nothing"})`
              : "";

          return `${finding.kind.padEnd(21)} ${target}${details}${finding.note ? `\n  ${finding.note}` : ""}`;
        })
        .join("\n")
    : "No schema drift detected.";

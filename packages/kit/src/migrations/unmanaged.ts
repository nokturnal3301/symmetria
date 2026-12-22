/**
 * Unmanaged objects: what a database holds that the schema language cannot
 * declare (a stored generated column, a composite foreign key, an exclusion
 * constraint, an index the schema cannot name) and that the project keeps on
 * purpose. `pull` lists them, the config passes the list on (`unmanaged`),
 * and `drift`, `adopt`, `repair` and `verify` then accept exactly these
 * objects instead of reporting them as differences.
 *
 * One entry is of another kind, and never written by `pull`: row-level
 * security on a table of a schema declared with `rowSecurity: false`, which
 * the project knows of and vouches for (see the entry below).
 *
 * What it costs: snapshots do not hold them, so `generate` never writes SQL
 * for them. A database built from the migrations alone has the plain column,
 * and no such constraint or index, unless a migration with custom SQL
 * (`generate --empty`) creates them.
 */
import type { QueryExecutor } from "symmetria";
import type { CatalogConstraint } from "./catalog";
import { expressionsMatch } from "./drift-expressions";

export type UnmanagedObject =
  /**
   * A stored generated column the schema declares as a plain column. Only its
   * expression is left alone: type, nullability, collation and identity are
   * compared as for any column. With `generated`, the expression in the
   * database must still be that one.
   */
  | {
      readonly table: string;
      readonly column: string;
      /** The expression of `GENERATED ALWAYS AS (…) STORED`, as PostgreSQL prints it. */
      readonly generated?: string;
      readonly reason?: string;
    }
  /**
   * A constraint of that exact name that the schema does not declare. With
   * `definition` (what pg_get_constraintdef() prints), the constraint in the
   * database must still read so.
   */
  | {
      readonly table: string;
      readonly constraint: string;
      readonly definition?: string;
      readonly reason?: string;
    }
  /**
   * An index of that exact name that the schema does not declare. With
   * `definition` (what pg_get_indexdef() prints, the table's schema left
   * out), the index in the database must still read so.
   */
  | {
      readonly table: string;
      readonly index: string;
      readonly definition?: string;
      readonly reason?: string;
    }
  /**
   * Row-level security enabled on a table of a schema declared with
   * `rowSecurity: false`, and known: every role the application connects as
   * reads all rows of the table (it owns the table and security is not
   * forced, it has BYPASSRLS, or the policies hide nothing from it). The
   * catalog cannot tell which roles those are, so the entry is the project's
   * word, and `reason` the place to say why it holds. `drift` then lists the
   * table with what the database has instead of reporting it.
   */
  | {
      readonly table: string;
      readonly rowSecurity: true;
      readonly reason?: string;
    };

/** An entry with what it stands for in the database, or `stale` when nothing there needs it. */
export type UnmanagedMatch = UnmanagedObject &
  (
    | {
        /** What the database holds: the column's generation clause, the definition of the constraint or index, or the table's row-level security. */
        readonly found: string;
      }
    | {
        /** Nothing in the database differs from the schema because of this entry: it can be removed. */
        readonly stale: true;
      }
  );

const KINDS = ["column", "constraint", "index"] as const;
const TEXTS = ["generated", "definition", "reason"] as const;

/**
 * The list as given, checked: an array of `{ table, column }`,
 * `{ table, constraint }` or `{ table, index }` entries with text names, and
 * `{ table, rowSecurity: true }` entries. A misspelled key would otherwise
 * accept nothing, or (a missing pin) more than was meant; `where` names the
 * list in the error.
 */
export const unmanagedObjects = (
  value: unknown,
  where = "unmanaged",
): UnmanagedObject[] => {
  if (value === undefined || value === null) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new Error(
      `symmetria: invalid ${where}: expected an array of { table, column }, { table, constraint }, { table, index } or { table, rowSecurity: true } entries`,
    );
  }

  return value.map((entry: unknown, position): UnmanagedObject => {
    const fail = (problem: string): never => {
      let shown: string;

      try {
        shown = JSON.stringify(entry) ?? String(entry);
      } catch {
        shown = String(entry);
      }

      throw new Error(
        `symmetria: invalid ${where}: entry ${position + 1} (${shown}) ${problem}; expected { table, column }, { table, constraint } or { table, index }, each a name as the database spells it, with an optional generated or definition text and a reason, or { table, rowSecurity: true } with an optional reason`,
      );
    };

    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return fail("is not an object");
    }

    const object = entry as Record<string, unknown>;
    const text = (key: string): boolean =>
      typeof object[key] === "string" && object[key] !== "";

    if (!text("table")) {
      return fail("names no table");
    }

    const kinds = KINDS.filter((kind) => object[kind] !== undefined);

    // Row-level security the project vouches for: no name, and no pin.
    if (object.rowSecurity !== undefined) {
      if (kinds.length) {
        return fail(`names ${kinds.join(" and ")} and rowSecurity at once`);
      }

      if (object.rowSecurity !== true) {
        return fail("has a rowSecurity that is not true");
      }

      for (const key of Object.keys(object)) {
        if (key === "table" || key === "rowSecurity") {
          continue;
        }

        if (!(TEXTS as readonly string[]).includes(key)) {
          return fail(`has an unknown key "${key}"`);
        }

        if (key !== "reason") {
          return fail(`has "${key}", which a rowSecurity entry does not take`);
        }

        if (object[key] !== undefined && !text(key)) {
          return fail(`has a ${key} that is not text`);
        }
      }

      return {
        table: object.table as string,
        rowSecurity: true,
        ...(text("reason") ? { reason: object.reason as string } : {}),
      };
    }

    if (kinds.length !== 1) {
      return fail(
        kinds.length
          ? `names ${kinds.join(" and ")} at once`
          : "names no column, constraint or index",
      );
    }

    const [kind] = kinds as [(typeof KINDS)[number]];

    if (!text(kind)) {
      return fail(`has a ${kind} that is not a name`);
    }

    const pin = kind === "column" ? "generated" : "definition";

    for (const key of Object.keys(object)) {
      if (key === "table" || key === kind) {
        continue;
      }

      if (!(TEXTS as readonly string[]).includes(key)) {
        return fail(`has an unknown key "${key}"`);
      }

      if (key !== "reason" && key !== pin) {
        return fail(`has "${key}", which a ${kind} entry does not take`);
      }

      if (object[key] !== undefined && !text(key)) {
        return fail(`has a ${key} that is not text`);
      }
    }

    return {
      table: object.table as string,
      [kind]: object[kind] as string,
      ...(text(pin) ? { [pin]: object[pin] as string } : {}),
      ...(text("reason") ? { reason: object.reason as string } : {}),
    } as UnmanagedObject;
  });
};

const IDENTIFIER = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)`;
const INDEX_TABLE = new RegExp(
  String.raw`^(CREATE (?:UNIQUE )?INDEX ${IDENTIFIER} ON (?:ONLY )?)${IDENTIFIER}\.(${IDENTIFIER})`,
);

/**
 * A constraint's or index's definition as the entries hold it: on one line,
 * and for an index without the schema of its table, which pg_get_indexdef()
 * always prints and which is another one in another database.
 */
export const definitionText = (definition: string): string =>
  definition.replace(/\s+/g, " ").trim().replace(INDEX_TABLE, "$1$2");

/** The entry of a kind for a table's object, if the list has one. */
export const unmanagedEntry = <Kind extends (typeof KINDS)[number]>(
  unmanaged: readonly UnmanagedObject[],
  kind: Kind,
  table: string,
  name: string,
): Extract<UnmanagedObject, Record<Kind, string>> | undefined =>
  unmanaged.find(
    (entry) =>
      entry.table === table &&
      (entry as Partial<Record<Kind, string>>)[kind] === name,
  ) as Extract<UnmanagedObject, Record<Kind, string>> | undefined;

/** The entry that vouches for a table's row-level security, if the list has one. */
export const rowSecurityEntry = (
  unmanaged: readonly UnmanagedObject[],
  table: string,
): Extract<UnmanagedObject, { readonly rowSecurity: true }> | undefined =>
  unmanaged.find((entry) => entry.table === table && "rowSecurity" in entry) as
    | Extract<UnmanagedObject, { readonly rowSecurity: true }>
    | undefined;

/** Whether a constraint or index reads as its entry says, when the entry says. */
export const definitionAccepted = (
  entry: { readonly definition?: string },
  definition: string,
): boolean =>
  entry.definition === undefined ||
  definitionText(entry.definition) === definitionText(definition);

/**
 * Whether a generated column's expression is the one its entry gives, when
 * it gives one. PostgreSQL compares them, so another spelling of the same
 * expression (`to_tsvector('english', title)`) is the same.
 */
export const generationAccepted = (
  entry: { readonly generated?: string },
  expression: string,
  table: string,
  options: { execute: QueryExecutor; schemaName?: string },
): Promise<boolean> | boolean =>
  entry.generated === undefined ||
  expressionsMatch([entry.generated], [expression], table, options);

type CatalogRows = {
  readonly columns: readonly {
    table_name: string;
    column_name: string;
    default: string | null;
    generated: boolean;
    virtual?: boolean;
  }[];
  readonly constraints: readonly CatalogConstraint[];
  readonly indexes: readonly {
    table_name: string;
    name: string;
    definition: string;
    constraint: boolean;
  }[];
};

/**
 * A catalog without what the entries accept, for comparing a database with a
 * replay of its migrations, which builds none of it: the generation
 * expression of an unmanaged column (the column stays, as a plain one), the
 * unmanaged constraints with the indexes that back them, and the unmanaged
 * indexes. An object that no longer reads as its entry says is kept, and so
 * shows up as a difference.
 */
export const withoutUnmanaged = async <Catalog extends CatalogRows>(
  catalog: Catalog,
  unmanaged: readonly UnmanagedObject[],
  options: { execute: QueryExecutor; schemaName?: string },
): Promise<Catalog> => {
  if (!unmanaged.length) {
    return catalog;
  }

  const columns = await Promise.all(
    catalog.columns.map(async (row) => {
      const entry = unmanagedEntry(
        unmanaged,
        "column",
        row.table_name,
        row.column_name,
      );

      return entry &&
        row.generated &&
        row.default !== null &&
        (await generationAccepted(entry, row.default, row.table_name, options))
        ? { ...row, default: null, generated: false, virtual: false }
        : row;
    }),
  );
  const accepted = (row: CatalogConstraint): boolean => {
    const entry = unmanagedEntry(
      unmanaged,
      "constraint",
      row.table_name,
      row.name,
    );

    return !!entry && definitionAccepted(entry, row.definition);
  };
  // An accepted temporal primary key (PRIMARY KEY (… WITHOUT OVERLAPS)) is
  // not left out: the migrations build the plain key over its columns, so
  // it is read as that key, and its GiST index as that key's index.
  const plainKeys = new Set(
    catalog.constraints
      .filter((row) => accepted(row) && row.kind === "p" && row.period)
      .map((row) => JSON.stringify([row.table_name, row.name])),
  );
  const dropped = new Set(
    catalog.constraints
      .filter(accepted)
      .map((row) => JSON.stringify([row.table_name, row.name]))
      .filter((key) => !plainKeys.has(key)),
  );

  return {
    ...catalog,
    columns,
    constraints: catalog.constraints.flatMap((row) =>
      !accepted(row)
        ? [row]
        : plainKeys.has(JSON.stringify([row.table_name, row.name]))
          ? [
              {
                ...row,
                period: false,
                definition: row.definition.replace(/ WITHOUT OVERLAPS\)$/, ")"),
              },
            ]
          : [],
    ),
    indexes: catalog.indexes.flatMap((row) => {
      // A unique or exclusion constraint's index carries its name.
      if (row.constraint) {
        const key = JSON.stringify([row.table_name, row.name]);

        return dropped.has(key)
          ? []
          : plainKeys.has(key)
            ? [
                {
                  ...row,
                  definition: row.definition.replace(
                    " USING gist (",
                    " USING btree (",
                  ),
                },
              ]
            : [row];
      }

      const entry = unmanagedEntry(
        unmanaged,
        "index",
        row.table_name,
        row.name,
      );

      return entry && definitionAccepted(entry, row.definition) ? [] : [row];
    }),
  };
};

/** One line per entry, for `drift`: what it stands for, or that it is stale. */
export const formatUnmanaged = (matches: readonly UnmanagedMatch[]): string =>
  matches
    .map((match) => {
      const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
      const [kind, target] =
        "column" in match
          ? [
              "generated column",
              `${quoted(match.table)}.${quoted(match.column)}`,
            ]
          : "constraint" in match
            ? [`constraint ${match.constraint}`, quoted(match.table)]
            : "index" in match
              ? [`index ${match.index}`, quoted(match.table)]
              : ["row-level security", quoted(match.table)];

      return "stale" in match
        ? `${"stale-unmanaged".padEnd(21)} ${target} (${kind}: nothing in the database differs because of this entry any more; remove it from \`unmanaged\`)`
        : `${"unmanaged".padEnd(21)} ${target} (${kind}, found ${match.found})`;
    })
    .join("\n");

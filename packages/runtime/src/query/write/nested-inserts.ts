/**
 * Nested inserts: writes a parent row and its related rows in one transaction, resolving generated keys.
 */
import { freeze } from "../plan/freeze";
import { WRITE_TAG } from "../plan/types";
import { NotFoundError } from "../../errors";
import { callSite, located, withoutCallSite } from "../../call-site";
import { encodeValue, type SchemaCodecs } from "../codecs";
import { collectDataErrors } from "../codecs/deferred";
import { and, readColumn, type Predicate } from "../expressions";
import { FOREIGN_WRITE_METHODS, foreignMethods } from "../expressions/idioms";
import type { Projection, RuntimeScope } from "../select";
import {
  primaryKeyColumns,
  type SchemaSnapshot,
  type TableSnapshot,
} from "../../schema/assembly";
import { plainRecord } from "../select/shape";
import { returningProjection, returningSelector } from "../select/projections";
import {
  compareKeys,
  conditionWrite,
  keySortValues,
  nestedInput,
  uniqueKeys,
} from "./nested-input";

type RuntimeQuery = {
  (
    shape: (columns: RuntimeScope[string]) => Record<string, unknown>,
    options?: {
      readonly where?: (columns: RuntimeScope[string]) => Predicate;
      readonly limit?: number;
      readonly orderBy?: never;
    },
  ): RuntimeQuery;
  execute: () => Promise<Record<string, unknown>[]>;
};

type RuntimeMutation = {
  returning: (
    selector: (row: RuntimeScope[string]) => Projection,
  ) => RuntimeMutation;
  where: (
    predicate: (row: RuntimeScope[string]) => Predicate,
  ) => RuntimeMutation;
  onConflict: (...names: string[]) => {
    doNothing: () => RuntimeMutation;
    doUpdate: (...names: string[]) => RuntimeMutation;
  };
  /** Single-object inserts resolve to one row; updates resolve to arrays. */
  execute: () => Promise<Record<string, unknown>>;
};

type RuntimeDatabase = Record<string, unknown>;
type RunTransaction = <Result>(
  callback: (database: RuntimeDatabase) => Promise<Result>,
) => Promise<Result>;
type Selector = (row: RuntimeScope[string]) => Projection;

/**
 * What an insert with nested rows inherits: the methods of other libraries
 * that a plain insert names too. Its own missing steps (`toSQL`, `where`,
 * `onConflict`) are not among them: code asks a write whether it has them.
 */
const foreignNestedWrite = foreignMethods(
  Object.prototype,
  () => "write",
  FOREIGN_WRITE_METHODS,
);

/** A table's unique keys as an error lists them: `id, email, [authorId, title]`. */
const listedKeys = (table: TableSnapshot): string =>
  uniqueKeys(table)
    .map((key) => (key.length > 1 ? `[${key.join(", ")}]` : key[0]))
    .join(", ") || "none";

/** A value of a few characters as code; `…` for anything longer. */
const shortValue = (value: unknown): string =>
  typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : typeof value === "bigint"
      ? `${value}n`
      : typeof value === "string" && value.length <= 40
        ? JSON.stringify(value)
        : "…";

/** Nested operations of Prisma that an insert has no counterpart for, or another name for. */
const FOREIGN_OPERATIONS: Readonly<Record<string, string>> = Object.freeze({
  createMany: "create takes a list of rows: { create: [{ … }, { … }] }",
  set: "an insert links rows with { connect: … }",
  disconnect: "an insert has nothing to unlink",
  delete: "an insert deletes nothing",
  deleteMany: "an insert deletes nothing",
  update: "an insert updates no related row; update it in its own statement",
  updateMany:
    "an insert updates no related row; update them in their own statement",
  upsert: "write { connectOrCreate: row }",
});

/**
 * What a relation was given in place of `{ connect }`, `{ create }` or
 * `{ connectOrCreate }`, with the nested operation or key column to write:
 * a bare key (`author: 1`), a list of keys (`tags: [1, 2]`), a row or a list
 * of rows without an operation, or an operation an insert does not have.
 */
const invalidRelationValue = (
  table: string,
  relation: Exclude<TableSnapshot["relations"][number], { kind: "condition" }>,
  value: unknown,
): Error => {
  const field = relation.name;
  const many = relation.kind !== "one";
  const forward = relation.kind === "one" && !relation.reverse;
  const takes = `A relation takes { connect: key }, { create: row } or { connectOrCreate: row }${many ? ", and lists of them here" : ""}`;
  const start = `symmetria: invalid nested operation "${table}.${field}": "${field}" is a relation, and it was given`;
  const key = (written: string) =>
    forward
      ? `Give the key column, ${relation.foreignKey}: ${written}, or connect the row, ${field}: { connect: ${written} }`
      : `Connect the row${many ? "s" : ""}: ${field}: { connect: ${written} }`;

  if (value === null || value === undefined) {
    return new Error(
      `${start} ${value}. Leave it out for a row without one${forward ? `, or set the key column: ${relation.foreignKey}: null` : ""}. ${takes}`,
    );
  }

  if (typeof value !== "object") {
    return new Error(
      `${start} ${shortValue(value)}. ${key(many ? `[${shortValue(value)}]` : shortValue(value))}. ${takes}`,
    );
  }

  if (Array.isArray(value)) {
    const rows = value.some((entry) => entry && typeof entry === "object");

    return new Error(
      `${start} a list. ${
        rows
          ? `Say what to do with the rows: ${field}: { create: [{ … }] } inserts them, ${field}: { connectOrCreate: [{ … }] } links the ones that exist by a unique key and inserts the rest`
          : key(
              `[${value.slice(0, 4).map(shortValue).join(", ")}${value.length > 4 ? ", …" : ""}]`,
            )
      }. ${takes}`,
    );
  }

  const names = Object.keys(value);
  const foreign = names.find((name) => Object.hasOwn(FOREIGN_OPERATIONS, name));

  if (foreign) {
    return new Error(
      `${start} the operation "${foreign}", which is another library's: ${FOREIGN_OPERATIONS[foreign]}. ${takes}`,
    );
  }

  return new Error(
    `${start} ${names.length ? `an object with ${names.map((name) => `"${name}"`).join(", ")}` : "an empty object"}, which names no operation. To insert that row write ${field}: { create: { … } }; to link an existing one, ${field}: { connect: key }${forward ? ` or ${relation.foreignKey}: key` : ""}. ${takes}`,
  );
};

/**
 * `connectOrCreate: { where: { label: "sql" }, create: { label: "sql" } }` is
 * Prisma's form. Here the entry is the row itself, and the key it is looked
 * up by is chosen from what the row fills. Read as a row, `where` and
 * `create` would be unknown columns, or, worse, a row with no key.
 */
const refuseForeignConnectOrCreate = (
  target: TableSnapshot,
  entries: unknown,
): void => {
  for (const entry of Array.isArray(entries) ? entries : [entries]) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }

    const names = Object.keys(entry);
    const foreign = names.filter(
      (name) =>
        (name === "where" || name === "create") &&
        !target.columns.some((column) => column.name === name) &&
        !target.relations.some((relation) => relation.name === name),
    );

    if (
      foreign.length &&
      foreign.length === names.length &&
      foreign.every((name) => {
        const part = (entry as Record<string, unknown>)[name];

        return part && typeof part === "object" && !Array.isArray(part);
      })
    ) {
      const row =
        (entry as { create?: object; where?: object }).create ??
        (entry as { where: object }).where;
      const example = Object.entries(row)
        .filter(([, value]) => typeof value !== "object" || value === null)
        .slice(0, 3)
        .map(([name, value]) => `${name}: ${shortValue(value)}`)
        .join(", ");

      throw new Error(
        `symmetria: connectOrCreate on "${target.name}" is given { ${names.join(", ")} }, which is another library's form. Here it takes the row itself: connectOrCreate: { ${example || "…"} }, or a list of such rows for a to-many relation. The row is looked up by the first unique key it fills (the keys of "${target.name}": ${listedKeys(target)}), linked when a row has that key and inserted when none has`,
      );
    }
  }
};

/**
 * What a nested insert fails with when an INSERT whose rows something still
 * needs (a later row stores their key, links to them, or `returning()` asked
 * for them) gave back another number of rows than it was sent: nothing tells
 * which row is missing, so nothing after it can be written. An INSERT whose
 * rows nothing needs is not checked: a row a trigger or rule skips is left
 * out, as after a plain insert.
 */
const unmatched = (table: string, sent: number, returned: number): Error =>
  new Error(
    `symmetria: the INSERT of ${sent === 1 ? "1 row" : `${sent} rows`} into "${table}" returned ${returned}, so the rows that depend on ${sent === 1 ? "it" : "them"} cannot be matched; a trigger or rule that skips or adds rows cannot be combined with a nested insert`,
  );

export const createNestedInsert = (
  snapshot: SchemaSnapshot,
  tableName: string,
  input: Record<string, unknown> | readonly Record<string, unknown>[],
  transaction: RunTransaction,
  codecs: SchemaCodecs,
): object => {
  const {
    tableByName,
    referencedName,
    scalarKey,
    capture,
    lookupFields,
    lookupKey,
    connected,
    readsExactly,
    keyShape,
    insertedRow,
    rowShape,
    readRow,
    matchedPosition,
    keyValue,
    primarySortValues,
  } = nestedInput(snapshot, tableName, codecs);

  // A value the codecs reject fails the insert when it runs.
  const [values, failure] = collectDataErrors(
    () =>
      (Array.isArray(input) ? input : [input]).map((row) =>
        capture(tableName, row),
      ) as readonly Record<string, unknown>[],
  );

  // The insert is made where the application calls insert(): the stack of
  // a failure in any of its statements leads back there.
  const site = callSite();
  const tableBySqlName = new Map(
    snapshot.tables.map((table) => [table.sqlName, table.name]),
  );
  const columnNames = new Map<string, Set<string>>();
  /** The names of a table's columns, as the schema declares them. */
  const columnsOf = (name: string): Set<string> => {
    let names = columnNames.get(name);

    if (!names) {
      names = new Set(
        tableByName.get(name)!.columns.map((column) => column.name),
      );
      columnNames.set(name, names);
    }

    return names;
  };
  const keyColumns = new Map<string, Set<string>>();
  /**
   * The columns a row that was read is asked for later: its primary key,
   * which finds it again, and the columns foreign keys reference, which
   * other rows store.
   */
  const keysOf = (name: string): Set<string> => {
    let keys = keyColumns.get(name);

    if (!keys) {
      const table = tableByName.get(name)!;

      keys = new Set(primaryKeyColumns(table).map((column) => column.name));

      for (const source of snapshot.tables) {
        for (const { references } of source.columns) {
          const referenced =
            references && tableBySqlName.get(references.table) === name
              ? table.columns.find(
                  (column) => column.sqlName === references.column,
                )
              : undefined;

          if (referenced) {
            keys.add(referenced.name);
          }
        }
      }

      keyColumns.set(name, keys);
    }

    return keys;
  };

  type WritableRelation = Exclude<
    TableSnapshot["relations"][number],
    { kind: "condition" }
  >;
  type RowParts = {
    /** Column values, to which resolved foreign keys are added. */
    readonly scalars: Record<string, unknown>;
    readonly relations: [WritableRelation, Record<string, unknown>][];
  };

  /** A row's own values apart from its nested operations, validated. */
  const split = (name: string, data: Record<string, unknown>): RowParts => {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("symmetria: nested create requires a row object");
    }

    const table = tableByName.get(name)!;
    const scalars: Record<string, unknown> = Object.create(null);
    const relations: RowParts["relations"] = [];

    for (const [field, value] of Object.entries(data)) {
      const relation = table.relations.find((entry) => entry.name === field);

      if (!relation) {
        scalars[field] = value;
        continue;
      }

      if (relation.kind === "condition") {
        throw conditionWrite(name, field);
      }

      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).some(
          (operation) =>
            !["connect", "create", "connectOrCreate"].includes(operation),
        )
      ) {
        throw invalidRelationValue(name, relation, value);
      }

      const operations = value as Record<string, unknown>;

      // Prisma's `connectOrCreate: { where, create }`.
      if (Object.hasOwn(operations, "connectOrCreate")) {
        refuseForeignConnectOrCreate(
          tableByName.get(relation.target)!,
          operations.connectOrCreate,
        );
      }

      if (relation.kind === "one" && Object.keys(operations).length !== 1) {
        throw new Error(
          `symmetria: "${name}.${field}" requires exactly one nested operation`,
        );
      }

      relations.push([relation, operations]);
    }

    return { scalars, relations };
  };

  /** True for a relation whose foreign key the row itself holds. */
  const forward = (relation: WritableRelation): boolean =>
    relation.kind === "one" && !relation.reverse;

  /**
   * The row a create or connectOrCreate writes, without the parent's key
   * (`parentKeys` names the columns that take it, which the row must leave
   * alone). connectOrCreate takes a flat payload: its relation fields are
   * left out, whether the row is found or created.
   */
  const payloadOf = (
    target: string,
    operation: string,
    value: unknown,
    parentKeys: readonly string[] = [],
  ): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`symmetria: ${operation} requires a row object`);
    }

    if (parentKeys.some((field) => Object.hasOwn(value, field))) {
      throw new Error(
        "symmetria: nested reverse create cannot supply its parent foreign key",
      );
    }

    if (operation !== "connectOrCreate") {
      return { ...value };
    }

    const { relations } = tableByName.get(target)!;

    return Object.fromEntries(
      Object.entries(value).filter(
        ([field]) => !relations.some((relation) => relation.name === field),
      ),
    );
  };

  /**
   * The unique key a connectOrCreate payload is looked up and upserted
   * by: the first populated one. A key holding the parent's foreign key
   * (`extra`) comes last: the parent is new, so no row has that key
   * yet; it is used only when the payload populates no other.
   */
  const upsertKey = (
    target: string,
    payload: Record<string, unknown>,
    extra: Record<string, unknown>,
  ): readonly string[] | undefined => {
    const populated = uniqueKeys(tableByName.get(target)!).filter((names) =>
      names.every(
        (field) =>
          Object.hasOwn(payload, field) &&
          payload[field] !== null &&
          payload[field] !== undefined,
      ),
    );

    return (
      populated.find((names) =>
        names.every((field) => !Object.hasOwn(extra, field)),
      ) ?? populated[0]
    );
  };

  /** The fields `returning()` asked for, as an object of expressions. */
  const resultOf = (
    returning: Selector,
    row: RuntimeScope[string],
    table: TableSnapshot,
  ): Projection => {
    const selection = returningProjection(returning, row, table);

    return Array.isArray(selection)
      ? Object.fromEntries(
          selection.map((column) => [readColumn(column).outputName, column]),
        )
      : selection;
  };

  const build = (selector?: Selector): object => {
    const execute = () =>
      transaction(async (database) => {
        // Set when a statement failed, or a step of writing the waiting rows
        // did: the transaction takes no other, and nothing else is built.
        let broken = false;
        const ran = <Result>(statement: Promise<Result>): Promise<Result> =>
          statement.catch((error: unknown) => {
            broken = true;

            throw error;
          });

        // The statements are the insert's own: a failure leads to the place
        // that made the insert, not to this function.
        const mutate = (
          name: string,
          kind: "insert" | "update",
          data: Record<string, unknown> | readonly Record<string, unknown>[],
        ) => {
          // Use the transaction's table methods so codecs and transaction lifetime checks remain intact.
          const table = database[name] as Record<
            string,
            (
              value:
                | Record<string, unknown>
                | readonly Record<string, unknown>[],
            ) => RuntimeMutation
          >;

          return withoutCallSite(() => table[kind]!(data));
        };
        /**
         * Refuses a field that is no column of the table, in the words of a
         * plain insert of the row: its INSERT is what says so, built here
         * for that field alone. One pass over the row's keys.
         */
        const columnsOnly = (
          name: string,
          row: Readonly<Record<string, unknown>>,
        ): void => {
          const columns = columnsOf(name);

          for (const field of Object.keys(row)) {
            if (!columns.has(field)) {
              mutate(name, "insert", { [field]: row[field] });
            }
          }
        };
        const read = (
          name: string,
          ...query: Parameters<RuntimeQuery>
        ): Promise<Record<string, unknown>[]> =>
          ran(
            withoutCallSite(() =>
              (database[name] as RuntimeQuery)(...query).execute(),
            ),
          );

        // Rows the insert has read or upserted by one column, by table,
        // column and key: a row several operations name is read once.
        // A row that is not here (created by this insert, or spelled
        // differently from how PostgreSQL returns it) is looked up by itself
        // the first time.
        const found = new Map<string, Map<string, Map<string, unknown>>>();
        const remember = (
          name: string,
          column: string,
          key: string | undefined,
          row: unknown,
        ): void => {
          if (key === undefined) {
            return;
          }

          let columns = found.get(name);

          if (!columns) {
            found.set(name, (columns = new Map()));
          }

          let byKey = columns.get(column);

          if (!byKey) {
            columns.set(column, (byKey = new Map()));
          }

          byKey.set(key, row);

          const byRow = places.get(name);

          if (byRow) {
            placed(byRow, identity(name, row), column, key);
          }
        };
        // Where the rows of a table are remembered, by primary key. Made
        // when the insert first changes a row of the table and kept up from
        // then on, so an insert that moves no row pays nothing for it.
        type Places = Map<string, [column: string, key: string][]>;
        const places = new Map<string, Places>();
        /** A row's primary key as one text: the same for every copy read of it. */
        const identity = (name: string, row: unknown): string =>
          JSON.stringify(
            primarySortValues(name, row as Record<string, unknown>).map(
              (value) => `${typeof value}:${String(value)}`,
            ),
          );
        const placed = (
          byRow: Places,
          row: string,
          column: string,
          key: string,
        ): void => {
          const kept = byRow.get(row);

          if (kept) {
            kept.push([column, key]);
          } else {
            byRow.set(row, [[column, key]]);
          }
        };
        /**
         * Forgets what no longer holds of a row once the insert has written
         * one of its columns, so that the next operation naming the row
         * reads it again. Under the column written, the row is not the row
         * of the key it had: a profile moved to a new user is not found by
         * its old user. Under its other keys it is still the row to find,
         * unless the column is one a row is asked for later (`keysOf()`),
         * which every copy read before has the old value of.
         */
        const forget = (
          name: string,
          row: Record<string, unknown>,
          written: string,
        ): void => {
          const columns = found.get(name);

          if (!columns) {
            return;
          }

          let byRow = places.get(name);

          if (!byRow) {
            places.set(name, (byRow = new Map()));

            for (const [column, byKey] of columns) {
              for (const [key, kept] of byKey) {
                placed(byRow, identity(name, kept), column, key);
              }
            }
          }

          const changed = identity(name, row);
          const every = keysOf(name).has(written);
          const left = (byRow.get(changed) ?? []).filter(([column, key]) => {
            if (every || column === written) {
              columns.get(column)?.delete(key);

              return false;
            }

            return true;
          });

          if (left.length) {
            byRow.set(changed, left);
          } else {
            byRow.delete(changed);
          }
        };

        for (const [name, columns] of connected(values)) {
          for (const [column, keys] of columns) {
            if (
              keys.size < 2 ||
              !uniqueKeys(tableByName.get(name)!).some(
                (key) => key.length === 1 && key[0] === column,
              )
            ) {
              continue;
            }

            if (readsExactly(name, column)) {
              const rows = await read(name, (scope) => rowShape(name, scope), {
                where: (scope) =>
                  scope[column]!.in([...keys.values()] as never),
              });

              for (const entry of rows) {
                const row = readRow(name, entry);

                remember(
                  name,
                  column,
                  lookupKey(encodeValue(row[column], codecs[name]?.[column])),
                  row,
                );
              }
            } else {
              // A value read is not the value stored (a timestamptz key
              // with microseconds reads as a Date without them, so two keys
              // can read as one), and PostgreSQL may take another spelling
              // for it: PostgreSQL tells which value each row equals. A
              // value that equals a row another one took first is looked
              // up by itself. The values are joined with the table, so a
              // statement takes many of them; 10,000 keep the list and its
              // comparisons, two parameters a value, below PostgreSQL's
              // limit of 65,535.
              const lookups = [...keys.keys()];
              const wanted = [...keys.values()];

              for (let start = 0; start < wanted.length; start += 10000) {
                const values = wanted.slice(start, start + 10000);
                const rows = await read(
                  name,
                  (scope) => rowShape(name, scope, { column, values }),
                  { where: (scope) => scope[column]!.in(values as never) },
                );

                for (const entry of rows) {
                  const position = matchedPosition(name, entry);
                  const row = readRow(name, entry);

                  if (position !== undefined) {
                    remember(name, column, lookups[start + position]!, row);
                  }
                }
              }
            }
          }
        }

        /**
         * A row the insert creates. It waits with the other new rows of its
         * table for one multi-row INSERT; `row` is what that INSERT returned,
         * once it has run and something asked for it.
         */
        type Pending = {
          readonly table: string;
          /** Column values; the keys of rows not written yet are added when it is written. */
          readonly scalars: Record<string, unknown>;
          /** Foreign keys that take the key of a row of this insert. */
          readonly keys: {
            readonly column: string;
            readonly of: Pending;
            readonly referenced: string;
          }[];
          /** Whether the written row is read back: a child, a link or returning() needs it. */
          readonly needed: boolean;
          readonly root: boolean;
          batch?: Batch | undefined;
          row?: Record<string, unknown>;
          result?: Record<string, unknown>;
        };
        /** The rows of one table that wait for the same INSERT, in the order given. */
        type Batch = {
          readonly table: string;
          /** The key of a junction's rows, which skip a link that exists. */
          readonly conflict?: readonly [string, string];
          readonly rows: Pending[];
          /** Batches whose rows this one's rows reference: written first. */
          readonly after: Set<Batch>;
        };

        // At most one batch per table, so the rows of a table are written
        // in the order they were given, whichever statement carries them.
        const batches = new Map<string, Batch>();
        // The root rows PostgreSQL says it wrote: `affectedRows` of an
        // insert without returning().
        let rootsWritten = 0;

        const reaches = (from: Batch, to: Batch): boolean => {
          for (const next of from.after) {
            if (next === to || reaches(next, to)) {
              return true;
            }
          }

          return false;
        };

        /** Writes the rows of a batch that waits no longer; see `flush()`. */
        const write = async (batch: Batch): Promise<void> => {
          for (const earlier of batch.after) {
            await flush(earlier);
          }

          const { table: name, rows: pending } = batch;
          let roots = 0;
          const rows = pending.map((entry) => {
            for (const key of entry.keys) {
              entry.scalars[key.column] = keyValue(
                key.of.table,
                key.of.row!,
                key.referenced,
              );
            }

            entry.batch = undefined;
            roots += entry.root ? 1 : 0;

            return entry.scalars;
          });
          const mutation = mutate(name, "insert", rows);

          if (batch.conflict) {
            await ran(
              mutation
                .onConflict(...batch.conflict)
                .doNothing()
                .execute(),
            );

            return;
          }

          if (!pending.some((entry) => entry.needed)) {
            // Nothing needs these rows: one that a trigger or rule skips is
            // left out, as after a plain insert, and the insert goes on.
            // The roots among them are counted as PostgreSQL counts the
            // rows it wrote. Where other rows of the table share the INSERT,
            // a missing row is taken for a root, so the count is never more
            // than the roots stored.
            const { affectedRows } = (await ran(
              mutation.execute(),
            )) as unknown as { readonly affectedRows: number };

            if (roots) {
              rootsWritten += Math.max(0, roots + affectedRows - rows.length);
            }

            return;
          }

          const table = tableByName.get(name)!;
          const returning =
            selector && pending.some((entry) => entry.root)
              ? selector
              : undefined;
          // Returning both shapes in the INSERT avoids a second lookup and works for keyless roots.
          const inserted = (await ran(
            mutation
              .returning((row) => {
                const result = returning
                  ? resultOf(returning, row, table)
                  : undefined;
                const keys = keyShape(name, row);

                return {
                  row,
                  ...(keys ? { keys } : {}),
                  ...(result ? { result } : {}),
                } as Projection;
              })
              .execute(),
          )) as unknown as readonly {
            readonly row?: unknown;
            readonly keys?: unknown;
            readonly result?: unknown;
          }[];

          // The rows come back in the order they were sent; a trigger or
          // rule that drops or adds one leaves nothing to tell them apart by.
          if (!Array.isArray(inserted) || inserted.length !== rows.length) {
            throw unmatched(
              name,
              rows.length,
              Array.isArray(inserted) ? inserted.length : 0,
            );
          }

          rootsWritten += roots;

          for (const [position, entry] of pending.entries()) {
            entry.row = insertedRow(inserted[position]!);

            if (returning && entry.root) {
              entry.result = inserted[position]!.result as Record<
                string,
                unknown
              >;
            }
          }
        };

        const flush = async (batch: Batch): Promise<void> => {
          if (batches.get(batch.table) !== batch) {
            return;
          }

          // Rows given from here on wait for the next INSERT of the table.
          batches.delete(batch.table);

          try {
            await write(batch);
          } catch (error) {
            // The batch is taken and its rows are not written, whatever
            // stopped it: PostgreSQL, a value its column refuses, a
            // returning() that cannot be read, a row a trigger skipped. The
            // rows that wait for its rows have no key to take, so nothing
            // else is built or sent and this failure is the one reported.
            broken = true;

            throw error;
          }
        };

        const flushAll = async (): Promise<void> => {
          for (const batch of [...batches.values()]) {
            await flush(batch);
          }
        };

        /**
         * Adds a row to its table's waiting INSERT. Rows it has to follow are
         * written first when they could not be otherwise: a row whose key it
         * stores cannot share its statement, and two tables whose rows
         * reference each other cannot both wait for the other.
         */
        const enqueue = async (
          entry: Pending,
          conflict?: readonly [string, string],
        ): Promise<void> => {
          const name = entry.table;
          const earlier = (): Set<Batch> => {
            const set = new Set<Batch>();

            for (const key of entry.keys) {
              if (key.of.batch) {
                set.add(key.of.batch);
              }
            }

            // A foreign key given as a value may name a row this insert
            // creates under a key of its own (a uuid made by the caller):
            // rows of the table it references are written first. A row of
            // the same table shares the statement, which PostgreSQL checks
            // as a whole.
            for (const column of tableByName.get(name)!.columns) {
              const value = entry.scalars[column.name];

              if (column.references && value !== null && value !== undefined) {
                const referenced = tableBySqlName.get(column.references.table);
                const waiting =
                  referenced === undefined || referenced === name
                    ? undefined
                    : batches.get(referenced);

                if (waiting) {
                  set.add(waiting);
                }
              }
            }

            return set;
          };

          let batch = batches.get(name);

          // The junction's links and a row written to it by name are
          // different statements; each waits for the other to be written.
          if (
            batch &&
            (batch.conflict?.[0] !== conflict?.[0] ||
              batch.conflict?.[1] !== conflict?.[1])
          ) {
            await flush(batch);
            batch = undefined;
          }

          for (const before of earlier()) {
            if (batch && (before === batch || reaches(before, batch))) {
              await flush(before);
              batch = batches.get(name);
            }
          }

          if (!batch) {
            batch = {
              table: name,
              ...(conflict ? { conflict } : {}),
              rows: [],
              after: new Set(),
            };
            batches.set(name, batch);
          }

          batch.rows.push(entry);
          entry.batch = batch;

          for (const before of earlier()) {
            batch.after.add(before);
          }
        };

        /** The key a child or link stores for a row of this insert, once it is written. */
        const writtenKey = async (
          entry: Pending,
          column: string,
        ): Promise<unknown> => {
          // Everything given before is written as well, as a statement that
          // reads or changes rows has always found it.
          await flushAll();

          return keyValue(entry.table, entry.row!, column);
        };

        const find = async (
          name: string,
          selection: unknown,
          scalarColumn?: string,
        ): Promise<Record<string, unknown>> => {
          const table = tableByName.get(name)!;
          const fields = lookupFields(name, selection, scalarColumn);
          const names = Object.keys(fields);

          if (
            !uniqueKeys(table).some(
              (key) =>
                key.length === names.length &&
                key.every((column) => names.includes(column)),
            ) ||
            names.some(
              (column) =>
                fields[column] === null || fields[column] === undefined,
            )
          ) {
            throw new Error(
              `symmetria: connect on "${name}" requires a complete non-null unique key`,
            );
          }

          const key =
            names.length === 1 ? lookupKey(fields[names[0]!]) : undefined;
          const cached =
            key === undefined
              ? undefined
              : found.get(name)?.get(names[0]!)?.get(key);

          if (cached) {
            return cached as Record<string, unknown>;
          }

          const lookup = () =>
            read(name, (columns) => rowShape(name, columns), {
              where: (columns) =>
                and(
                  ...names.map((column) =>
                    columns[column]!.is(fields[column]!),
                  ),
                ),
              limit: 2,
            });
          let rows = await lookup();

          // A row this insert creates is found by a later connect: the rows
          // that wait are written, in their order, and the lookup repeated.
          if (!rows.length && batches.size) {
            const created = batches.has(name);

            await flushAll();

            if (created) {
              rows = await lookup();
            }
          }

          if (rows.length !== 1) {
            throw new NotFoundError(
              `symmetria: connect on "${name}" expected one existing row`,
              name,
            );
          }

          const row = readRow(name, rows[0]!);

          if (names.length === 1) {
            remember(name, names[0]!, key, row);
          }

          return row;
        };

        const attach = async (
          name: string,
          row: Record<string, unknown>,
          foreignKey: string,
          value: unknown,
        ) => {
          const primary = primaryKeyColumns(tableByName.get(name)!);

          if (!primary.length) {
            throw new Error(
              `symmetria: connect on "${name}" requires a primary key`,
            );
          }

          /** The row by its primary key: as it was read, or as the move leaves it. */
          const byKey =
            (moved: boolean) => (rowColumns: RuntimeScope[string]) =>
              and(
                ...primary.map((column) =>
                  rowColumns[column.name]!.is(
                    (moved && column.name === foreignKey
                      ? value
                      : keyValue(name, row, column.name)) as never,
                  ),
                ),
              );
          const { affectedRows } = (await ran(
            mutate(name, "update", { [foreignKey]: value })
              .where(byKey(false))
              .execute(),
          )) as unknown as { readonly affectedRows: number };

          // The UPDATE changed no row. The row may be gone (another
          // transaction deleted it after the lookup, or it left the $scope()
          // or what row-level security shows): the relation is not
          // connected, and the insert fails as for a row that was never
          // there. Or the row is the parent's already and the UPDATE did not
          // reach it: an entry that named it before has moved it, and the
          // key written is part of its primary key, or a trigger skips an
          // UPDATE that changes nothing (suppress_redundant_updates_trigger;
          // PostgreSQL itself counts such a row). Reading it with the
          // parent's key tells the two apart.
          if (
            affectedRows < 1 &&
            !(
              await read(name, (rowColumns) => rowShape(name, rowColumns), {
                where: (rowColumns) =>
                  and(
                    byKey(true)(rowColumns),
                    rowColumns[foreignKey]!.is(value as never),
                  ),
                limit: 1,
              })
            ).length
          ) {
            throw new NotFoundError(
              `symmetria: connect on "${name}" expected one existing row`,
              name,
            );
          }

          // What was read of the row is no longer what the table holds: the
          // key just written may be one it was found by (a one-to-one found
          // by its owner), or part of its primary key.
          forget(name, row, foreignKey);
        };

        /**
         * The row a connectOrCreate names: read when it is there, created
         * when it is not. `payload` holds the parent's key (`extra`) for a
         * child of a new parent.
         */
        const upsert = async (
          target: string,
          payload: Record<string, unknown>,
          extra: Record<string, unknown>,
        ): Promise<Record<string, unknown>> => {
          // Before the lookup: the same call does not pass with the row
          // there and fail when it has to be written.
          columnsOnly(target, payload);

          const key = upsertKey(target, payload, extra);

          if (!key) {
            throw new Error(
              `symmetria: connectOrCreate on "${target}" requires a non-null unique key: the row fills none of the keys it could be looked up by (${listedKeys(tableByName.get(target)!)})`,
            );
          }

          // A row that is already there is only read: a row lock taken here
          // would be held until the transaction ends, and two inserts naming
          // the same rows would wait on each other until PostgreSQL aborts
          // one as a deadlock.
          const lookup =
            key.length === 1 ? lookupKey(payload[key[0]!]) : undefined;
          const known =
            lookup === undefined
              ? undefined
              : found.get(target)?.get(key[0]!)?.get(lookup);

          if (known) {
            return known as Record<string, unknown>;
          }

          // The rows given before are in the table when it is read, and
          // before the row this may write.
          await flushAll();

          const stored = async () =>
            (
              await read(target, (columns) => rowShape(target, columns), {
                where: (columns) =>
                  and(
                    ...key.map((field) => columns[field]!.is(payload[field]!)),
                  ),
                limit: 1,
              })
            )[0];
          const insert = () =>
            mutate(target, "insert", payload).onConflict(...key);
          const shape = (row: RuntimeScope[string]) =>
            rowShape(target, row) as Projection;
          const written = (
            statement: RuntimeMutation,
          ): Promise<Record<string, unknown> | null | undefined> =>
            ran(statement.returning(shape).execute());

          // A key no row has is inserted. Another transaction may have
          // written it since the lookup: DO NOTHING waits for that
          // transaction and leaves its row alone, to be read like a row that
          // was there all along. DO UPDATE would lock that row until this
          // transaction ends, in the mode that the foreign-key check of every
          // insert linking the row waits for, while this insert may itself be
          // waiting for a row one of them has written: a deadlock.
          let existing: Record<string, unknown> | null | undefined =
            (await stored()) ??
            (await written(insert().doNothing())) ??
            (await stored());

          // Neither written nor read: a row that $scope() hides (the upsert
          // throws SYMMETRIA_OUT_OF_SCOPE, so nothing links to it; like every
          // row of a nested insert, the upserted row is checked too), or one
          // deleted in between, which is written now.
          existing ??= await written(insert().doUpdate(...key));

          // A trigger or rule skipped the row, and the parent needs it: to
          // store its key, to link to it or to be its parent.
          if (!existing) {
            throw unmatched(target, 1, 0);
          }

          const row = readRow(target, existing);

          if (key.length === 1) {
            remember(target, key[0]!, lookup, row);
          }

          return row;
        };

        /**
         * Reads a row to create and the rows nested in it. The row and the
         * rows it creates wait for their tables' INSERTs; rows it connects
         * are looked up now, and a connectOrCreate or a row moved to it runs
         * at once, after everything given before it.
         */
        const create = async (
          name: string,
          data: Record<string, unknown>,
          options: {
            /** The parent's key, for a child of a row of this insert. */
            readonly parent?: Pending["keys"][number];
            readonly needed?: boolean;
            readonly root?: boolean;
          } = {},
        ): Promise<Pending> => {
          const { scalars, relations } = split(name, data);
          const entry: Pending = {
            table: name,
            scalars,
            keys: options.parent ? [options.parent] : [],
            needed:
              !!options.needed ||
              relations.some(([relation]) => !forward(relation)),
            root: !!options.root,
          };

          // The rows the row references: their keys are its foreign keys.
          for (const [relation, operations] of relations) {
            if (relation.kind !== "one" || relation.reverse) {
              continue;
            }

            if (Object.hasOwn(data, relation.foreignKey)) {
              throw new Error(
                `symmetria: supply either "${relation.name}" or "${relation.foreignKey}"`,
              );
            }

            const [operation, value] = Object.entries(operations)[0]!;
            const referenced = referencedName(
              name,
              relation.foreignKey,
              relation.target,
            );

            if (operation === "create") {
              entry.keys.push({
                column: relation.foreignKey,
                of: await create(
                  relation.target,
                  payloadOf(relation.target, operation, value),
                  { needed: true },
                ),
                referenced,
              });
            } else {
              scalars[relation.foreignKey] = keyValue(
                relation.target,
                operation === "connect"
                  ? await find(relation.target, value, referenced)
                  : await upsert(
                      relation.target,
                      payloadOf(relation.target, operation, value),
                      {},
                    ),
                referenced,
              );
            }
          }

          // A field that is no column is known now. The INSERT that would
          // say so is built with the rows it waits for, after rows given
          // later were read and written: the row is refused where it stands.
          columnsOnly(name, scalars);

          await enqueue(entry);

          for (const [relation, operations] of relations) {
            if (relation.kind === "one" && !relation.reverse) {
              continue;
            }

            // The parent value the child foreign key stores: the primary key or a by() column.
            const parentColumn =
              relation.kind === "through"
                ? referencedName(
                    relation.junction,
                    relation.sourceForeignKey,
                    name,
                  )
                : referencedName(relation.target, relation.foreignKey, name);

            // Rows the relation's connect and connectOrCreate entries name
            // are all found (or created) first, which locks no row already
            // there, and then moved to the parent together, in primary-key
            // order, whichever key or operation named them: two inserts that
            // move the same rows then wait for each other in one direction
            // only, and cannot deadlock. They are moved where the last of
            // those operations stands, before a create given after it.
            const moved: {
              readonly row: Record<string, unknown>;
              readonly key: readonly unknown[];
            }[] = [];
            const steps = Object.entries(operations);
            const lastMove = steps.findLastIndex(
              ([operation]) => operation !== "create",
            );

            for (const [step, [operation, value]] of steps.entries()) {
              const entries = relation.kind === "one" ? [value] : value;

              if (!Array.isArray(entries)) {
                throw new Error(
                  `symmetria: collection "${name}.${relation.name}" requires arrays`,
                );
              }

              /** A junction row from the parent to a row there already. */
              const link = async (target: Record<string, unknown>) => {
                if (relation.kind !== "through") {
                  return;
                }

                await enqueue(
                  {
                    table: relation.junction,
                    scalars: {
                      [relation.targetForeignKey]: keyValue(
                        relation.target,
                        target,
                        referencedName(
                          relation.junction,
                          relation.targetForeignKey,
                          relation.target,
                        ),
                      ),
                    },
                    keys: [
                      {
                        column: relation.sourceForeignKey,
                        of: entry,
                        referenced: parentColumn,
                      },
                    ],
                    needed: false,
                    root: false,
                  },
                  [relation.sourceForeignKey, relation.targetForeignKey],
                );
              };
              // The parent's key in the payload of a child that is found or
              // created now: the parent is written first.
              const extra = async (): Promise<Record<string, unknown>> =>
                relation.kind === "through"
                  ? {}
                  : {
                      [relation.foreignKey]: await writtenKey(
                        entry,
                        parentColumn,
                      ),
                    };
              const parentKeys =
                relation.kind === "through" ? [] : [relation.foreignKey];
              // Rows that have to be created are created in key order, not
              // input order, for the same reason: a new key waits for the
              // insert that wrote it first.
              const upserted = new Map<unknown, Record<string, unknown>>();
              const moving = new Set<unknown>();

              if (operation === "connectOrCreate" && entries.length > 1) {
                const parent = await extra();
                const keyed = entries.map((item) => {
                  const payload = plainRecord(item)
                    ? { ...item, ...parent }
                    : undefined;
                  const key =
                    payload && upsertKey(relation.target, payload, parent);

                  return {
                    item,
                    // The values as they are sent: a customType() value is
                    // its encoded form, which is what PostgreSQL compares.
                    values: key
                      ? keySortValues(
                          key.map((field: string) => payload![field]),
                        )
                      : undefined,
                  };
                });

                // An entry without a key fails where it stands, in the loop
                // below; a key given as a `sql` template has no value to sort by.
                if (keyed.every(({ values }) => values !== undefined)) {
                  keyed.sort((left, right) =>
                    compareKeys(left.values!, right.values!),
                  );

                  for (const { item } of keyed) {
                    if (!upserted.has(item)) {
                      upserted.set(
                        item,
                        await upsert(
                          relation.target,
                          {
                            ...payloadOf(
                              relation.target,
                              operation,
                              item,
                              parentKeys,
                            ),
                            ...parent,
                          },
                          parent,
                        ),
                      );
                    }
                  }
                }
              }

              for (const item of entries) {
                if (operation === "create") {
                  const payload = payloadOf(
                    relation.target,
                    operation,
                    item,
                    parentKeys,
                  );

                  if (relation.kind !== "through") {
                    // The child takes the parent's key when both are written.
                    await create(relation.target, payload, {
                      parent: {
                        column: relation.foreignKey,
                        of: entry,
                        referenced: parentColumn,
                      },
                    });

                    continue;
                  }

                  const target = await create(relation.target, payload, {
                    needed: true,
                  });

                  await enqueue(
                    {
                      table: relation.junction,
                      scalars: {},
                      keys: [
                        {
                          column: relation.sourceForeignKey,
                          of: entry,
                          referenced: parentColumn,
                        },
                        {
                          column: relation.targetForeignKey,
                          of: target,
                          referenced: referencedName(
                            relation.junction,
                            relation.targetForeignKey,
                            relation.target,
                          ),
                        },
                      ],
                      needed: false,
                      root: false,
                    },
                    [relation.sourceForeignKey, relation.targetForeignKey],
                  );

                  continue;
                }

                let target = upserted.get(item);

                if (!target) {
                  if (operation === "connect") {
                    target = await find(
                      relation.target,
                      item,
                      scalarKey(name, relation),
                    );
                  } else {
                    const parent = await extra();

                    target = await upsert(
                      relation.target,
                      {
                        ...payloadOf(
                          relation.target,
                          operation,
                          item,
                          parentKeys,
                        ),
                        ...parent,
                      },
                      parent,
                    );
                  }
                }

                if (relation.kind === "through") {
                  await link(target);
                } else if (!moving.has(item)) {
                  // An entry given twice (the same object) moves its row once.
                  moving.add(item);
                  moved.push({
                    row: target,
                    key: primarySortValues(relation.target, target),
                  });
                }
              }

              if (
                step === lastMove &&
                relation.kind !== "through" &&
                moved.length
              ) {
                const parentKey = await writtenKey(entry, parentColumn);

                moved.sort((left, right) => compareKeys(left.key, right.key));

                for (const { row: target } of moved) {
                  await attach(
                    relation.target,
                    target,
                    relation.foreignKey,
                    parentKey,
                  );
                }
              }
            }
          }

          return entry;
        };

        const roots: Pending[] = [];

        try {
          for (const value of values) {
            roots.push(
              await create(tableName, value, {
                root: true,
                needed: !!selector,
              }),
            );
          }
        } catch (error) {
          // A row that fails while it is read (a relation given something
          // else, a row to connect that is not there) leaves the rows given
          // before it waiting: they were written before it was read, and
          // what their INSERTs say comes first. A failure of a statement or
          // of writing a batch is the first one already, and the rows that
          // still wait depend on rows that were never written.
          if (!broken) {
            await flushAll();
          }

          throw error;
        }

        await flushAll();

        if (!selector) {
          return { affectedRows: rootsWritten };
        }

        const results = roots.map((root) => root.result!);

        return Array.isArray(input) ? results : results[0];
      });

    // An async function, so that V8 follows it from the statement that
    // failed to the code that awaits the insert.
    const run = async (): Promise<unknown> => {
      try {
        return await (failure ? Promise.reject(failure.error) : execute());
      } catch (error) {
        throw located(error, site, run);
      }
    };

    return freeze({
      __proto__: foreignNestedWrite,
      returning: (next?: unknown, ...names: unknown[]) =>
        build(returningSelector(next, names) as Selector),
      execute: run,
      [Symbol.toStringTag]: WRITE_TAG,
      then: (
        onFulfilled?: ((value: unknown) => unknown) | null,
        onRejected?: ((reason: unknown) => unknown) | null,
      ) => run().then(onFulfilled, onRejected),
      catch: (onRejected?: ((reason: unknown) => unknown) | null) =>
        run().catch(onRejected),
      finally: (onFinally?: (() => void) | null) => run().finally(onFinally),
    });
  };

  return build();
};

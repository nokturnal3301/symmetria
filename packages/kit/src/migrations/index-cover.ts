/**
 * Which index serves the lookups of another: what lets a migration say that a
 * dropped index is not missed, build its replacement before it goes, and what
 * lets drift name the index an earlier release created.
 */
import { quoteIdentifier } from "symmetria/internal";
import type { IndexSnapshot } from "symmetria";
import { objectName, type MigrationTable } from "./snapshot";

/** An index key that is a column by itself, in either direction. */
const COLUMN_KEY =
  /^("(?:[^"]|"")+")(?:\s+(?:ASC|DESC))?(?:\s+NULLS\s+(?:FIRST|LAST))?$/;

/**
 * The column whose lookups an index serves, quoted as its key is: the first
 * key of a btree index over every row, when it is the column itself under
 * its default operator class, in either direction. The rule by which the
 * schema leaves out the index a reference would get by itself (the runtime's
 * `leadingColumn`, which this repeats: the bridge between the packages
 * carries no rules, and a test holds the two together).
 */
export const leadingColumn = (
  definition: Pick<IndexSnapshot, "method" | "keys" | "where" | "opclasses">,
): string | undefined =>
  definition.method === "btree" &&
  definition.where === undefined &&
  !definition.opclasses?.[0]
    ? COLUMN_KEY.exec(definition.keys[0] ?? "")?.[1]
    : undefined;

/** What serves the lookups of an index, by its SQL name. */
export type Serving = {
  readonly by: "index" | "primary key" | "unique constraint";
  readonly name: string;
};

/**
 * What in `table` serves every lookup the index serves, the index itself
 * left out: another btree index over every row whose keys start with all of
 * its keys (for a single column in either direction, since a btree is read
 * both ways), or, for a single column, the primary key that starts with it
 * or its unique constraint. Never for a unique index, which also refuses
 * duplicates, a partial one, one with INCLUDE columns or another method.
 */
export const servedBy = (
  definition: IndexSnapshot,
  table: Pick<MigrationTable, "name" | "indexes" | "primaryKey" | "columns">,
): Serving | undefined => {
  if (
    definition.unique ||
    definition.method !== "btree" ||
    definition.where !== undefined ||
    definition.include.length
  ) {
    return undefined;
  }

  const column =
    definition.keys.length === 1 ? leadingColumn(definition) : undefined;
  const wider = table.indexes.find(
    (other) =>
      other.sqlName !== definition.sqlName &&
      other.method === "btree" &&
      other.where === undefined &&
      (column !== undefined
        ? leadingColumn(other) === column
        : other.keys.length >= definition.keys.length &&
          definition.keys.every(
            (key, position) =>
              other.keys[position] === key &&
              (other.opclasses?.[position] ?? null) ===
                (definition.opclasses?.[position] ?? null),
          )),
  );

  if (wider) {
    return { by: "index", name: wider.sqlName };
  }

  if (column === undefined) {
    return undefined;
  }

  if (
    table.primaryKey[0] !== undefined &&
    quoteIdentifier(table.primaryKey[0]) === column
  ) {
    return { by: "primary key", name: objectName(table.name, "pkey") };
  }

  const unique = table.columns.find(
    (candidate) =>
      candidate.unique && quoteIdentifier(candidate.name) === column,
  );

  return unique
    ? {
        by: "unique constraint",
        name: objectName(table.name, unique.name, "key"),
      }
    : undefined;
};

/** `index "posts_latest_idx"`, `the primary key`, `unique constraint "x"`. */
export const servingText = (serving: Serving): string =>
  serving.by === "primary key"
    ? "the primary key"
    : `${serving.by} "${serving.name}"`;

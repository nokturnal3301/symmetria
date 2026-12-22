import type { TableSnapshot } from "./assembly";

/**
 * The tables of a schema declared with `rowSecurity: false`: no row-level
 * security policy hides their rows from the roles the application connects
 * as, so a row an enforced foreign key points at can always be read. Like
 * computed fields, this stays outside the serializable migration snapshot.
 */
const visibleTables = new WeakSet<TableSnapshot>();

export const declareRowsVisible = (tables: readonly TableSnapshot[]): void => {
  for (const table of tables) {
    visibleTables.add(table);
  }
};

/** Whether the schema promises that every row of the table can be read. */
export const rowsVisible = (table: TableSnapshot): boolean =>
  visibleTables.has(table);

/**
 * The tables of a schema declared with `rowSecurity: true`: policies hide
 * rows of them from the roles the application connects as, so a read without
 * a filter does not return every row. Nothing that could change the rows of
 * a result asks this: a schema that says nothing is treated as one whose
 * policies may hide rows wherever that matters to them (see `rowsVisible`).
 * It only tells apart two forms of one statement that return the same rows
 * at different costs, where a schema that says nothing is taken to have no
 * policy, the common case.
 */
const hiddenTables = new WeakSet<TableSnapshot>();

export const declareRowsHidden = (tables: readonly TableSnapshot[]): void => {
  for (const table of tables) {
    hiddenTables.add(table);
  }
};

/** Whether the schema says that policies hide rows of the table. */
export const rowsHidden = (table: TableSnapshot): boolean =>
  hiddenTables.has(table);

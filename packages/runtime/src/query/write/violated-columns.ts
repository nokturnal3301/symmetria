/**
 * The columns a violated constraint is declared on, read from the schema by
 * the constraint's name: the names migrations give a primary key, a unique
 * column, a foreign key and a check, and the names of declared indexes.
 */
import type { TableSnapshot } from "../../schema/assembly";
import { objectName } from "../../schema/naming";
import { quoteIdentifier } from "../compile/state";

/** What a database error says about the constraint it reports. */
type Violation = {
  readonly kind: string;
  readonly table?: string;
  readonly column?: string;
  readonly constraint?: string;
};

type Column = TableSnapshot["columns"][number];

/** An index key that is a column, without its direction; undefined for an expression. */
const keyColumn = (table: TableSnapshot, key: string): Column | undefined => {
  const name = key.replace(
    /\s+(?:ASC|DESC)(?:\s+NULLS\s+(?:FIRST|LAST))?$|\s+NULLS\s+(?:FIRST|LAST)$/i,
    "",
  );

  return table.columns.find(
    (column) => quoteIdentifier(column.sqlName) === name,
  );
};

/**
 * The columns a check's expression reads: its quoted identifiers outside
 * string literals, which are how the schema writes a column. A quoted type
 * or collation name (after `::` or `COLLATE`) is none. Undefined when a
 * quoted name is no column of the table.
 */
const checkColumns = (
  table: TableSnapshot,
  expression: string,
): Column[] | undefined => {
  const columns: Column[] = [];

  for (let at = 0; at < expression.length; at += 1) {
    const character = expression[at];

    if (character === "'") {
      // A string literal; `''` inside it is a quote.
      for (at += 1; at < expression.length; at += 1) {
        if (expression[at] === "'") {
          if (expression[at + 1] !== "'") {
            break;
          }

          at += 1;
        }
      }
    } else if (character === '"') {
      const start = at;
      let name = "";

      for (at += 1; at < expression.length; at += 1) {
        if (expression[at] === '"') {
          if (expression[at + 1] !== '"') {
            break;
          }

          at += 1;
        }

        name += expression[at];
      }

      if (/(?:::|\bCOLLATE)\s*$/i.test(expression.slice(0, start))) {
        continue;
      }

      const column = table.columns.find(
        (candidate) => candidate.sqlName === name,
      );

      if (!column) {
        return undefined;
      }

      if (!columns.includes(column)) {
        columns.push(column);
      }
    }
  }

  return columns.length ? columns : undefined;
};

const resolve = (
  table: TableSnapshot,
  { kind, column, constraint }: Violation,
): readonly Column[] | undefined => {
  if (kind === "not-null") {
    const found = table.columns.find(
      (candidate) => candidate.sqlName === column,
    );

    return found && [found];
  }

  if (!constraint) {
    return undefined;
  }

  if (kind === "foreign-key") {
    const found = table.columns.find(
      (candidate) =>
        candidate.references &&
        objectName(table.sqlName, candidate.sqlName, "fkey") === constraint,
    );

    return found && [found];
  }

  if (kind === "check") {
    const check = table.checks?.find(
      (candidate) => candidate.sqlName === constraint,
    );

    return check && checkColumns(table, check.expression);
  }

  if (kind !== "unique") {
    // The schema declares no exclusion constraints.
    return undefined;
  }

  const primary = table.primaryKey
    ? table.primaryKey.map((name) =>
        table.columns.find((candidate) => candidate.sqlName === name),
      )
    : table.columns.filter((candidate) => candidate.primaryKey);

  if (
    primary.length &&
    objectName(table.sqlName, "pkey") === constraint &&
    primary.every((candidate) => candidate !== undefined)
  ) {
    return primary as Column[];
  }

  const unique = table.columns.find(
    (candidate) =>
      candidate.unique &&
      objectName(table.sqlName, candidate.sqlName, "key") === constraint,
  );

  if (unique) {
    return [unique];
  }

  const index = table.indexes?.find(
    (candidate) => candidate.unique && candidate.sqlName === constraint,
  );
  const keys = index?.keys.map((key) => keyColumn(table, key));

  // An expression key (`lower(email)`) is no column to name.
  return keys?.length && keys.every((candidate) => candidate !== undefined)
    ? (keys as Column[])
    : undefined;
};

/**
 * The schema's keys of the columns behind a constraint violation, when the
 * constraint belongs to `table` (the table the failed statement wrote) and
 * the schema declares it. A constraint of another table (a foreign key that
 * a delete here would break, a trigger's write) or one made by hand is not
 * the schema's to explain.
 */
export const violatedColumns = (
  table: TableSnapshot,
  violation: Violation,
): readonly string[] | undefined => {
  if (!violation.table || violation.table !== table.sqlName) {
    return undefined;
  }

  const columns = resolve(table, violation);

  return columns && Object.freeze(columns.map((column) => column.name));
};

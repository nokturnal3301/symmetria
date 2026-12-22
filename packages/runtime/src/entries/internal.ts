/** Private integration bridge for the matching symmetria-kit release. */
import { TABLE_SOURCE } from "../query/plan/types";
import type { TableSnapshot } from "../schema/assembly";
import { rowsVisible } from "../schema/row-security";

export { quoteIdentifier } from "../query/compile";
export { normalizeResult } from "../query/plan/types";

/**
 * SQL names of the tables whose schema was declared with `rowSecurity: false`.
 * A snapshot is a copy and does not carry the declaration, so Kit asks the
 * schema or database object itself.
 */
export const visibleTables = (database: object): string[] =>
  Object.values(database).flatMap((entry) => {
    const source = (
      entry as { [TABLE_SOURCE]?: { binding: { table: TableSnapshot } } } | null
    )?.[TABLE_SOURCE];

    return source && rowsVisible(source.binding.table)
      ? [source.binding.table.sqlName]
      : [];
  });
export { postgresArrayLiteral } from "../query/compile/postgres/values";
export { jsonText, timestampText, utcDateText } from "../query/codecs";
export { timestampKey } from "../query/codecs/timestamp-key";
export { indexClausesSQL, INDEX_METHODS } from "../schema/indexes";
export { objectName } from "../schema/naming";
export {
  IDENTITY_ALWAYS,
  IDENTITY_BY_DEFAULT,
  isIdentityDefault,
} from "../schema/column";
export type { QueryInspectionController } from "../observability/inspection";

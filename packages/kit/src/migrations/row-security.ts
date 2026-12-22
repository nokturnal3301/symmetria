/**
 * The safety net of `schema(tables, { rowSecurity: false })`: the application
 * declares that no row-level security policy hides rows from the roles it
 * connects as, and its queries then leave out JOINs that would only confirm
 * that a related row can be read. The database is where that declaration is
 * true or not, so drift and adopt report every such table that has row-level
 * security enabled, unless the config's `unmanaged` vouches for it.
 */
import { normalizeResult, visibleTables } from "symmetria/internal";
import type { QueryExecutor } from "symmetria";
import type { DriftFinding } from "./drift";
import { rowSecurityEntry, type UnmanagedObject } from "./unmanaged";

/**
 * The SQL names of the tables of a schema() value declared with
 * `rowSecurity: false`; none for a schema without the option, a snapshot,
 * or anything else. The declaration is not part of a snapshot, so only the
 * runtime can tell, through its bridge to this package.
 */
export const declaredVisible = (schema: unknown): string[] =>
  schema !== null && typeof schema === "object" ? visibleTables(schema) : [];

/** Row-level security as the database has it on one table. */
export type RowSecurity = {
  readonly table: string;
  /** `FORCE ROW LEVEL SECURITY`: the policies apply to the table's owner too. */
  readonly forced: boolean;
  /** Whether it applies to the role of the connection that read it. */
  readonly active: boolean;
  readonly role: string;
  readonly policies: readonly string[];
};

type RowSecurityOptions = {
  readonly execute: QueryExecutor;
  /** SQL names of the tables declared with `rowSecurity: false`. */
  readonly tables: readonly string[];
  /** Schema to inspect; defaults to the connection's current_schema(). */
  readonly schemaName?: string;
};

const quoted = (names: readonly string[]): string =>
  names
    .map((name) => `"${name}"`)
    .join(", ")
    .replace(/, ([^,]*)$/, " and $1");

/** Those of `tables` that have row-level security enabled, with what the catalog says of it. */
export const readRowSecurity = async (
  options: RowSecurityOptions,
): Promise<RowSecurity[]> => {
  if (!options.tables.length) {
    return [];
  }

  const declared = new Set(options.tables);
  const rows = normalizeResult(
    await options.execute({
      sql: `SELECT relation.relname AS table_name, relation.relforcerowsecurity AS forced,
          row_security_active(relation.oid) AS active, current_user::text AS role,
          ARRAY(SELECT policy.polname::text FROM pg_policy policy
            WHERE policy.polrelid = relation.oid ORDER BY policy.polname COLLATE "C") AS policies
        FROM pg_class relation JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = COALESCE($1, current_schema())
          AND relation.relkind IN ('r', 'p') AND relation.relrowsecurity
        ORDER BY relation.relname COLLATE "C"`,
      parameters: [options.schemaName ?? null],
    }),
  ).rows as {
    table_name: string;
    forced: boolean;
    active: boolean;
    role: string;
    policies: string[];
  }[];

  return rows
    .filter((row) => declared.has(row.table_name))
    .map(({ table_name: table, forced, active, role, policies }) => ({
      table,
      forced,
      active,
      role,
      policies,
    }));
};

/** `enabled and forced with policies "a" and "b"`. */
const stateText = (state: RowSecurity): string =>
  `${state.forced ? "enabled and forced" : "enabled"} ${
    state.policies.length
      ? `with ${state.policies.length === 1 ? "policy" : "policies"} ${quoted(state.policies)}`
      : "without a policy, which hides every row"
  }`;

/**
 * What an `unmanaged` entry for the table stands for: the state, and whether
 * it applies to the role of this connection, for whoever reviews the list.
 */
export const rowSecurityFound = (state: RowSecurity): string =>
  `${stateText(state)}; ${
    state.active
      ? `it applies to the role this check is connected as ("${state.role}")`
      : `the role this check is connected as ("${state.role}") is not subject to it`
  }`;

/**
 * The finding for a table nothing vouches for. Enabled is what PostgreSQL
 * can tell; whether rows are hidden from the application depends on the role
 * it connects as. So the finding says whether the role of this connection is
 * subject to it, what goes wrong when the declaration is not true, and the
 * two ways out: remove the declaration, or vouch for the table in the config.
 */
export const rowSecurityFinding = (state: RowSecurity): DriftFinding => {
  const wrong =
    "With rowSecurity: false, count() and exists() leave out the JOINs that would notice a hidden row: a role that cannot read every row then gets counts that include rows whose related rows it cannot read.";
  const entry = `unmanaged: [{ table: ${JSON.stringify(state.table)}, rowSecurity: true, reason: "<why>" }]`;

  return {
    kind: "row-security",
    table: state.table,
    expected:
      "no row-level security: the schema is declared with rowSecurity: false",
    actual: `row-level security ${stateText(state)}`,
    note: state.active
      ? `It applies to the role this check is connected as ("${state.role}"). ${wrong} If it hides rows from a role the application connects as, remove rowSecurity: false from schema(). If every role the application connects as reads all rows of the table (the policies let it, or it connects as a role they do not apply to), say so in the migration config and drift accepts the table: ${entry}.`
      : `The role this check is connected as ("${state.role}") is not subject to it (the table's owner, a superuser or a role with BYPASSRLS); every other role is. ${wrong} If the application only connects as roles it does not apply to, say so in the migration config and drift accepts the table: ${entry}. If it also connects as a role it hides rows from, remove rowSecurity: false from schema().`,
  };
};

/**
 * A finding for each of `tables` that has row-level security enabled in the
 * database and no `{ table, rowSecurity: true }` entry in `unmanaged`.
 */
export const rowSecurityFindings = async (
  options: RowSecurityOptions & {
    readonly unmanaged?: readonly UnmanagedObject[];
  },
): Promise<DriftFinding[]> =>
  (await readRowSecurity(options))
    .filter((state) => !rowSecurityEntry(options.unmanaged ?? [], state.table))
    .map(rowSecurityFinding);

/** The findings as lines for a command that reports them next to its own result. */
export const formatRowSecurity = (findings: readonly DriftFinding[]): string =>
  findings
    .map(
      (finding) =>
        `"${finding.table}": ${finding.actual}, and ${finding.expected?.replace(/^no row-level security: /, "")}.\n  ${finding.note}`,
    )
    .join("\n");

/**
 * Plain-text formatters for CLI output: diffs, schemas, status, dashboard, created files, execution logs and help.
 */
import { isAbsolute, relative } from "node:path";
import type { PullWarning } from "../../introspection/model";
import type { ColumnSnapshot, SchemaSnapshot, TableSnapshot } from "symmetria";
import {
  IDENTITY_BY_DEFAULT,
  indexClausesSQL,
  isIdentityDefault,
} from "symmetria/internal";
import type {
  ExecutionStep,
  MigrationPlan,
  MigrationStatus,
  RenameHints,
} from "../../index";
import {
  canonicalJSON,
  commentText,
  type MigrationColumn,
} from "../../migrations/snapshot";
import { normalizedDefinition, renameMaps } from "../../migrations/diff";
import { runsSQL } from "../../migrations/sql";
import { agentAction, agentFilesFailed, type AgentFile } from "../agents";
import {
  heading,
  panel,
  theme,
  fitLine,
  terminalText,
  terminalWidth,
  wrapLines,
} from "./style";
import stringWidth from "string-width";

const equal = (left: unknown, right: unknown): boolean =>
  canonicalJSON(left ?? null) === canonicalJSON(right ?? null);

/** A count with its noun: `1 table`, `2 tables`, `1 index`, `3 indexes`. */
export const counted = (
  count: number,
  singular: string,
  plural = `${singular}s`,
): string => `${count} ${count === 1 ? singular : plural}`;

/** Every attribute a migration can change, so a modified column shows what changed. */
const columnLabel = (column: MigrationColumn): string =>
  [
    `${column.enumeration ? `enum ${column.enumeration}` : column.sqlType}${column.collation ? ` collate "${column.collation}"` : ""}`,
    column.notNull ? "" : "nullable",
    column.identity
      ? column.identityByDefault
        ? "identity by default"
        : "identity"
      : "",
    column.unique ? "unique" : "",
    column.default === undefined ? "" : `default ${column.default}`,
    column.references
      ? `→ ${column.references.table}.${column.references.column} ON DELETE ${column.references.onDelete}${column.references.onUpdate ? ` ON UPDATE ${column.references.onUpdate}` : ""}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");

export const formatDiff = (
  plan: MigrationPlan,
  color = false,
  renames: RenameHints = {},
): string => {
  const { style } = theme(color);
  const { tables: renamedTables, columns: renamedColumnsByTable } =
    renameMaps(renames);

  if (!plan.up.length) {
    return color
      ? `\n  ${style("✓", "success")} No schema changes. ${style("Everything is in sync.", "muted")}\n`
      : "No schema changes.";
  }

  const output: string[] = color
    ? [heading("Schema changes", "code → snapshot", color)]
    : [];
  const previous = new Map(
    plan.before.tables.map((table) => [table.name, table]),
  );
  const next = new Map(plan.after.tables.map((table) => [table.name, table]));

  // Names and SQL are filtered before they are coloured: only the CLI's
  // colours reach the terminal. A line break in a name is written as `\n`,
  // so every change stays on its own line.
  const line = (text: string) => terminalText(commentText(text));
  const marker = (sign: string, text: string) =>
    style(
      `    ${sign} ${line(text)}`,
      sign === "+" ? "success" : sign === "-" ? "danger" : "warning",
    );

  let changed = 0;

  for (const name of [
    ...new Set(
      [...previous.keys()]
        .map((name) => renamedTables.get(name) ?? name)
        .concat([...next.keys()]),
    ),
  ].sort()) {
    const originalName =
      [...renamedTables].find(([, target]) => target === name)?.[0] ?? name;
    const before = previous.get(originalName);
    const after = next.get(name);
    // Checks and indexes compare as the SQL diff compares them: an
    // expression spelled differently by another release is no change.
    const types = new Map(
      (after ?? before)!.columns.map((column) => [column.name, column.sqlType]),
    );
    const normalized = <Definition extends object>(
      definition: Definition | undefined,
    ) => definition && normalizedDefinition(definition, types);
    const comparable = (table: typeof before) =>
      table && {
        ...table,
        indexes: table.indexes.map(normalized),
        ...(table.checks ? { checks: table.checks.map(normalized) } : {}),
      };

    if (equal(comparable(before), comparable(after))) {
      continue;
    }

    changed++;
    output.push(
      style(
        `  ${before ? (after ? "~" : "-") : "+"} ${line(originalName === name ? name : `${originalName} → ${name}`)}`,
        "accent",
      ),
    );
    const renamedColumns =
      renamedColumnsByTable.get(name) ?? new Map<string, string>();
    const columns = new Set([
      ...(before?.columns.map(
        (column) => renamedColumns.get(column.name) ?? column.name,
      ) ?? []),
      ...(after?.columns.map((column) => column.name) ?? []),
    ]);

    for (const columnName of columns) {
      const originalColumnName =
        [...renamedColumns].find(([, target]) => target === columnName)?.[0] ??
        columnName;
      const old = before?.columns.find(
        (column) => column.name === originalColumnName,
      );
      const current = after?.columns.find(
        (column) => column.name === columnName,
      );

      if (equal(old, current)) {
        continue;
      }

      output.push(
        marker(
          old ? (current ? "~" : "-") : "+",
          `${(originalColumnName === columnName ? columnName : `${originalColumnName} → ${columnName}`).padEnd(20)} ${old && current && columnLabel(old) !== columnLabel(current) ? `${columnLabel(old)} → ${columnLabel(current)}` : columnLabel(current ?? old!)}`,
        ),
      );
    }

    if (!equal(before?.primaryKey ?? [], after?.primaryKey ?? [])) {
      const previousKey = before?.primaryKey ?? [];
      const nextKey = after?.primaryKey ?? [];

      // A key that is new or gone has one side: `+ primary key (id)`.
      output.push(
        marker(
          previousKey.length ? (nextKey.length ? "~" : "-") : "+",
          `primary key          ${
            previousKey.length && nextKey.length
              ? `(${previousKey.join(", ")}) → (${nextKey.join(", ")})`
              : `(${(nextKey.length ? nextKey : previousKey).join(", ")})`
          }`,
        ),
      );
    }

    for (const kind of ["indexes", "checks"] as const) {
      const names = new Set([
        ...(before?.[kind]?.map((entry) => entry.sqlName) ?? []),
        ...(after?.[kind]?.map((entry) => entry.sqlName) ?? []),
      ]);

      for (const name of names) {
        const old = before?.[kind]?.find((entry) => entry.sqlName === name);
        const current = after?.[kind]?.find((entry) => entry.sqlName === name);

        if (equal(normalized(old), normalized(current))) {
          continue;
        }

        const entry = current ?? old!;
        const description =
          "expression" in entry
            ? `CHECK (${entry.expression})`
            : `${entry.unique ? "UNIQUE " : ""}${entry.method} (${entry.keys.join(", ")})${entry.include.length ? ` INCLUDE (${entry.include.join(", ")})` : ""}${entry.where ? ` WHERE ${entry.where}` : ""}`;
        output.push(
          marker(old ? (current ? "~" : "-") : "+", `${name}  ${description}`),
        );
      }
    }

    output.push("");
  }

  // A type whose columns moved to a new name is renamed (ALTER TYPE … RENAME TO).
  const renamedEnumerations = new Map<string, string>();

  for (const table of plan.after.tables) {
    for (const column of table.columns) {
      const old = previous
        .get(
          [...renamedTables].find(([, target]) => target === table.name)?.[0] ??
            table.name,
        )
        ?.columns.find(
          (candidate) =>
            candidate.name ===
            ([...(renamedColumnsByTable.get(table.name) ?? [])].find(
              ([, target]) => target === column.name,
            )?.[0] ?? column.name),
        );

      if (
        old?.enumeration &&
        column.enumeration &&
        old.enumeration !== column.enumeration &&
        !plan.after.enumerations.some(
          (entry) => entry.name === old.enumeration,
        ) &&
        !plan.before.enumerations.some(
          (entry) => entry.name === column.enumeration,
        )
      ) {
        renamedEnumerations.set(old.enumeration, column.enumeration);
      }
    }
  }

  const renamedTo = new Set(renamedEnumerations.values());

  for (const name of new Set(
    [...plan.before.enumerations, ...plan.after.enumerations].map(
      (entry) => entry.name,
    ),
  )) {
    if (renamedTo.has(name)) {
      continue;
    }

    const target = renamedEnumerations.get(name) ?? name;
    const before = plan.before.enumerations.find(
      (entry) => entry.name === name,
    );
    const after = plan.after.enumerations.find(
      (entry) => entry.name === target,
    );

    if (!equal(before?.values, after?.values) || target !== name) {
      output.push(
        marker(
          before ? (after ? "~" : "-") : "+",
          // A type that is new or gone has one side: `+ enum role: a | b`.
          `enum ${target === name ? name : `${name} → ${target}`}: ${
            before && after
              ? `${before.values.join(" | ")} → ${after.values.join(" | ")}`
              : (after ?? before)!.values.join(" | ")
          }`,
        ),
      );
    }
  }

  output.push(
    `  ${style(`${counted(changed, "table")} changed`, "violet")} ${style("·", "muted")} ${style(counted(plan.up.filter(runsSQL).length, "SQL statement"), "accent")}`,
  );

  if (color) {
    output.push(
      `  ${style("+ added", "success")}  ${style("~ modified", "warning")}  ${style("− removed", "danger")}\n`,
    );
  }

  return output.join("\n");
};

/** A column's type as declared: a named enum's type and a non-default collation included. */
export const columnTypeLabel = (column: ColumnSnapshot): string =>
  [
    column.enumerationName
      ? `enum "${column.enumerationName}"`
      : column.sqlType,
    column.collation ? `collate "${column.collation}"` : "",
  ]
    .filter(Boolean)
    .join(" ");

/** A declared default as a literal: bigints as digits at any depth, not as quoted text. */
export const defaultValueLabel = (value: unknown): string =>
  typeof value === "bigint"
    ? String(value)
    : Array.isArray(value)
      ? `[${value.map(defaultValueLabel).join(",")}]`
      : JSON.stringify(value, (_name, entry) =>
          typeof entry === "bigint" ? String(entry) : entry,
        );

/** `default …`, or the identity generation instead of the marker it is stored as. */
const columnDefaultLabel = (column: ColumnSnapshot): string => {
  if (!column.default) {
    return "";
  }

  if (isIdentityDefault(column.default)) {
    return column.default.kind === "sql" &&
      column.default.sql === IDENTITY_BY_DEFAULT
      ? "identity by default"
      : "identity";
  }

  return `default ${column.default.kind === "sql" ? column.default.sql : defaultValueLabel(column.default.value)}`;
};

export const formatSchema = (
  snapshot: SchemaSnapshot,
  name?: string,
  relationsOnly = false,
  color = false,
): string => {
  const { style } = theme(color);
  const tables = name
    ? snapshot.tables.filter(
        (table) => table.name === name || table.sqlName === name,
      )
    : snapshot.tables;

  if (name && !tables.length) {
    throw new Error(`symmetria: unknown table "${name}"`);
  }

  // Column names line up within a table; a name over 31 characters runs
  // past the column instead of widening every other row.
  const nameWidth = (table: TableSnapshot) =>
    Math.max(
      20,
      ...table.columns
        .map((column) => column.name.length + 1)
        .filter((width) => width <= 32),
    );

  if (relationsOnly) {
    return (
      tables
        .flatMap((table) =>
          table.relations.map(
            (relation) =>
              `  ${style(`${table.name}.${relation.name}`, "accent")} ${style(relation.kind === "one" || (relation.kind === "condition" && !relation.many) ? "──" : "──<", "violet")} ${style(relation.target, "success")}${relation.kind === "through" ? style(` through ${relation.junction}`, "muted") : relation.kind === "condition" ? style(" by condition", "muted") : ""}`,
          ),
        )
        .join("\n") || "No relations."
    );
  }

  return (
    tables
      .map((table) =>
        [
          color
            ? heading(
                table.name,
                `${counted(table.columns.length, "column")}${table.name === table.sqlName ? "" : ` · ${table.sqlName}`}`,
                color,
              )
            : `  ${table.name}${table.name === table.sqlName ? "" : ` (${table.sqlName})`}`,
          ...table.columns.map(
            (column, position) =>
              `  ${style(position === table.columns.length - 1 ? "└─" : "├─", "border")} ${style(column.name.padEnd(nameWidth(table)), column.primaryKey ? "strong" : "accent")} ${[style(columnTypeLabel(column), "violet"), column.primaryKey ? style("primary key", "warning") : "", column.unique ? style("unique", "success") : "", column.notNull ? "" : style("nullable", "muted"), column.references ? style(`→ ${column.references.table}.${column.references.column}`, "accent") : "", column.default ? style(columnDefaultLabel(column), "muted") : ""].filter(Boolean).join(style(" · ", "border"))}`,
          ),
          ...(table.relations.length
            ? [
                "",
                `  ${style("Relations", "violet")}`,
                ...table.relations.map(
                  (relation) =>
                    `    ${style(relation.name.padEnd(20), "accent")} ${style(relation.kind === "through" ? "many" : relation.kind === "condition" ? (relation.many ? "many" : "one") : relation.kind, "muted")} ${style(relation.target, "success")}${relation.kind === "through" ? style(` through ${relation.junction}`, "muted") : relation.kind === "condition" ? style(" by condition", "muted") : ""}`,
                ),
              ]
            : []),
          ...(table.indexes?.length
            ? [
                "",
                `  ${style("Indexes", "violet")}`,
                ...table.indexes.map(
                  (index) =>
                    // Key operator classes, INCLUDE, WITH and WHERE, as in the DDL.
                    `    ${style(index.sqlName, "accent")}  ${style(`${index.unique ? "UNIQUE " : ""}${index.method}`, "success")} ${indexClausesSQL(index)}`,
                ),
              ]
            : []),
          ...(table.checks?.length
            ? [
                "",
                `  ${style("Checks", "violet")}`,
                ...table.checks.map(
                  (check) =>
                    `    ${style(check.sqlName, "accent")}  ${style(check.expression, "muted")}`,
                ),
              ]
            : []),
        ].join("\n"),
      )
      .join("\n\n") || "No tables."
  );
};

export const formatStatus = (
  statuses: readonly MigrationStatus[],
  color = false,
): string => {
  const { style } = theme(color);

  if (!statuses.length) {
    return `${heading("Migration history", "", color)}  ${style("○ No migrations yet.", "muted")}\n`;
  }

  const applied = statuses.filter((entry) => entry.status === "applied").length;
  const pending = statuses.filter((entry) => entry.status === "pending").length;
  const incomplete = statuses.length - applied - pending;

  return [
    heading("Migration history", `${statuses.length} total`, color),
    ...statuses.map(
      (entry) =>
        `  ${style(entry.status === "applied" ? "✓" : "○", entry.status === "applied" ? "success" : "warning")} ${style(terminalText(entry.id).padEnd(36), "strong")} ${style(entry.status, entry.status === "applied" ? "success" : "warning")}${entry.status === "incomplete" ? ` · ${entry.direction} · ${entry.statement} confirmed ${entry.statement === 1 ? "statement" : "statements"} · ${entry.running ? "running in another process" : "repair required"}` : entry.appliedAt ? style(` · ${entry.appliedAt.toISOString()}`, "muted") : ""}`,
    ),
    "",
    `  ${style(`${applied} applied`, "success")} ${style("·", "muted")} ${style(`${pending} pending`, pending ? "warning" : "muted")}${incomplete ? ` · ${style(`${incomplete} incomplete`, "warning")}` : ""}\n`,
  ].join("\n");
};

export const formatDashboard = (
  details: {
    address: string;
    connection: "connected" | "offline" | "unavailable";
    snapshot: SchemaSnapshot | undefined;
    migrations: string;
    applied?: number;
    local?: number;
    pending: number;
    changes: number | undefined;
    config: string;
    /**
     * What `status` says when the migrations directory does not exist: shown
     * in place of the counts, which would call a wrong path up to date.
     */
    missing?: string;
  },
  color = false,
  frame = -10,
): string => {
  const { style, brand } = theme(color);
  const tables = details.snapshot?.tables;
  const relations = (tables ?? []).reduce(
    (total, table) => total + table.relations.length,
    0,
  );
  const indexes = (tables ?? []).reduce(
    (total, table) => total + (table.indexes?.length ?? 0),
    0,
  );

  const count = (
    value: number,
    label: string,
    tone: "accent" | "violet" | "pink",
  ) => `${style(String(value), tone)} ${style(label, "muted")}`;

  const separator = style("  ·  ", "border");
  const address = `${style("●", details.connection === "connected" ? "connected" : details.connection === "unavailable" ? "danger" : "muted")} ${terminalText(details.address)}`;

  const width = terminalWidth();

  if (process.stdout.rows && process.stdout.rows < 16) {
    return `  ${fitLine(brand(frame), width)}\n  ${fitLine(address, width)}`;
  }

  if (width >= 72) {
    const cardWidth = Math.floor((width - 4) / 3);

    const card = (
      title: string,
      value: string,
      subtitle: string,
      tone: "accent" | "violet" | "pink",
    ): string[] => {
      const fill = (line: string) => {
        const content = fitLine(line, cardWidth - 4);

        return `${style("│", "border")} ${content}${" ".repeat(cardWidth - 4 - stringWidth(content))} ${style("│", "border")}`;
      };

      return [
        `${style("╭─ ", "border")}${style(title, tone)}${style(` ${"─".repeat(cardWidth - title.length - 5)}╮`, "border")}`,
        fill(value),
        fill(subtitle),
        style(`╰${"─".repeat(cardWidth - 2)}╯`, "border"),
      ];
    };

    const cards = [
      card(
        "SCHEMA",
        `${style(String(tables?.length ?? "—"), "strong")} ${style(tables?.length === 1 ? "table" : "tables", "accent")}`,
        tables
          ? `${counted(relations, "relation")}${cardWidth >= 28 ? ` · ${counted(indexes, "index", "indexes")}` : ""}`
          : "Configure a schema",
        "accent",
      ),
      card(
        "MIGRATIONS",
        details.connection === "unavailable"
          ? style("! Unavailable", "danger")
          : details.missing
            ? `${style("—", "strong")} ${style("local", "violet")}`
            : `${style(String(details.connection === "connected" ? (details.applied ?? 0) : (details.local ?? 0)), "strong")} ${style(details.connection === "connected" ? "applied" : "local", "violet")}`,
        style(
          details.missing
            ? "No directory"
            : details.connection === "connected"
              ? details.pending
                ? `${details.pending} pending`
                : "✓ Up to date"
              : details.connection === "offline"
                ? "Database offline"
                : "Check connection",
          details.missing || details.pending ? "warning" : "muted",
        ),
        "violet",
      ),
      card(
        "CHANGES",
        details.changes === 0
          ? style("✓ In sync", "success")
          : `${style(String(details.changes ?? "—"), "strong")} ${style(details.changes === 1 ? "statement" : "statements", "pink")}`,
        style("code → snapshot", "muted"),
        "pink",
      ),
    ];

    return [
      `  ${brand(frame)}  ${style("/ PostgreSQL toolkit", "muted")}`,
      `  ${fitLine(address, width)}`,
      "",
      ...cards[0]!.map(
        (_line, index) => `  ${cards.map((card) => card[index]).join("  ")}`,
      ),
      ...(details.connection === "unavailable"
        ? [
            `  ${style(fitLine(terminalText(details.migrations), width), "danger")}`,
          ]
        : []),
      // Up to three rows; a longer note is cut in the third, where the mark
      // of the cut shows. The dashboard writes the path last for that.
      ...(details.missing
        ? ((rows) =>
            rows.length > 3
              ? [
                  ...rows.slice(0, 2),
                  fitLine(rows.slice(2).join(" "), width - 4),
                ]
              : rows)(wrapLines(terminalText(details.missing), width - 4)).map(
            (line) => `  ${style(line, "warning")}`,
          )
        : []),
      `  ${style(fitLine(terminalText(details.config), width), "muted")}`,
    ].join("\n");
  }

  return panel(
    [
      `${brand(frame)}  ${style("/  PostgreSQL toolkit", "muted")}`,
      address,
      "",
      `${style("Schema      ", "muted")}${
        tables
          ? [
              count(
                tables.length,
                tables.length === 1 ? "table" : "tables",
                "accent",
              ),
              count(
                relations,
                relations === 1 ? "relation" : "relations",
                "violet",
              ),
              count(indexes, indexes === 1 ? "index" : "indexes", "pink"),
            ].join(separator)
          : "not configured"
      }`,
      `${style("Migrations  ", "muted")}${style(terminalText(details.connection === "unavailable" ? details.migrations : (details.missing ?? details.migrations)), details.connection === "unavailable" ? "danger" : details.missing || details.pending ? "warning" : details.connection === "connected" ? "success" : "muted")}`,
      `${style("Changes     ", "muted")}${style(details.changes === undefined ? "schema not configured" : details.changes ? `${counted(details.changes, "SQL statement")} since last snapshot` : "✓ In sync with the latest snapshot", details.changes ? "warning" : details.changes === 0 ? "success" : "muted")}`,
      style(terminalText(details.config), "muted"),
    ],
    color,
  );
};

export const formatCreated = (
  directory: string,
  files: readonly string[],
  color = false,
): string => {
  const { style } = theme(color);
  // Inside the working directory the relative path says the same in less room.
  const inside = relative(process.cwd(), directory);
  const shown =
    inside && !inside.startsWith("..") && !isAbsolute(inside)
      ? inside
      : directory;

  return [
    `\n  ${style("✓", "success")} ${style("Created", "strong")} ${style(shown, "accent")}`,
    "",
    ...files.map(
      (file, position) =>
        `    ${style(position === files.length - 1 ? "└─" : "├─", "border")} ${style(file, "violet")}`,
    ),
    "",
  ].join("\n");
};

/**
 * The agent files `init` and `agents` wrote or checked, one line each with
 * what happened to it (`created`, `updated`, `unchanged`).
 */
export const formatAgentFiles = (
  files: readonly AgentFile[],
  color = false,
): string => {
  const { style } = theme(color);

  return [
    `\n  ${
      agentFilesFailed(files) ? style("!", "warning") : style("✓", "success")
    } ${style("Agent rules", "strong")}`,
    "",
    ...files.map(
      (entry, position) =>
        // A reason may name a path of the file system: no escape sequence
        // in it reaches the terminal.
        `    ${style(position === files.length - 1 ? "└─" : "├─", "border")} ${style(terminalText(entry.file), "violet")} ${style(terminalText(agentAction(entry)), entry.action === "failed" ? "warning" : "muted")}`,
    ),
    "",
  ].join("\n");
};

/** The review list after `pull`: one line per approximation, with the SQL that removes it when there is one. */
export const formatPullWarnings = (
  warnings: readonly PullWarning[],
  color = false,
): string => {
  const { style } = theme(color);

  if (!warnings.length) {
    return `  ${style("✓", "success")} ${style("Nothing needs review; the schema matches the database.", "muted")}`;
  }

  return [
    `  ${style("!", "warning")} ${style(`${warnings.length} ${warnings.length === 1 ? "item needs" : "items need"} review`, "strong")}`,
    "",
    ...warnings.flatMap((warning) => [
      `    ${style("•", "border")} ${style(`[${warning.code}]`, "muted")} ${terminalText(commentText(warning.message))}`,
      ...(warning.fix
        ? [`      ${style("fix:", "accent")} ${terminalText(warning.fix)}`]
        : []),
    ]),
    "",
  ].join("\n");
};

/**
 * `migrate --plan` and `rollback --plan`: each step's SQL under a comment
 * line. A migration's id is its directory's name, which may hold a line
 * break: escaped, the rest of it cannot turn into SQL.
 */
export const formatPlan = (steps: readonly ExecutionStep[]): string =>
  steps
    .map(
      (step) =>
        `-- group ${step.group}: ${step.transaction} · ${commentText(step.id)}\n${step.statements.map((sql) => `${sql};`).join("\n\n")}`,
    )
    .join("\n\n");

export const formatExecution = (
  migrationIdentifiers: readonly string[],
  action: "Applied" | "Reverted",
  durationMs: number,
  color = false,
): string => {
  const { style } = theme(color);

  if (!migrationIdentifiers.length) {
    return `\n  ${style("✓", "success")} ${action === "Applied" ? "Database is up to date." : "No applied migrations."}\n`;
  }

  return [
    heading(
      action === "Applied" ? "Migrations applied" : "Migrations reverted",
      `${durationMs} ms`,
      color,
    ),
    ...migrationIdentifiers.map(
      (identifier) =>
        `  ${style("✓", "success")} ${style(terminalText(identifier), "strong")}`,
    ),
    "",
    `  ${style(`${action} ${counted(migrationIdentifiers.length, "migration")}`, "success")} ${style(`in ${durationMs} ms`, "muted")}${action === "Applied" ? " · Database is up to date." : ""}\n`,
  ].join("\n");
};

/**
 * The list of every command and flag, or one command's own help, for a
 * terminal: the usage line, names, headings and the example in colour.
 */
export const formatHelp = (help: string, color = false): string => {
  const { style, brand } = theme(color);

  return (
    `\n  ${brand()} ${style("/ PostgreSQL toolkit", "muted")}\n\n` +
    help
      .replace(
        /^symmetria(.*)/,
        (_match, rest: string) =>
          `  ${style("Usage", "violet")}  symmetria${style(rest, "accent")}`,
      )
      .split("\n")
      .map((line, position, lines) =>
        // A heading of a command's own help, and the example under it.
        /^ {2}(?:Options|Common options|Example)$/.test(line)
          ? style(line, "violet")
          : lines[position - 1] === "  Example"
            ? `  ${style(line.trim(), "accent")}`
            : line.replace(
                /^( {2})(--[\w-]+|[a-z]+)(.*?)( {2,})(.+)$/,
                (
                  _match,
                  indent: string,
                  command: string,
                  argument: string,
                  spacing: string,
                  description: string,
                ) =>
                  `${indent}${style(command, "accent")}${style(argument, "violet")}${spacing}${style(description, "muted")}`,
              ),
      )
      .join("\n")
  );
};

/**
 * Schema-only CLI commands that need no database: inspect, lint, diff and generate.
 */
import { isAbsolute, join, relative, resolve } from "node:path";
import type { SchemaSnapshot } from "symmetria";
import {
  diffSchemas,
  formatLintFindings,
  formatReviewedFindings,
  generateMigration,
  lintMigration,
  lintMigrationSQL,
  loadMigrationState,
  migrationSnapshot,
  migrator,
  type MigrationDiffOptions,
} from "../../index";
import {
  embeddingRecordNote,
  unrecordedEmbeddings,
} from "../../migrations/files";
import { commentText } from "../../migrations/snapshot";
import { formatCreated, formatDiff, formatSchema } from "../ui/format";
import { inspectSchema } from "../screens/schema-browser";
import { resolveRenames } from "../screens/rename-prompt";
import { interruption } from "../signals";
import { ask, withScreen } from "../ui/terminal";
import {
  databaseDriver,
  readJSONFile,
  withCancellation,
  type CliContext,
  type Project,
} from "../context";
import { closestName } from "../options";

/** The declared schema, required unless the command can run without one. */
const declaredSchema = (
  project: Project,
  required: boolean,
): SchemaSnapshot | undefined => {
  const snapshot = project.snapshot();

  if (required && !snapshot) {
    throw new Error(
      "symmetria: configure schema in symmetria.config.ts before inspecting or generating a migration",
    );
  }

  return snapshot;
};

/** A file of the migrations directory as a path from the working directory, or in full when it lies outside. */
const shownPath = (directory: string, file: string): string => {
  const path = join(directory, file);
  const inside = relative(process.cwd(), path);

  return inside && !inside.startsWith("..") && !isAbsolute(inside)
    ? inside
    : path;
};

/** A plain JSON object: not null, a list or a bare value. */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const HINTS_EXAMPLE =
  '{"renames": {"tables": {"people": "users"}, "columns": {"users": {"name": "full_name"}}}}';

/**
 * The rename hints of a --diff file, checked: a key the file does not take
 * (`"rename"` for `"renames"`) or a value of another shape would otherwise be
 * left out without a word, and the migration would drop what was renamed.
 */
const checkedHints = (file: string, hints: Record<string, unknown>): void => {
  const fail = (problem: string): never => {
    throw new Error(
      `symmetria: the --diff file ${file} ${problem}, as in ${HINTS_EXAMPLE}`,
    );
  };
  const unknown = (
    where: string,
    value: Record<string, unknown>,
    allowed: readonly string[],
    silent: readonly string[] = [],
  ): void => {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key) && !silent.includes(key)) {
        const meant = closestName(key, allowed);

        fail(
          `has an unknown key ${JSON.stringify(key)}${where}${meant ? `; did you mean ${JSON.stringify(meant)}?` : "."} It takes ${allowed.map((name) => JSON.stringify(name)).join(" and ")}${where}`,
        );
      }
    }
  };
  const names = (where: string, value: unknown): void => {
    if (
      !isRecord(value) ||
      Object.values(value).some((name) => typeof name !== "string" || !name)
    ) {
      fail(`must hold an object of old name to new name in ${where}`);
    }
  };

  // `online` was never documented for the file, and was read: it still is.
  unknown("", hints, ["renames", "using"], ["online"]);

  if (hints.renames !== undefined) {
    if (!isRecord(hints.renames)) {
      fail('must hold an object in "renames"');
    }

    const renames = hints.renames as Record<string, unknown>;

    unknown(' in "renames"', renames, ["tables", "columns"]);

    if (renames.tables !== undefined) {
      names('"renames"."tables"', renames.tables);
    }

    if (renames.columns !== undefined) {
      if (!isRecord(renames.columns)) {
        fail(
          'must hold an object of new table name to its column renames in "renames"."columns"',
        );
      }

      for (const [table, columns] of Object.entries(
        renames.columns as Record<string, unknown>,
      )) {
        names(`"renames"."columns".${JSON.stringify(table)}`, columns);
      }
    }
  }

  if (hints.using !== undefined && !isRecord(hints.using)) {
    fail('must hold an object of table name to column conversions in "using"');
  }
};

/**
 * The hints of the --rename flags added to those of the --diff file:
 * `users.name=full_name` renames a column (the table by its new name, as in
 * the file), `people=users` a table. The same rename given twice is one; two
 * that send one name to different places are refused.
 */
const withRenameFlags = (
  hints: MigrationDiffOptions,
  flags: readonly string[],
): MigrationDiffOptions => {
  if (!flags.length) {
    return hints;
  }

  // Maps: a table or column may be called `constructor` or `__proto__`.
  const tables = new Map(Object.entries(hints.renames?.tables ?? {}));
  const columns = new Map(
    Object.entries(hints.renames?.columns ?? {}).map(
      ([table, entries]) => [table, new Map(Object.entries(entries))] as const,
    ),
  );
  const fromFlag = new Set<string>();
  const set = (
    target: Map<string, string>,
    key: string,
    from: string,
    to: string,
    flag: string,
    what: string,
  ): void => {
    const existing = target.get(from);

    if (existing !== undefined && existing !== to) {
      throw new Error(
        `symmetria: --rename ${flag} conflicts with ${fromFlag.has(key) ? "another --rename" : "the --diff file"}, which renames ${what} to ${JSON.stringify(existing)}`,
      );
    }

    target.set(from, to);
    fromFlag.add(key);
  };

  for (const flag of flags) {
    const equals = flag.indexOf("=");
    const left = equals < 0 ? "" : flag.slice(0, equals).trim();
    let right = equals < 0 ? "" : flag.slice(equals + 1).trim();
    const dot = left.indexOf(".");
    const table = dot < 0 ? undefined : left.slice(0, dot);
    const column = dot < 0 ? undefined : left.slice(dot + 1);

    // `users.name=users.full_name` says the same as `users.name=full_name`.
    if (table && right.startsWith(`${table}.`)) {
      right = right.slice(table.length + 1);
    }

    if (!left || !right || table === "" || column === "") {
      throw new Error(
        `symmetria: invalid --rename ${JSON.stringify(flag)}: expected <table>.<old>=<new> for a column (the table by its new name) or <old>=<new> for a table, in SQL names, as in --rename users.name=full_name; a name that holds "." or "=" needs a --diff file`,
      );
    }

    if (table === undefined) {
      set(tables, JSON.stringify([left]), left, right, flag, `table "${left}"`);
    } else {
      const entries = columns.get(table) ?? new Map<string, string>();

      columns.set(table, entries);
      set(
        entries,
        JSON.stringify([table, column]),
        column!,
        right,
        flag,
        `"${table}"."${column}"`,
      );
    }
  }

  // Object.fromEntries defines own properties, `__proto__` included.
  return {
    ...hints,
    renames: {
      tables: Object.fromEntries(tables),
      columns: Object.fromEntries(
        [...columns].map(([table, entries]) => [
          table,
          Object.fromEntries(entries),
        ]),
      ),
    },
  };
};

const readDiffOptions = async (
  context: CliContext,
): Promise<MigrationDiffOptions> => {
  const { values } = context;
  const hints = values.diff ? await readJSONFile("diff", values.diff) : {};

  // null, a list or a bare value would fail later, far from the file.
  if (!isRecord(hints)) {
    throw new Error(
      `symmetria: the --diff file ${resolve(values.diff!)} must hold a JSON object with rename hints and USING conversions, such as {"renames": {"columns": {"posts": {"title": "headline"}}}}; it holds ${hints === null ? "null" : Array.isArray(hints) ? "an array" : `a ${typeof hints}`}`,
    );
  }

  if (values.diff) {
    checkedHints(resolve(values.diff), hints);
  }

  const options = withRenameFlags(
    hints as MigrationDiffOptions,
    values.rename ?? [],
  );

  return values.online ? { ...options, online: true } : options;
};

/** `inspect [table]`: the schema browser, or a listing of tables, columns and relations. */
export const inspect = async (
  context: CliContext,
  project: Project,
  name: string | undefined,
): Promise<void> => {
  const { values, color } = context;
  const snapshot = declaredSchema(project, true)!;
  const tables = name
    ? snapshot.tables.filter(
        (table) => table.name === name || table.sqlName === name,
      )
    : snapshot.tables;

  if (name && !tables.length) {
    throw new Error(`symmetria: unknown table "${name}"`);
  }

  if (context.interactive) {
    return withScreen(() =>
      inspectSchema(snapshot, {
        color,
        ...(name ? { table: name } : {}),
        tab: values.relations ? "Relations" : "Columns",
      }),
    );
  }

  context.emit({
    json: {
      tables: values.relations
        ? tables.map((table) => ({
            name: table.name,
            relations: table.relations,
          }))
        : tables,
    },
    replacer: (_name, value) =>
      typeof value === "bigint" ? value.toString() : value,
    indent: 2,
    pretty: () => formatSchema(snapshot, name, values.relations, color),
    plain: () => formatSchema(snapshot, name, values.relations, false),
  });
};

/** `lint`: review saved up.sql files and the ungenerated schema diff. */
export const lint = async (
  context: CliContext,
  project: Project,
): Promise<void> => {
  const { values } = context;
  const diffOptions = await readDiffOptions(context);
  const snapshot = declaredSchema(project, false);
  const { snapshot: before, migrations } = await loadMigrationState(
    project.directory,
  );
  const after = snapshot ? migrationSnapshot(snapshot) : before;
  const plan = diffSchemas(before, after, diffOptions);
  let selected = migrations;

  if (values.pending) {
    if (!project.databaseUrl) {
      throw new Error(
        "symmetria: --pending needs a database: set databaseUrl in the config, DATABASE_URL or --database-url",
      );
    }

    const driver = databaseDriver(project);

    try {
      const statuses = await migrator({
        driver,
        ...project.runnerOptions,
      }).status();

      const incomplete = statuses.filter(
        (entry) => entry.status === "incomplete",
      );
      // One that another process is running needs no repair: it is not
      // finished yet.
      const running = incomplete.find((entry) => entry.running);

      if (running) {
        throw new Error(
          `symmetria: migration "${commentText(running.id)}" is running in another process (it holds the migration lock); lint the pending chain when it finishes`,
        );
      }

      if (incomplete.length) {
        throw new Error(
          "symmetria: repair incomplete migrations before linting the pending chain",
        );
      }

      selected = migrations.filter((migration) =>
        statuses.some(
          (status) => status.id === migration.id && status.status === "pending",
        ),
      );
    } finally {
      await driver.close();
    }
  }

  const saved = selected.flatMap((migration) =>
    lintMigrationSQL(migration.up, migration.id),
  );
  // A statement under a `-- symmetria: reviewed: <reason>` line: its author
  // has checked what lint finds there. Listed apart, never a failure.
  const reviewed = saved.filter((finding) => finding.reviewed !== undefined);
  const findings = [
    ...saved.filter((finding) => finding.reviewed === undefined),
    ...lintMigration(plan, diffOptions.renames),
  ];
  context.emit({
    json: { findings, ...(reviewed.length ? { reviewed } : {}) },
    indent: 2,
    plain: () =>
      `${formatLintFindings(findings)}${formatReviewedFindings(reviewed)}`,
  });

  if (
    findings.some((finding) => values.strict || finding.level !== "caution")
  ) {
    process.exitCode = 1;
  }
};

/** `diff`: compare the declared schema with the latest local snapshot. */
export const diff = async (
  context: CliContext,
  project: Project,
): Promise<void> => {
  const { values, color, output } = context;
  const diffOptions = await readDiffOptions(context);
  const snapshot = declaredSchema(project, true)!;
  const { snapshot: before } = await loadMigrationState(project.directory);
  const after = migrationSnapshot(snapshot);
  const plan = diffSchemas(before, after, diffOptions);

  // No SQL, yet generate has something to write: a migration that brings a
  // snapshot from an earlier release up to date.
  const recorded = recordedOnly(plan, before, after);
  // --check: what generate would write is not written yet. The exit code
  // says so to CI, whatever the output format.
  const ungenerated =
    !!values.check &&
    (plan.up.length > 0 || plan.down.length > 0 || recorded !== "");

  if (ungenerated) {
    process.exitCode = 1;
  }

  if (values.sql) {
    output(plan.up.map((statement) => `${statement};`).join("\n\n"));

    return;
  }

  const unchecked = ungenerated
    ? '\nThe schema has changes that no migration covers: run "symmetria generate <name>" and commit the migration (diff --check exits with code 1 until then).'
    : "";

  context.emit({
    json: plan,
    indent: 2,
    // Coloured on a terminal, plain text elsewhere (and with NO_COLOR).
    pretty: () =>
      `${formatDiff(plan, color, diffOptions.renames)}${recorded}${unchecked}`,
    plain: () =>
      `${formatDiff(plan, false, diffOptions.renames)}${recorded}${unchecked}`,
  });
};

/**
 * What generate writes although the schema needs no SQL, as a line after "No
 * schema changes"; empty when it writes nothing.
 */
const recordedOnly = (
  plan: { up: readonly string[]; down: readonly string[] },
  before: Parameters<typeof unrecordedEmbeddings>[0],
  after: Parameters<typeof unrecordedEmbeddings>[1],
): string => {
  const columns =
    plan.up.length || plan.down.length
      ? []
      : unrecordedEmbeddings(before, after);

  return columns.length
    ? `\nThe snapshot was saved by an earlier release: generate writes a migration without SQL, which ${embeddingRecordNote(columns)}.`
    : "";
};

/** `generate [name]`: write up.sql, down.sql and the versioned snapshot. */
export const generate = async (
  context: CliContext,
  project: Project,
  requestedName: string | undefined,
): Promise<void> => {
  const { values, color, pretty, interactive, output } = context;
  let diffOptions = await readDiffOptions(context);
  const snapshot = declaredSchema(project, !values.empty);
  const { snapshot: before } = await loadMigrationState(project.directory);
  const after =
    snapshot && !values.empty ? migrationSnapshot(snapshot) : before;

  if (interactive && !values.empty) {
    diffOptions = await resolveRenames(
      before,
      after,
      context.select,
      diffOptions,
    );
  }

  const plan = diffSchemas(before, after, diffOptions);
  const name = requestedName ?? (await ask("Migration name:", color));

  if (!name) {
    throw new Error(
      interruption()
        ? "symmetria: interrupted"
        : "symmetria: generate requires a migration name",
    );
  }

  const recorded = values.empty ? "" : recordedOnly(plan, before, after);

  if (pretty && !values.json && !values.empty) {
    output(`${formatDiff(plan, color, diffOptions.renames)}${recorded}`);
  }

  const migration = await context.progress("Writing migration", () =>
    // Ctrl-C and SIGTERM stop it before anything is published; the lock and
    // the staged files do not outlive the command.
    withCancellation((signal) =>
      generateMigration({
        ...diffOptions,
        directory: project.directory,
        name,
        ...(snapshot ? { snapshot } : {}),
        ...(values.empty ? { empty: true } : {}),
        ...(values["allow-destructive"] ? { allowDestructive: true } : {}),
        ...(values.transaction
          ? { transaction: values.transaction as "batch" | "each" | "none" }
          : {}),
        ...(values.online ? { online: true } : {}),
        signal,
      }),
    ),
  );
  const directory = project.directory;
  const files = migration
    ? [
        `${migration.id}/up.sql`,
        `${migration.id}/down.sql`,
        "meta/snapshot.json",
        "meta/migration.json",
      ]
    : [];
  // What the migration does to existing data and to the running application:
  // the same review as lint, shown where the migration is made.
  const findings = migration ? lintMigration(plan, diffOptions.renames) : [];
  const review = findings.length
    ? `\n\nReview before applying:\n${formatLintFindings(findings)}`
    : pretty
      ? ""
      : recorded;
  context.emit({
    json: migration
      ? {
          id: migration.id,
          directory: resolve(directory, migration.id),
          metadataDirectory: resolve(directory, "meta"),
          up: migration.up,
          down: migration.down,
          findings,
        }
      : { id: null, changed: false },
    pretty: () =>
      migration
        ? `${formatCreated(directory, files, color)}${review}`
        : "No schema changes.",
    // Without a terminal too: where the migration is, and what was written.
    plain: () =>
      migration
        ? `Generated ${migration.id}\n${files.map((file) => `  ${shownPath(directory, file)}`).join("\n")}${review}`
        : "No schema changes.",
  });
};

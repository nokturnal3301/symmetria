import { lstat, mkdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve } from "node:path";
import { pullSchema } from "../../introspection";
import { commentText } from "../../migrations/snapshot";
import {
  databaseUrlOf,
  loadProject,
  withDatabase,
  type CliContext,
} from "../context";
import { formatCreated, formatPullWarnings } from "../ui/format";
import { terminalText } from "../ui/style";

/** Where pull writes without a file name: the path init reads its schema module from. */
const DEFAULT_FILE = "src/database/schema.ts";

/**
 * Why pull without a file name stops at a file that exists, with or without
 * --force: at that path it is as likely the schema the application is
 * written against as an earlier pull, and releases before the default moved
 * there wrote `./schema.ts`, so a script's `pull --force` never meant it.
 */
const defaultFileExists = (): Error =>
  new Error(
    `symmetria: ${DEFAULT_FILE} exists, and pull without a file name never replaces a file, with --force or without. To replace it, name it: "symmetria pull ${DEFAULT_FILE} --force". To keep it, pull into another file: "symmetria pull pulled-schema.ts"`,
  );

/**
 * Why no file can be written at the path, whatever the database holds: the
 * path is a directory, or one of its directories is a file (`src` in a
 * project that has a file of that name). Found before the database is read,
 * with what to do; undefined when nothing stands in the way.
 */
const unwritable = async (
  path: string,
  name: string | undefined,
): Promise<string | undefined> => {
  const byDefault =
    name === undefined
      ? `pull writes ${DEFAULT_FILE} when no file is named, and `
      : "";
  const another = `Name ${name === undefined ? "the" : "another"} file to write: "symmetria pull schema.ts"`;

  if ((await stat(path).catch(() => undefined))?.isDirectory()) {
    return `symmetria: ${byDefault ? `${byDefault}that path` : name} is a directory. ${another}`;
  }

  // The nearest directory that exists decides: a file there holds no file.
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const found = await stat(parent).catch(() => undefined);

    if (found || dirname(parent) === parent) {
      return found && !found.isDirectory()
        ? `symmetria: ${byDefault || `${name} cannot be written: `}${relative(process.cwd(), parent) || parent} is a file, not a directory. ${another}`
        : undefined;
    }
  }
};

/**
 * `pull [file]`: introspect the configured database and write a schema module.
 * The connection comes from --database-url, the config (when it loads) or DATABASE_URL.
 */
export const pull = async (
  context: CliContext,
  name: string | undefined,
): Promise<void> => {
  const { values, color } = context;
  // The path init reads its schema module from, so `pull` then `init` is one project.
  const path = resolve(name ?? DEFAULT_FILE);

  // Before the database is read: nothing it holds changes the answer.
  const problem = await unwritable(path, name);

  if (problem !== undefined) {
    throw new Error(problem);
  }

  if (name === undefined && (await lstat(path).catch(() => undefined))) {
    throw defaultFileExists();
  }

  const explicit = values["database-url"] ?? process.env.DATABASE_URL;
  const project = await loadProject(context).catch((error: unknown) => {
    // A config that imports the schema module being generated cannot load yet.
    if (!explicit) {
      throw error;
    }

    return undefined;
  });
  const database = project ?? databaseUrlOf(values, {});
  const { metadataSchema, metadataTable } = project?.config ?? {};
  // Only the tables the config and flags name: Prisma's history table, which
  // other commands leave out on their own, stays listed for review here.
  const ignoreTables = [
    ...new Set([
      ...(project?.config.ignoreTables ?? []),
      ...(values["ignore-table"] ?? []),
    ]),
  ];
  const result = await withDatabase(database, (driver, signal) =>
    context.progress("Reading the database", async () => {
      const pulled = await pullSchema({
        execute: driver.execute,
        ...(metadataSchema ? { metadataSchema } : {}),
        ...(metadataTable ? { metadataTable } : {}),
        ...(ignoreTables.length ? { ignoreTables } : {}),
      });
      // Ctrl-C while reading: write no file.
      signal.throwIfAborted();

      return pulled;
    }),
  );

  await mkdir(dirname(path), { recursive: true });

  try {
    // Only a file that was named is replaced.
    await writeFile(path, result.source, {
      flag: values.force && name !== undefined ? "w" : "wx",
    });
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "EEXIST"
    ) {
      throw name === undefined
        ? defaultFileExists()
        : new Error(`symmetria: ${path} exists; use --force to overwrite it`);
    }

    throw error;
  }

  const summary = `${result.tables.length} ${result.tables.length === 1 ? "table" : "tables"} from schema "${result.schemaName}"`;
  // What the module's `unmanaged` export holds and where it goes: until the
  // config passes it on, drift and adopt report these objects as differences.
  const several = result.unmanaged.length !== 1;
  const unmanaged = result.unmanaged.length
    ? [
        `Unmanaged (${result.unmanaged.length})`,
        `  ${result.unmanaged.length} ${several ? "objects" : "object"} of the database cannot be declared (see the review) and ${several ? "are" : "is"} listed in the module's \`unmanaged\` export.`,
        `  Pass it to the migration config, and drift, adopt and repair leave ${several ? "them" : "it"} as the database has ${several ? "them" : "it"}:`,
        "    defineMigrationConfig({ schema: appSchema, unmanaged, … })",
        `  Migrations do not create ${several ? "these objects" : "this object"}: add ${several ? "them" : "it"} in a migration with custom SQL (generate --empty) if a new database needs ${several ? "them" : "it"}.`,
      ]
    : [];
  context.emit({
    json: {
      path,
      schema: result.schemaName,
      tables: result.tables,
      enumerations: result.enumerations,
      warnings: result.warnings,
      unmanaged: result.unmanaged,
    },
    indent: 2,
    pretty: () =>
      `${formatCreated(dirname(path), [basename(path)], color)}  ${context.style(summary, "muted")}\n\n${formatPullWarnings(result.warnings, color)}${
        unmanaged.length
          ? `\n  ${context.style(unmanaged[0]!, "strong")}\n${unmanaged
              .slice(1)
              .map((line) => `  ${terminalText(line)}`)
              .join("\n")}\n`
          : ""
      }`,
    plain: () =>
      [
        "Created",
        `  ${path}`,
        `  ${summary}`,
        "",
        ...(result.warnings.length
          ? [
              `Review (${result.warnings.length})`,
              ...result.warnings.flatMap((warning) => [
                `  [${warning.code}] ${commentText(warning.message)}`,
                ...(warning.fix ? [`    fix: ${warning.fix}`] : []),
              ]),
            ]
          : ["Nothing needs review; the schema matches the database."]),
        ...(unmanaged.length ? ["", ...unmanaged] : []),
      ].join("\n"),
  });
};

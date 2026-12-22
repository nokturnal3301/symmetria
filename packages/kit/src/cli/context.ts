/** Everything a command needs: terminal mode, output, the project configuration and a database driver. */
import { existsSync, realpathSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import * as nodeModule from "node:module";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { postgres, type PostgresDriver } from "symmetria/driver";
import { sqlState, type SchemaSnapshot } from "symmetria";
import type { MigrationConfig } from "../migrations/config";
import type { MigratorOptions } from "../migrations/runner";
import { serverAddress } from "../migrations/verify";
import { unmanagedObjects } from "../migrations/unmanaged";
import { declaredVisible } from "../migrations/row-security";
import {
  credentialsSpilled,
  parseAsDriver,
  parsePostgresUrl,
  SPILLED_ADVICE,
  trimUrl,
} from "../connection-url";
import { interruptible, type Interruptible } from "./signals";
import { supportsColor, terminalText, theme } from "./ui/style";
import { choose, withSpinner } from "./ui/terminal";
import type { CliValues } from "./options";

export type Output = (message: string) => void;

export type CliContext = {
  readonly values: CliValues;
  readonly output: Output;
  /** A terminal that can show formatted output and animations. */
  readonly pretty: boolean;
  /** A terminal that can also ask questions and open screens. */
  readonly interactive: boolean;
  readonly color: boolean;
  readonly style: ReturnType<typeof theme>["style"];
  readonly progress: <Result>(
    label: string,
    operation: () => Promise<Result>,
  ) => Promise<Result>;
  readonly select: (
    question: string,
    choices: readonly string[],
  ) => Promise<number | undefined>;
  /** Prints one of three renderings: JSON when --json, the pretty form on a terminal, else plain text. */
  readonly emit: (rendering: Rendering) => void;
  /** Runs another command in this process, collecting its output (used by the dashboard). */
  readonly rerun: (argumentsList: string[], output: Output) => Promise<void>;
};

type Rendering = {
  readonly json: unknown;
  readonly indent?: number;
  readonly replacer?: (name: string, value: unknown) => unknown;
  readonly pretty?: () => string;
  readonly plain: () => string;
};

export const createContext = (
  values: CliValues,
  output: Output,
  rerun: CliContext["rerun"],
): CliContext => {
  const pretty = !!process.stdout.isTTY && process.env.TERM !== "dumb";
  const interactive =
    !!process.stdin.isTTY &&
    pretty &&
    !values["no-interactive"] &&
    !values.json &&
    !values.sql;
  const color =
    supportsColor() && !values["no-color"] && !values.json && !values.sql;
  const { style } = theme(color);

  return {
    values,
    output,
    pretty,
    interactive,
    color,
    style,
    progress: (label, operation) =>
      withSpinner(label, operation, {
        enabled: pretty && !values.json && !values.sql,
        color,
        animation: !values["no-animation"],
      }),
    select: (question, choices) => choose(question, choices, { color }),
    emit: (rendering) => {
      output(
        values.json
          ? JSON.stringify(rendering.json, rendering.replacer, rendering.indent)
          : pretty && rendering.pretty
            ? rendering.pretty()
            : pretty
              ? // Plain text has no colours of the CLI: on a terminal every
                // escape sequence in it came with a name from the database.
                terminalText(rendering.plain())
              : rendering.plain(),
      );
    },
    rerun,
  };
};

/** The migration project a command works on: config module, directories and connection settings. */
export type Project = {
  readonly configPath: string;
  readonly present: boolean;
  readonly config: MigrationConfig;
  readonly directory: string;
  /** The migrations directory does not exist (not yet, in a new project). */
  readonly directoryMissing: boolean;
  readonly databaseUrl: string | undefined;
  /** Where databaseUrl came from, for messages (never the value). */
  readonly databaseUrlSource?: string;
  /** How long a connection to the database may take to open; 0 sets no limit. */
  readonly connectTimeoutMs: number;
  /** Where runnerOptions.verificationDatabaseUrl came from, for messages. */
  readonly verificationUrlSource?: string;
  readonly runnerOptions: Omit<MigratorOptions, "driver" | "signal">;
  /** The declared schema as a snapshot, when the config has one. */
  readonly snapshot: () => SchemaSnapshot | undefined;
  /**
   * SQL names of the tables the config's schema declares with
   * `rowSecurity: false`: the database must not hide their rows.
   */
  readonly rowsVisible: () => string[];
};

/** What a command needs to reach the database. */
export type DatabaseAccess = Pick<
  Project,
  "databaseUrl" | "databaseUrlSource" | "connectTimeoutMs"
>;

const TIMEOUT_FLAGS = [
  ["advisoryLockTimeoutMs", "advisory-lock-timeout"],
  ["lockTimeoutMs", "lock-timeout"],
  ["statementTimeoutMs", "statement-timeout"],
] as const;

/**
 * How long the CLI waits for the database to accept a connection, unless
 * --connect-timeout says otherwise. Without a limit a host that drops packets
 * holds a command for as long as the operating system keeps trying.
 */
const DEFAULT_CONNECT_TIMEOUT_MS = 30000;

/**
 * A timeout flag's value: whole milliseconds in decimal digits. Number() would
 * also read "1e3", "0x10" and "" (as 0, which disables the timeout).
 */
const flagMilliseconds = (flag: string, given: string): number => {
  const value = /^\d+$/.test(given.trim()) ? Number(given) : Number.NaN;

  if (!Number.isSafeInteger(value) || value > 2147483647) {
    throw new Error(
      `symmetria: invalid --${flag} ${JSON.stringify(given)}: expected whole milliseconds from 0 to 2147483647`,
    );
  }

  return value;
};

const RESOLVE_EXTENSIONS = [
  ".ts",
  ".mts",
  ".js",
  ".mjs",
  "/index.ts",
  "/index.js",
];
const RELATIVE_SPECIFIER = /^(\.\.?\/|\/|file:)/;
const KNOWN_EXTENSION = /\.[cm]?[jt]sx?$|\.json$/;
let hooksRegistered = false;

/** A JavaScript extension, as TypeScript has it written for a file that is TypeScript: `./schema.js` for schema.ts. */
const COMPILED_EXTENSION = /\.([cm]?)js(x?)$/;
/** A TypeScript file, as a path or a file URL. */
const TYPESCRIPT_FILE = /\.[cm]?tsx?(?:[?#]|$)/;

/**
 * The TypeScript files a relative import with a JavaScript extension stands
 * for when it is written in a TypeScript file: `./schema.js` is schema.ts
 * (or schema.tsx), `./x.mjs` is x.mts, `./x.cjs` is x.cts. That is how
 * TypeScript reads the import when it type-checks it, and how the loader
 * reads it: the TypeScript file wins over a `.js` file beside it, which is
 * its compiled copy and may be older. `importer` is the importing file, as a
 * path or a file URL. Nothing for an import written in a JavaScript file or
 * in a file under node_modules, for a package, and for another extension:
 * those resolve as the runtime resolves them.
 */
export const typescriptSiblings = (
  specifier: string,
  importer: string | undefined,
): string[] => {
  const compiled = COMPILED_EXTENSION.exec(specifier);

  return !compiled ||
    importer === undefined ||
    !TYPESCRIPT_FILE.test(importer) ||
    /[\\/]node_modules[\\/]/.test(importer) ||
    !/^\.\.?\//.test(specifier)
    ? []
    : (compiled[1] || compiled[2] ? ["ts"] : ["ts", "tsx"]).map(
        (extension) =>
          `${specifier.slice(0, compiled.index)}.${compiled[1]}${extension}${extension === "ts" ? compiled[2] : ""}`,
      );
};

/**
 * What to try for a relative specifier Node did not find, in order: the
 * extensions and index files an extensionless one may mean. Nothing for
 * another kind of specifier.
 */
export const fallbackSpecifiers = (specifier: string): string[] =>
  !RELATIVE_SPECIFIER.test(specifier) || KNOWN_EXTENSION.test(specifier)
    ? []
    : RESOLVE_EXTENSIONS.map((extension) => `${specifier}${extension}`);

/**
 * How the config and the modules it imports are resolved, the same under
 * both runtimes. A JavaScript name written in a TypeScript file is the
 * TypeScript file when there is one (typescriptSiblings); Node, which
 * resolves `./src/schema` only with an extension, also gets the fallbacks of
 * fallbackSpecifiers. Bun resolves an extensionless specifier natively, and
 * would load schema.js when both files exist: a runtime plugin gives it the
 * first rule.
 */
const registerExtensionHooks = (): void => {
  if (hooksRegistered) {
    return;
  }

  hooksRegistered = true;

  const bun = (
    globalThis as {
      Bun?: {
        plugin?: (plugin: {
          name: string;
          setup: (build: {
            onResolve: (
              options: { filter: RegExp },
              callback: (args: {
                path: string;
                importer: string;
              }) => { path: string } | undefined,
            ) => void;
          }) => void;
        }) => unknown;
      };
    }
  ).Bun;

  if (typeof bun?.plugin === "function") {
    bun.plugin({
      name: "symmetria-typescript-first",
      setup(build) {
        build.onResolve({ filter: COMPILED_EXTENSION }, (args) => {
          for (const candidate of typescriptSiblings(
            args.path,
            args.importer,
          )) {
            const path = resolve(dirname(args.importer), candidate);

            if (existsSync(path)) {
              return { path };
            }
          }

          return undefined;
        });
      },
    });
  }

  // Bun has no registerHooks.
  const registerHooks = (
    nodeModule as { registerHooks?: typeof nodeModule.registerHooks }
  ).registerHooks;

  if (typeof registerHooks !== "function") {
    return;
  }

  registerHooks({
    resolve(specifier, context, nextResolve) {
      for (const candidate of typescriptSiblings(
        specifier,
        context.parentURL,
      )) {
        // Node cannot load a .tsx file: the .js beside it keeps loading.
        if (candidate.endsWith(".tsx")) {
          continue;
        }

        try {
          return nextResolve(candidate, context);
        } catch {
          // No such file: the specifier as it is written.
        }
      }

      try {
        return nextResolve(specifier, context);
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;

        if (
          code !== "ERR_MODULE_NOT_FOUND" &&
          code !== "ERR_UNSUPPORTED_DIR_IMPORT"
        ) {
          throw error;
        }

        for (const candidate of fallbackSpecifiers(specifier)) {
          try {
            return nextResolve(candidate, context);
          } catch {
            // try the next candidate
          }
        }

        throw error;
      }
    },
  });
};

/** node-postgres's own form for a socket directory: `socket:/dir?db=name`. */
const SOCKET_URL = /^socket:\//i;

/**
 * A PostgreSQL URL checked when a driver is opened, not when the config
 * loads (commands without a database ignore it). node-postgres resolves any
 * text against `postgres://base`, so a typo would surface as a DNS error for
 * the host "base", and it ignores the scheme of an absolute URL: text with
 * the `postgres://` forgotten (`host:5432/app`, `user:password@host/app`)
 * would leave it without a host, and it would connect to localhost, the
 * wrong server. This check refuses both and what node-postgres cannot parse,
 * and accepts the forms it reads: a URL with the scheme `postgres://` or
 * `postgresql://`, also without a host (`postgres:///app?host=/var/run/…`,
 * `postgres://user:password@/app?host=/cloudsql/…`), and a socket directory
 * (`/var/run/postgresql`, `socket:/var/run/postgresql?db=app`). White space
 * around the text is dropped, as a line break after an environment
 * variable's value. A URL with an `@` after its host is refused: its
 * password holds a character that ended the host early, so the driver would
 * go to a host named like the user. The message names where the value came
 * from, never the value (it can hold a password).
 */
export const checkedUrl = (url: string, source: string): string => {
  // A config can hold anything where the URL belongs.
  if (typeof url !== "string") {
    throw new Error(
      `symmetria: invalid database URL in ${source}: expected a string such as postgres://user:password@host:5432/database`,
    );
  }

  const text = trimUrl(url);

  // A socket directory. Two slashes begin a URL that lost its `postgres:`.
  if (/^\/(?!\/)/.test(text)) {
    return text;
  }

  const parsed = SOCKET_URL.test(text)
    ? parseAsDriver(text)
    : parsePostgresUrl(text);

  if (!parsed) {
    throw new Error(
      `symmetria: invalid database URL in ${source}: expected postgres://user:password@host:5432/database`,
    );
  }

  if (!SOCKET_URL.test(text) && credentialsSpilled(parsed)) {
    throw new Error(
      `symmetria: invalid database URL in ${source}: ${SPILLED_ADVICE}`,
    );
  }

  return text;
};

/**
 * The parts of a database URL for display, or undefined for a socket
 * directory, a URL without a host and text that is no PostgreSQL URL: a
 * parser would read `user:password@host/app` as a path and show the password
 * with it, as it would the rest of a password that ended the host early.
 */
export const displayedUrl = (url: unknown): URL | undefined => {
  const parsed =
    typeof url === "string" ? parsePostgresUrl(trimUrl(url)) : undefined;

  return parsed && !parsed.hostless && !credentialsSpilled(parsed)
    ? parsed.url
    : undefined;
};

/**
 * The database URL and its source (--database-url, then the config, then
 * DATABASE_URL), and how long a connection to it may take to open.
 */
export const databaseUrlOf = (
  values: CliValues,
  config: MigrationConfig,
): DatabaseAccess => ({
  ...(values["database-url"] !== undefined
    ? {
        databaseUrl: values["database-url"],
        databaseUrlSource: "--database-url",
      }
    : config.databaseUrl !== undefined && config.databaseUrl !== null
      ? {
          databaseUrl: config.databaseUrl,
          databaseUrlSource: "databaseUrl in the config",
        }
      : {
          databaseUrl: process.env.DATABASE_URL,
          databaseUrlSource: "DATABASE_URL",
        }),
  connectTimeoutMs:
    values["connect-timeout"] === undefined
      ? DEFAULT_CONNECT_TIMEOUT_MS
      : flagMilliseconds("connect-timeout", values["connect-timeout"]),
});

/** The verification server's URL, checked like the database URL; undefined when none is set. */
export const verificationUrl = (
  project: Pick<Project, "runnerOptions" | "verificationUrlSource">,
): string | undefined => {
  const url = project.runnerOptions.verificationDatabaseUrl;

  return url
    ? checkedUrl(url, project.verificationUrlSource ?? "the verification URL")
    : undefined;
};

/** What node-postgres reports when a new connection did not open within `connectionTimeoutMillis`. */
const CONNECT_TIMEOUT = "Connection terminated due to connection timeout";

/**
 * A driver for the project's database (its URL is set), after the URL check.
 * Every connection it opens, also the ones a migration opens to cancel a
 * statement or to record a failure, must be accepted within the connection
 * timeout; an open connection is not limited, so a slow statement on a
 * server that answers is never cut short. `onConnect` hears of each
 * connection that opens.
 */
export const databaseDriver = (
  project: DatabaseAccess,
  onConnect?: () => void,
): PostgresDriver => {
  const url = checkedUrl(
    project.databaseUrl!,
    project.databaseUrlSource ?? "the database URL",
  );
  const limit = project.connectTimeoutMs;
  const driver = postgres({
    url,
    ...(limit ? { connectionTimeoutMillis: limit } : {}),
    ...(onConnect ? { onConnect } : {}),
  });

  if (!limit) {
    return driver;
  }

  // The driver's own error names neither the server nor the limit. The
  // replacement stays a connection failure for code that tells those from
  // statement errors (ETIMEDOUT is what the operating system reports when
  // its own, longer limit ends the attempt).
  const unanswered = (error: unknown): never => {
    throw error instanceof Error && error.message === CONNECT_TIMEOUT
      ? Object.assign(
          new Error(
            `symmetria: no connection to the database: ${serverAddress(url) ?? "the database server"} did not answer within ${limit}ms (--connect-timeout <ms> sets the limit; 0 waits as long as the operating system does)`,
          ),
          { code: "ETIMEDOUT" },
        )
      : error;
  };

  return {
    ...driver,
    execute: ((query) =>
      driver.execute(query).catch(unanswered)) as PostgresDriver["execute"],
    transaction: (callback, options) =>
      driver.transaction(callback, options).catch(unanswered),
    session: (callback) => driver.session(callback).catch(unanswered),
  };
};

/** The directory of the package this file belongs to: the nearest one above it with a package.json. */
const ownPackage = (): string | undefined => {
  let directory = dirname(fileURLToPath(import.meta.url));

  while (!existsSync(resolve(directory, "package.json"))) {
    const parent = dirname(directory);

    if (parent === directory) {
      return undefined;
    }

    directory = parent;
  }

  return directory;
};

/** A file of a stack frame, or of the line that opens a syntax error: a path or a file: URL, with its line and column. */
const FRAME =
  /^\s*(?:at (?:.*? \()?)?((?:file:\/\/)?(?:\/|[A-Za-z]:[\\/])[^\n]*?):(\d+)(?::(\d+))?\)?\s*$/;

/** `file:line:column` of what a bundler reports about a module it could not read (Bun's BuildMessage). */
const reportedPosition = (error: unknown): string | undefined => {
  const position = (error as { position?: unknown } | null)?.position as
    | { file?: unknown; line?: unknown; column?: unknown }
    | null
    | undefined;

  return position && typeof position.file === "string" && position.file
    ? `${position.file}${typeof position.line === "number" ? `:${position.line}${typeof position.column === "number" ? `:${position.column}` : ""}` : ""}`
    : undefined;
};

/**
 * Where the config, or a module it imports, failed to load, as
 * `file:line:column`: the position a syntax error was reported at, or else
 * the first line of the stack in the project's own code. Lines of the
 * runtime and of dependencies (`node_modules`, `node:` internals) and of
 * this command are passed over, and a line in the config's directory comes
 * before one outside it, so an error thrown inside `table()` or `schema()`
 * names the declaration that made the call. Undefined when the error names
 * no such place.
 */
export const loadErrorLocation = (
  error: unknown,
  configPath: string,
): string | undefined => {
  const reported = reportedPosition(error);

  if (reported) {
    return reported;
  }

  const stack = (error as { stack?: unknown } | null)?.stack;

  // A module that was not found: the message names the file that imports it.
  if (
    typeof stack !== "string" ||
    (error as { code?: unknown } | null)?.code === "ERR_MODULE_NOT_FOUND"
  ) {
    return undefined;
  }

  const own = ownPackage();
  const project = dirname(configPath);
  const roots = [project];

  try {
    // A stack names real paths; the config may have been reached by a link.
    roots.push(realpathSync(project));
  } catch {
    // The directory was just read from; without it the given path is compared.
  }

  let outside: string | undefined;

  for (const line of stack.split("\n")) {
    const frame = FRAME.exec(line);

    if (!frame) {
      continue;
    }

    let file = frame[1]!;

    if (file.startsWith("file://")) {
      try {
        file = fileURLToPath(file);
      } catch {
        continue;
      }
    }

    if (
      /[\\/]node_modules[\\/]/.test(file) ||
      (own !== undefined && file.startsWith(`${own}${sep}`))
    ) {
      continue;
    }

    const location = `${file}:${frame[2]}${frame[3] ? `:${frame[3]}` : ""}`;

    if (roots.some((root) => file.startsWith(`${root}${sep}`))) {
      return location;
    }

    outside ??= location;
  }

  return outside;
};

/**
 * The error of a config that did not load, with the file and line it came
 * from. An error of the runtime (`symmetria: …`, thrown while a table or the
 * schema is declared) keeps its message; any other one (a name that is not
 * imported, a syntax error, a module that is not found) is said to be the
 * config's, which its own message does not say. Several syntax errors of one
 * module are listed, each with its place.
 */
export const configLoadError = (error: unknown, configPath: string): Error => {
  const messageOf = (value: unknown): string =>
    typeof (value as { message?: unknown } | null)?.message === "string"
      ? (value as { message: string }).message
      : String(value);
  const message = messageOf(error);
  const several = (error as { errors?: unknown } | null)?.errors;
  const places = Array.isArray(several)
    ? several.flatMap((entry) => {
        const place = reportedPosition(entry);

        return place ? [`  at ${place}: ${messageOf(entry)}`] : [];
      })
    : [];
  const location = loadErrorLocation(error, configPath);
  const where = places.length
    ? `\n${places.join("\n")}`
    : location
      ? `\n  at ${location}`
      : "";

  return new Error(
    message.startsWith("symmetria: ")
      ? `${message}${where}${where ? ` (loading the config ${configPath})` : ""}`
      : `symmetria: cannot load the config ${configPath}: ${message}${where}`,
    { cause: error },
  );
};

export const loadProject = async (context: CliContext): Promise<Project> => {
  const { values } = context;
  const configPath = resolve(values.config ?? "symmetria.config.ts");
  const present = await access(configPath).then(
    () => true,
    (error: unknown) => {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT" &&
        !values.config
      ) {
        return false;
      }

      throw error;
    },
  );
  let config: MigrationConfig = {};

  if (present) {
    registerExtensionHooks();
    const module = await context.progress("Loading schema", () =>
      import(pathToFileURL(configPath).href).catch((error: unknown) => {
        throw configLoadError(error, configPath);
      }),
    );

    const exported: unknown = module.default;
    // A Promise or an array is an object too, and would read as a config
    // without a single setting.
    const found =
      exported === undefined
        ? "has no default export"
        : exported === null || typeof exported !== "object"
          ? `exports ${exported === null ? "null" : `a ${typeof exported}`}`
          : Array.isArray(exported)
            ? "exports an array"
            : typeof (exported as { then?: unknown }).then === "function"
              ? "exports a Promise, which is not awaited"
              : undefined;

    if (found) {
      throw new Error(
        `symmetria: ${configPath} must default-export a migration configuration object, as in "export default defineMigrationConfig({ schema, directory })"; it ${found}`,
      );
    }

    config = exported as MigrationConfig;
  }

  // null and undefined both leave the default in place.
  if (
    config.directory !== undefined &&
    config.directory !== null &&
    typeof config.directory !== "string"
  ) {
    throw new Error(
      'symmetria: invalid directory in the config: expected a path such as "./migrations"',
    );
  }

  const directory = values.dir
    ? resolve(values.dir)
    : resolve(
        present ? dirname(configPath) : process.cwd(),
        config.directory ?? "migrations",
      );
  const directoryMissing = await access(directory).then(
    () => false,
    (error: unknown) =>
      !!error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT",
  );
  const { databaseUrl, databaseUrlSource, connectTimeoutMs } = databaseUrlOf(
    values,
    config,
  );
  const timeouts = Object.fromEntries(
    TIMEOUT_FLAGS.flatMap(([key, flag]) => {
      const given = values[flag];
      const value =
        given === undefined ? config[key] : flagMilliseconds(flag, given);

      if (value === undefined) {
        return [];
      }

      if (!Number.isSafeInteger(value) || value < 0 || value > 2147483647) {
        throw new Error(
          `symmetria: invalid ${key} in the config: expected whole milliseconds from 0 to 2147483647`,
        );
      }

      return [[key, value]];
    }),
  );
  const verificationDatabaseUrl =
    values["verify-url"] ?? config.verificationDatabaseUrl;

  if (
    config.ignoreTables !== undefined &&
    (!Array.isArray(config.ignoreTables) ||
      config.ignoreTables.some((name) => typeof name !== "string"))
  ) {
    throw new Error(
      "symmetria: invalid ignoreTables in the config: expected an array of table names",
    );
  }

  // Prisma's history table is never part of an application schema, and adopt
  // must work while it still exists; declared tables are compared regardless.
  const ignoreTables = [
    ...new Set([
      "_prisma_migrations",
      ...(config.ignoreTables ?? []),
      ...(values["ignore-table"] ?? []),
    ]),
  ];

  return {
    configPath,
    present,
    config,
    directory,
    directoryMissing,
    databaseUrl,
    ...(databaseUrlSource ? { databaseUrlSource } : {}),
    connectTimeoutMs,
    verificationUrlSource:
      values["verify-url"] === undefined
        ? "verificationDatabaseUrl in the config"
        : "--verify-url",
    runnerOptions: {
      directory,
      ...(config.metadataSchema
        ? { metadataSchema: config.metadataSchema }
        : {}),
      ...(config.metadataTable ? { metadataTable: config.metadataTable } : {}),
      ...(verificationDatabaseUrl ? { verificationDatabaseUrl } : {}),
      ...(connectTimeoutMs ? { connectionTimeoutMs: connectTimeoutMs } : {}),
      ignoreTables,
      ...(config.unmanaged === undefined || config.unmanaged === null
        ? {}
        : {
            unmanaged: unmanagedObjects(
              config.unmanaged,
              "unmanaged in the config",
            ),
          }),
      ...timeouts,
      ...(config.onEvent ? { onEvent: config.onEvent } : {}),
    },
    snapshot: () => {
      const source: unknown = config.schema;

      if (source === undefined || source === null) {
        return undefined;
      }

      const declared = source as {
        $snapshot?: unknown;
        tables?: unknown;
      };

      if (
        typeof source === "object" &&
        typeof declared.$snapshot === "function"
      ) {
        return (source as { $snapshot: () => SchemaSnapshot }).$snapshot();
      }

      // Anything else must be the snapshot itself.
      if (typeof source !== "object" || !Array.isArray(declared.tables)) {
        throw new Error(
          "symmetria: invalid schema in the config: expected a schema() value, or the snapshot its $snapshot() returns",
        );
      }

      return source as SchemaSnapshot;
    },
    rowsVisible: () => declaredVisible(config.schema),
  };
};

/**
 * What a command that reads the migration files says about a directory that
 * does not exist. A directory named with --dir, or the default one when no
 * config file was found either, is a wrong path: the command fails instead of
 * reporting an empty chain as success. Under a config file it is a project
 * before its first `generate`, and the returned note says so.
 */
export const missingDirectoryNote = (
  project: Project,
  values: CliValues,
): string | undefined => {
  if (!project.directoryMissing) {
    return undefined;
  }

  if (values.dir) {
    throw new Error(
      `symmetria: the migrations directory ${project.directory} (--dir) does not exist`,
    );
  }

  if (!project.present) {
    throw new Error(
      `symmetria: no config file was found in the current directory (looked for ${project.configPath}), and there is no migrations directory at ${project.directory} either; run the command in the project's directory, or pass --config <file> or --dir <directory>`,
    );
  }

  return `No migrations yet: the migrations directory ${project.directory} does not exist. "symmetria generate <name>" creates the first migration.`;
};

/**
 * The JSON in a file named by a flag. A file that cannot be read or parsed is
 * reported with the flag and the path, which JSON.parse's own message lacks.
 */
export const readJSONFile = async (
  flag: string,
  file: string,
): Promise<unknown> => {
  const path = resolve(file);
  const reason = (error: unknown) =>
    error instanceof Error ? error.message : String(error);
  let text: string;

  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new Error(
      `symmetria: cannot read the --${flag} file ${path} (${reason(error)})`,
      { cause: error },
    );
  }

  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(
      `symmetria: the --${flag} file ${path} is not valid JSON (${reason(error)})`,
      { cause: error },
    );
  }
};

/**
 * Opens a driver for the configured database (after the URL check), turns
 * Ctrl-C and SIGTERM into a cancellation signal (see withCancellation), and
 * closes the driver. After a failure it waits at most CLOSE_GRACE_MS for the
 * close, so the error is reported at once (see leftClosing).
 */
export const withDatabase = async <Result>(
  project: DatabaseAccess,
  operation: (driver: PostgresDriver, signal: AbortSignal) => Promise<Result>,
): Promise<Result> => {
  if (!project.databaseUrl) {
    throw new Error(
      "symmetria: no database: set databaseUrl in the config, DATABASE_URL or --database-url",
    );
  }

  // Whether a connection was made: until then a cancellation leaves no
  // statement behind on the server.
  let connected = false;
  const driver = databaseDriver(project, () => {
    connected = true;
  });

  const reached = <Result>(work: Promise<Result>): Promise<Result> => {
    work.then(
      () => {
        connected = true;
      },
      (error: unknown) => {
        connected ||= sqlState(error) !== undefined;
      },
    );

    return work;
  };

  const tracked: PostgresDriver = {
    ...driver,
    execute: ((query) =>
      reached(driver.execute(query))) as PostgresDriver["execute"],
    transaction: (callback, options) =>
      driver.transaction((inside) => {
        connected = true;

        return callback(inside);
      }, options),
    session: (callback) =>
      driver.session((inside) => {
        connected = true;

        return callback(inside);
      }),
  };

  let failed = false;

  try {
    return await withCancellation((signal) => operation(tracked, signal), {
      unfinished: () =>
        connected
          ? "the database confirmed the cancellation; the statement can run until PostgreSQL notices the closed connection"
          : "a connection to the database was made; nothing was sent",
      // Nothing reached the server yet: no statement or lock to wait for.
      waits: () => connected,
    });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    const closing = driver.close();

    if (!failed) {
      await closing;
    } else {
      // A failed or interrupted command reports at once. Work it gave up
      // on, such as a journal write whose new connection a server that
      // does not answer keeps waiting (until the connection timeout, or
      // for good without one), would hold the close: the process leaves
      // without it once it has reported.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const closed = await Promise.race([
        closing.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), CLOSE_GRACE_MS);
        }),
      ]).finally(() => clearTimeout(timer));

      if (!closed) {
        closingLeft = true;
        closing.catch(() => {});
      }
    }
  }
};

/** How long a failed command waits for its driver to close before it reports. */
const CLOSE_GRACE_MS = 500;
let closingLeft = false;

/**
 * Whether a failed command left its driver closing: the process then exits
 * once its output is written, instead of waiting for the work that holds it.
 */
export const leftClosing = (): boolean => closingLeft;

/**
 * Runs database work that Ctrl-C and SIGTERM cancel: the signal aborts it, the
 * runner cancels the running statement and rolls back, and the process exits
 * with 130 or 143 once this returns (or after a few seconds; see ./signals).
 */
export const withCancellation = async <Result>(
  operation: (signal: AbortSignal) => Promise<Result>,
  state: Pick<Interruptible, "unfinished" | "waits"> = {},
): Promise<Result> => {
  const cancellation = new AbortController();
  const unregister = interruptible({
    cancel: (reason) => cancellation.abort(reason),
    ...state,
  });

  try {
    return await operation(cancellation.signal);
  } finally {
    unregister();
  }
};

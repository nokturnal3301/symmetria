/** Command-line surface: help text, flag parsing and the rules that tie flags to commands. */
import { parseArgs } from "node:util";

export const help = `symmetria <command>

  init [directory]     Create modular tables, connection and migration config
  pull [file]          Write a schema module for an existing database (default: schema.ts)
  diff                 Compare schema code with the latest migration snapshot
  lint                 Review saved up.sql files and ungenerated schema changes
  inspect [table]      Inspect tables, columns, relations, indexes and checks
  graph [file]         Print Mermaid or write a .md, .mmd or interactive .html diagram
  advise [plan.json]   Suggest indexes from a PostgreSQL plan or live profiler
  profile              Observe live application requests and SQL timings
  generate <name>      Generate up.sql and down.sql, and update the snapshot
  discard [id]         Take back the latest migration while no database has applied it
  migrate              Apply pending migrations atomically
  status               Show applied and pending migrations
  rollback             Revert the latest migration
  squash <name>        Replace the migration chain with one baseline migration
  adopt                Record the local chain as applied after a squash or baseline
  drift                Compare the live database with the latest migration snapshot
  verify               Exercise installation, upgrade and rollback in disposable databases
  repair <id>          Resolve an incomplete migration after verifying its schema
  recover              Recover files left by a crashed generation process
  (no command)         Open the interactive dashboard in a terminal

  --config <file>       Config module (default: symmetria.config.ts)
  --dir <directory>     Override the migrations directory
  --database-url <url>  Override config/database environment URL
  --connect-timeout <ms>  How long the database may take to accept a connection (default: 30000; 0 disables)
  --profile-url <url>   Profiler endpoint (default: http://127.0.0.1:7331)
  --profile-token <t>   Profiler token (default: SYMMETRIA_PROFILE_TOKEN)
  --diff <file.json>    Explicit rename hints and USING conversions for generate
  --empty              Generate an empty, editable SQL migration
  --allow-destructive  Explicitly permit destructive generation
  --allow-custom-sql   squash: drop SQL that generate did not write (seeds, edits)
  --transaction <mode> batch (default), each, or none
  --pending            Lint only migrations pending in the configured database
  --online             generate/diff/lint: concurrent indexes and phased validation (transaction none)
  --plan               Show SQL and transaction groups without executing migrations
  --action <action>    repair: retry or complete, after manual data reconciliation
  --verify-url <url>   Administrative PostgreSQL URL for disposable verification databases
  --snapshot <file>    repair: meta/snapshot.json of the boundary to verify, instead of --verify-url
  --advisory-lock-timeout <ms>  Migration lock wait (default: 10000)
  --lock-timeout <ms>   DDL lock wait (default: 5000, none for concurrent index builds, drops and reindexes and VALIDATE in transaction none migrations; 0 disables)
  --statement-timeout <ms>  Statement duration (default: 600000, no default in transaction none migrations; 0 disables)
  --to <migration-id>   Apply up to a migration
  --ignore-table <name> pull/drift/adopt/repair/verify: leave an undeclared table out (repeatable)
  --steps <number>      Number of migrations to rollback (default: 1)
  --yes                rollback: run down.sql without asking (required without a terminal)
  --strict             Exit with code 1 when lint or drift report findings
  --force              pull/graph: overwrite the file; discard: without a database, or an edited up.sql
  --compact            graph: entities and relations without column lists
  --sql                Print executable SQL for diff
  --json               Machine-readable output
  --relations          Show the relation graph with inspect
  --no-color           Disable terminal colors
  --no-animation       Disable logo and loading animations
  --no-interactive     Disable dashboard, schema browser and rename questions
  --help, -h           Show this help
  --version, -v        Print the symmetria-kit version
`;

const COMMANDS = [
  "generate",
  "migrate",
  "status",
  "rollback",
  "init",
  "pull",
  "graph",
  "diff",
  "lint",
  "squash",
  "adopt",
  "drift",
  "inspect",
  "dashboard",
  "profile",
  "advise",
  "verify",
  "repair",
  "recover",
  "discard",
] as const;
export type Command = (typeof COMMANDS)[number];

/** Every flag; `--help`, the README and the reference list each one. */
export const FLAGS = {
  config: { type: "string" },
  dir: { type: "string" },
  "database-url": { type: "string" },
  "connect-timeout": { type: "string" },
  "profile-url": { type: "string" },
  "profile-token": { type: "string" },
  diff: { type: "string" },
  strict: { type: "boolean" },
  force: { type: "boolean" },
  compact: { type: "boolean" },
  empty: { type: "boolean" },
  "allow-destructive": { type: "boolean" },
  "allow-custom-sql": { type: "boolean" },
  "ignore-table": { type: "string", multiple: true },
  transaction: { type: "string" },
  pending: { type: "boolean" },
  online: { type: "boolean" },
  plan: { type: "boolean" },
  action: { type: "string" },
  "verify-url": { type: "string" },
  snapshot: { type: "string" },
  "advisory-lock-timeout": { type: "string" },
  "lock-timeout": { type: "string" },
  "statement-timeout": { type: "string" },
  to: { type: "string" },
  steps: { type: "string" },
  yes: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  sql: { type: "boolean" },
  json: { type: "boolean" },
  relations: { type: "boolean" },
  "no-color": { type: "boolean" },
  "no-animation": { type: "boolean" },
  "no-interactive": { type: "boolean" },
} as const;

export const parseCommandLine = (argumentsList: string[]) => {
  const parsed = parseArgs({
    args: argumentsList,
    allowPositionals: true,
    strict: true,
    options: FLAGS,
  });

  // An empty value is no value: `migrate --to ""` would apply every pending
  // migration, `--lock-timeout ""` read as 0 would disable the timeout.
  for (const [flag, value] of Object.entries(parsed.values)) {
    if (
      (typeof value === "string" && !value.trim()) ||
      (Array.isArray(value) && value.some((entry) => !entry.trim()))
    ) {
      throw new Error(`symmetria: --${flag} needs a value`);
    }
  }

  return parsed;
};

type CommandLine = ReturnType<typeof parseCommandLine>;
export type CliValues = CommandLine["values"];

/** Commands that take a second positional argument (a name or an ID). */
const NAMED: readonly Command[] = [
  "advise",
  "generate",
  "inspect",
  "init",
  "pull",
  "graph",
  "squash",
  "repair",
  "discard",
];

/** Flags that belong to specific commands, with the exact refusal wording. */
const SCOPED_FLAGS: readonly {
  readonly flags: readonly (keyof CliValues)[];
  readonly commands: readonly Command[];
  readonly message: string;
}[] = [
  {
    flags: ["allow-destructive", "transaction"],
    commands: ["generate"],
    message:
      "symmetria: --allow-destructive and --transaction are generate options",
  },
  {
    flags: ["online"],
    commands: ["generate", "diff", "lint"],
    message: "symmetria: --online is a generate/diff/lint option",
  },
  {
    flags: ["allow-custom-sql"],
    commands: ["squash"],
    message: "symmetria: --allow-custom-sql is a squash option",
  },
  {
    flags: ["ignore-table"],
    commands: ["pull", "drift", "adopt", "repair", "verify"],
    message:
      "symmetria: --ignore-table is a pull/drift/adopt/repair/verify option",
  },
  {
    flags: ["pending"],
    commands: ["lint"],
    message: "symmetria: --pending is a lint option",
  },
  {
    flags: ["plan"],
    commands: ["migrate", "rollback"],
    message: "symmetria: --plan is a migrate/rollback option",
  },
  {
    flags: ["action"],
    commands: ["repair"],
    message: "symmetria: --action is a repair option",
  },
  {
    flags: ["snapshot"],
    commands: ["repair"],
    message: "symmetria: --snapshot is a repair option",
  },
  {
    flags: ["strict"],
    commands: ["lint", "drift"],
    message: "symmetria: --strict is a lint/drift option",
  },
  {
    flags: ["diff"],
    commands: ["generate", "diff", "lint"],
    message:
      "symmetria: --diff is for generate/diff/lint; --empty is for generate",
  },
  {
    flags: ["empty"],
    commands: ["generate"],
    message:
      "symmetria: --diff is for generate/diff/lint; --empty is for generate",
  },
  {
    flags: ["sql"],
    commands: ["diff"],
    message: "symmetria: --sql is a diff option",
  },
  {
    flags: ["relations"],
    commands: ["inspect"],
    message: "symmetria: --relations is an inspect option",
  },
  {
    flags: ["to"],
    commands: ["migrate", "adopt"],
    message: "symmetria: --to is a migrate/adopt option",
  },
  {
    flags: ["steps"],
    commands: ["rollback"],
    message: "symmetria: --steps is a rollback option",
  },
  {
    flags: ["yes"],
    commands: ["rollback"],
    message: "symmetria: --yes is a rollback option",
  },
  {
    flags: ["force"],
    commands: ["pull", "graph", "discard"],
    message: "symmetria: --force is a pull/graph/discard option",
  },
  {
    flags: ["compact"],
    commands: ["graph"],
    message: "symmetria: --compact is a graph option",
  },
];

/** Resolves the command and its name, then rejects flags and arguments that do not fit it. */
export const resolveCommand = (
  { values, positionals }: CommandLine,
  interactive: boolean,
): { command: Command; name: string | undefined } => {
  const command = (positionals[0] ?? "dashboard") as Command;
  const name = positionals[1];

  if (!COMMANDS.includes(command)) {
    throw new Error(`symmetria: unknown command "${command}"`);
  }

  if (positionals.length > (NAMED.includes(command) ? 2 : 1)) {
    throw new Error("symmetria: unexpected positional arguments");
  }

  if (command === "generate" && !name && !interactive) {
    throw new Error("symmetria: generate requires a migration name");
  }

  if (command === "squash" && !name) {
    throw new Error("symmetria: squash requires a migration name");
  }

  for (const rule of SCOPED_FLAGS) {
    if (
      !rule.commands.includes(command) &&
      rule.flags.some((flag) => values[flag])
    ) {
      throw new Error(rule.message);
    }
  }

  if (
    values.transaction &&
    !["batch", "each", "none"].includes(values.transaction)
  ) {
    throw new Error("symmetria: --transaction must be batch, each, or none");
  }

  if (
    command === "repair" &&
    (!name || !["retry", "complete"].includes(values.action ?? ""))
  ) {
    throw new Error(
      "symmetria: repair requires an ID and --action retry|complete",
    );
  }

  if (values.sql && values.json) {
    throw new Error("symmetria: choose either --sql or --json");
  }

  return { command, name };
};

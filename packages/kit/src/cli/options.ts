/** Command-line surface: help text, flag parsing and the rules that tie flags to commands. */
import { parseArgs } from "node:util";

const COMMANDS = [
  "generate",
  "migrate",
  "status",
  "rollback",
  "init",
  "agents",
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
  rename: { type: "string", multiple: true },
  strict: { type: "boolean" },
  check: { type: "boolean" },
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
  ai: { type: "string", multiple: true },
  "no-ai": { type: "boolean" },
} as const;

type Flag = keyof typeof FLAGS;

/**
 * What the help says about each command: the arguments of its usage line, one
 * line of what it does and one example. The order is the order of the list.
 */
const COMMAND_HELP: Readonly<
  Record<
    Command,
    {
      readonly arguments?: string;
      readonly summary: string;
      readonly example: string;
    }
  >
> = {
  init: {
    arguments: "[directory]",
    summary:
      "Create modular tables, connection, migration config and rules for coding agents",
    example: "symmetria init",
  },
  agents: {
    arguments: "[directory]",
    summary:
      "Write or refresh the Symmetria rules in AGENTS.md and the project's other agent files",
    example: "symmetria agents --ai agents,claude",
  },
  pull: {
    arguments: "[file]",
    summary:
      "Write a schema module for an existing database (default: src/database/schema.ts, replaced only when you name it)",
    example: "symmetria pull --database-url postgres://localhost:5432/app",
  },
  diff: {
    summary: "Compare schema code with the latest migration snapshot",
    example: "symmetria diff --check",
  },
  lint: {
    summary: "Review saved up.sql files and ungenerated schema changes",
    example: "symmetria lint --strict",
  },
  inspect: {
    arguments: "[table]",
    summary: "Inspect tables, columns, relations, indexes and checks",
    example: "symmetria inspect users --relations",
  },
  graph: {
    arguments: "[file]",
    summary: "Print Mermaid or write a .md, .mmd or interactive .html diagram",
    example: "symmetria graph schema.html",
  },
  advise: {
    arguments: "[plan.json]",
    summary: "Suggest indexes from a PostgreSQL plan or live profiler",
    example: "symmetria advise plan.json",
  },
  profile: {
    summary: "Observe live application requests and SQL timings",
    example: "symmetria profile --profile-token <token>",
  },
  generate: {
    arguments: "<name>",
    summary: "Generate up.sql and down.sql, and update the snapshot",
    example: "symmetria generate add_user_bio --rename users.name=full_name",
  },
  discard: {
    arguments: "[id]",
    summary: "Take back the latest migration while no database has applied it",
    example: "symmetria discard",
  },
  migrate: {
    summary: "Apply pending migrations atomically",
    example: "symmetria migrate --plan",
  },
  status: {
    summary: "Show applied and pending migrations",
    example: "symmetria status --json",
  },
  rollback: {
    summary: "Revert the latest migration",
    example: "symmetria rollback --steps 2 --plan",
  },
  squash: {
    arguments: "<name>",
    summary: "Replace the migration chain with one baseline migration",
    example: "symmetria squash baseline",
  },
  adopt: {
    summary: "Record the local chain as applied after a squash or baseline",
    example: "symmetria adopt",
  },
  drift: {
    summary: "Compare the live database with the latest migration snapshot",
    example: "symmetria drift --strict",
  },
  verify: {
    summary:
      "Exercise installation, upgrade and rollback in disposable databases",
    example:
      "symmetria verify --verify-url postgres://postgres@localhost:5432/postgres",
  },
  repair: {
    arguments: "<id>",
    summary: "Resolve an incomplete migration after verifying its schema",
    example: "symmetria repair 000004_add_bio --action retry",
  },
  recover: {
    summary: "Recover files left by a crashed generation process",
    example: "symmetria recover",
  },
  dashboard: {
    summary:
      "Open the interactive dashboard in a terminal (the same as no command)",
    example: "symmetria",
  },
};

/**
 * What the help says about each flag, in the order of the list: the value it
 * takes, one line for the list of every flag, and the line a command's own
 * help shows instead where the general one names other commands too.
 */
const FLAG_HELP: Readonly<
  Record<
    Flag,
    {
      readonly value?: string;
      readonly text: string;
      readonly per?: Readonly<Partial<Record<Command, string>>>;
    }
  >
> = {
  config: {
    value: "<file>",
    text: "Config module (default: symmetria.config.ts)",
  },
  dir: { value: "<directory>", text: "Override the migrations directory" },
  "database-url": {
    value: "<url>",
    text: "Override config/database environment URL",
  },
  "connect-timeout": {
    value: "<ms>",
    text: "How long the database may take to accept a connection (default: 30000; 0 disables)",
  },
  "profile-url": {
    value: "<url>",
    text: "Profiler endpoint (default: http://127.0.0.1:7331)",
  },
  "profile-token": {
    value: "<t>",
    text: "Profiler token (default: SYMMETRIA_PROFILE_TOKEN)",
  },
  diff: {
    value: "<file.json>",
    text: "Explicit rename hints and USING conversions for generate",
  },
  rename: {
    value: "<hint>",
    text: "generate/diff/lint: a rename hint, table.old=new for a column or old=new for a table (repeatable)",
  },
  empty: { text: "Generate an empty, editable SQL migration" },
  "allow-destructive": { text: "Explicitly permit destructive generation" },
  "allow-custom-sql": {
    text: "squash: drop SQL that generate did not write (seeds, edits)",
  },
  transaction: {
    value: "<mode>",
    text: "batch (default), each, or none",
    per: {
      generate:
        "How migrate wraps the migration in a transaction: batch (default), each, or none",
    },
  },
  pending: { text: "Lint only migrations pending in the configured database" },
  online: {
    text: "generate/diff/lint: concurrent indexes and phased validation (transaction none)",
  },
  plan: {
    text: "Show SQL and transaction groups without executing migrations",
  },
  action: {
    value: "<action>",
    text: "repair: retry or complete, after manual data reconciliation",
  },
  "verify-url": {
    value: "<url>",
    text: "Administrative PostgreSQL URL for disposable verification databases",
  },
  snapshot: {
    value: "<file>",
    text: "repair: meta/snapshot.json of the boundary to verify, instead of --verify-url",
  },
  "advisory-lock-timeout": {
    value: "<ms>",
    text: "Migration lock wait (default: 10000)",
  },
  "lock-timeout": {
    value: "<ms>",
    text: "DDL lock wait (default: 5000, none for concurrent index builds, drops and reindexes and VALIDATE in transaction none migrations; 0 disables)",
  },
  "statement-timeout": {
    value: "<ms>",
    text: "Statement duration (default: 600000, no default in transaction none migrations; 0 disables)",
  },
  to: {
    value: "<migration-id>",
    text: "Apply up to a migration",
    per: { adopt: "Record the chain up to this migration as the baseline" },
  },
  "ignore-table": {
    value: "<name>",
    text: "pull/drift/adopt/repair/verify: leave an undeclared table out (repeatable)",
  },
  steps: {
    value: "<number>",
    text: "Number of migrations to rollback (default: 1)",
  },
  yes: {
    text: "rollback: run down.sql without asking (required without a terminal)",
  },
  strict: {
    text: "Exit with code 1 when lint or drift report findings",
    per: {
      lint: 'Exit with code 1 for cautions too (destructive and blocking findings always do, unless a "-- symmetria: reviewed: <reason>" note marks their statement)',
      drift: "Exit with code 1 when differences are found",
    },
  },
  check: {
    text: "diff: exit with code 1 when the schema has changes no migration covers",
  },
  force: {
    text: "pull/graph: overwrite the file; discard: without a database, or an edited up.sql",
    per: {
      pull: "Replace the file you name (without a file name pull never replaces one)",
      graph: "Overwrite the file",
      discard: "Discard without a database, or with an edited up.sql",
    },
  },
  compact: { text: "graph: entities and relations without column lists" },
  sql: { text: "Print executable SQL for diff" },
  json: { text: "Machine-readable output" },
  relations: { text: "Show the relation graph with inspect" },
  "no-color": { text: "Disable terminal colors" },
  "no-animation": { text: "Disable logo and loading animations" },
  "no-interactive": {
    text: "Disable dashboard, schema browser and rename questions",
  },
  ai: {
    value: "<list>",
    text: "init/agents: agent files to write: agents, claude, cursor, copilot, windsurf, gemini, zed or all (default: AGENTS.md and the tool files the project has)",
  },
  "no-ai": { text: "init: write no rules for coding agents" },
  help: { text: "Show this help" },
  version: { text: "Print the symmetria-kit version" },
};

/** A flag as the help names it: `--config <file>`, `--help, -h`. */
const flagLabel = (flag: Flag): string => {
  const definition = FLAGS[flag];
  const { value } = FLAG_HELP[flag];

  return `--${flag}${"short" in definition ? `, -${definition.short}` : ""}${value ? ` ${value}` : ""}`;
};

/** One line of a list: the name, then what it does from the same column. */
const helpRow = (label: string, text: string): string =>
  `  ${label}${" ".repeat(Math.max(2, 24 - label.length))}${text}`;

export const help = `symmetria <command>

${(Object.keys(COMMAND_HELP) as Command[])
  .filter((command) => command !== "dashboard")
  .map((command) =>
    helpRow(
      `${command}${COMMAND_HELP[command].arguments ? ` ${COMMAND_HELP[command].arguments}` : ""}`,
      COMMAND_HELP[command].summary,
    ),
  )
  .join("\n")}
${helpRow("help [command]", "Show this list, or one command's options and an example")}
${helpRow("(no command)", "Open the interactive dashboard in a terminal")}

${(Object.keys(FLAG_HELP) as Flag[])
  .map((flag) => helpRow(flagLabel(flag), FLAG_HELP[flag].text))
  .join("\n")}
`;

export const parseCommandLine = (argumentsList: string[]) => {
  let parsed: ReturnType<typeof parseFlags>;

  try {
    parsed = parseFlags(argumentsList);
  } catch (error) {
    throw optionError(error, argumentsList) ?? error;
  }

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

const parseFlags = (argumentsList: string[]) =>
  parseArgs({
    args: argumentsList,
    allowPositionals: true,
    strict: true,
    options: FLAGS,
  });

type CommandLine = ReturnType<typeof parseCommandLine>;
export type CliValues = CommandLine["values"];

/**
 * How many single-character edits (a letter added, dropped or replaced, or
 * two neighbours swapped) turn one word into the other.
 */
const editDistance = (left: string, right: string): number => {
  let beforePrevious: number[] = [];
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);

  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];

    for (let column = 1; column <= right.length; column += 1) {
      const same = left[row - 1] === right[column - 1];
      let cost = Math.min(
        previous[column]! + 1,
        current[column - 1]! + 1,
        previous[column - 1]! + (same ? 0 : 1),
      );

      if (
        row > 1 &&
        column > 1 &&
        left[row - 1] === right[column - 2] &&
        left[row - 2] === right[column - 1]
      ) {
        cost = Math.min(cost, beforePrevious[column - 2]! + 1);
      }

      current.push(cost);
    }

    beforePrevious = previous;
    previous = current;
  }

  return previous[right.length]!;
};

/**
 * The name a mistyped one most likely stands for: the only one it begins, or
 * the nearest one within two edits (one for names of up to four letters).
 * Undefined when nothing is near, or two names are equally near.
 */
export const closestName = (
  given: string,
  names: readonly string[],
): string | undefined => {
  const word = given.toLowerCase();

  if (!word) {
    return undefined;
  }

  const begun = names.filter((name) => name.startsWith(word));

  if (begun.length === 1) {
    return begun[0];
  }

  const near = names
    .map((name) => ({ name, distance: editDistance(word, name) }))
    .filter(
      ({ name, distance }) =>
        distance <= (Math.min(word.length, name.length) <= 4 ? 1 : 2),
    )
    .sort((left, right) => left.distance - right.distance);

  return near.length && near[0]!.distance !== near[1]?.distance
    ? near[0]!.name
    : undefined;
};

/** The command a command line names, read from arguments that did not parse. */
const namedCommand = (argumentsList: readonly string[]): Command | undefined =>
  argumentsList.find((argument): argument is Command =>
    (COMMANDS as readonly string[]).includes(argument),
  );

/**
 * parseArgs' own errors in the CLI's words: an option it does not know (with
 * the one that was probably meant), a value that is missing and a value given
 * to a flag that takes none. Undefined for any other error.
 */
const optionError = (
  error: unknown,
  argumentsList: readonly string[],
): Error | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : "";

  if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    // `--jsno=1` names the option `--jsno`.
    const given = /^Unknown option '([^'=]+)/.exec(message)?.[1];

    if (given === undefined) {
      return undefined;
    }

    const meant = given.startsWith("--")
      ? closestName(given.slice(2), Object.keys(FLAGS))
      : undefined;
    const command = namedCommand(argumentsList);

    return new Error(
      `symmetria: unknown option ${given}; ${meant ? `did you mean --${meant}?` : `"symmetria help${command && command !== "dashboard" ? ` ${command}` : ""}" lists the options`}`,
    );
  }

  if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
    const flag = /^Option '(?:-\w, )?(--[\w-]+)/.exec(message)?.[1];

    if (flag === undefined) {
      return undefined;
    }

    if (/does not take an argument/.test(message)) {
      return new Error(`symmetria: ${flag} takes no value`);
    }

    return new Error(
      /ambiguous/.test(message)
        ? `symmetria: ${flag} needs a value; one that starts with a dash is written ${flag}=<value>`
        : `symmetria: ${flag} needs a value`,
    );
  }

  return undefined;
};

/** Commands that take a second positional argument (a name or an ID). */
const NAMED: readonly Command[] = [
  "advise",
  "generate",
  "inspect",
  "init",
  "agents",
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
    flags: ["check"],
    commands: ["diff"],
    message: "symmetria: --check is a diff option",
  },
  {
    flags: ["diff"],
    commands: ["generate", "diff", "lint"],
    message:
      "symmetria: --diff is for generate/diff/lint; --empty is for generate",
  },
  {
    flags: ["rename"],
    commands: ["generate", "diff", "lint"],
    message: "symmetria: --rename is a generate/diff/lint option",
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
  {
    flags: ["ai"],
    commands: ["init", "agents"],
    message: "symmetria: --ai is an init/agents option",
  },
  {
    flags: ["no-ai"],
    commands: ["init"],
    message: "symmetria: --no-ai is an init option",
  },
];

const PROJECT_COMMANDS = COMMANDS.filter(
  (command) =>
    command !== "init" && command !== "agents" && command !== "profile",
);
/** The commands that open the project's database (lint with --pending, discard when one is configured). */
const DATABASE_COMMANDS: readonly Command[] = [
  "migrate",
  "status",
  "rollback",
  "adopt",
  "drift",
  "repair",
  "pull",
  "lint",
  "discard",
  "dashboard",
];
/** The commands that run migration SQL, in the database or on the verification server. */
const RUNNING_COMMANDS: readonly Command[] = [
  "migrate",
  "rollback",
  "adopt",
  "repair",
  "verify",
];

/**
 * Flags every command accepts, so that one set of them can be passed to
 * every call, with the commands that read each: a command's own help lists
 * only those. A flag that is neither here nor in SCOPED_FLAGS is read by
 * every command.
 */
const READ_BY: Readonly<Partial<Record<Flag, readonly Command[]>>> = {
  config: PROJECT_COMMANDS,
  dir: [
    "generate",
    "diff",
    "lint",
    "migrate",
    "status",
    "rollback",
    "squash",
    "adopt",
    "drift",
    "verify",
    "repair",
    "recover",
    "discard",
    "dashboard",
  ],
  "database-url": DATABASE_COMMANDS,
  "connect-timeout": [...DATABASE_COMMANDS, "verify"],
  "profile-url": ["profile", "advise"],
  "profile-token": ["profile", "advise"],
  "verify-url": ["verify", "drift", "adopt", "repair"],
  "advisory-lock-timeout": RUNNING_COMMANDS,
  "lock-timeout": RUNNING_COMMANDS,
  "statement-timeout": RUNNING_COMMANDS,
  "no-interactive": ["generate", "inspect", "rollback", "profile", "dashboard"],
};

/** A flag's line in a command's own help: without the names of the commands it belongs to. */
const ownText = (flag: Flag, command: Command): string => {
  const { text, per } = FLAG_HELP[flag];
  const own = per?.[command] ?? text.replace(/^[a-z]+(?:\/[a-z]+)*: /, "");

  return `${own[0]!.toUpperCase()}${own.slice(1)}`;
};

/**
 * One command's help: its usage line, what it does, the flags that belong to
 * it (SCOPED_FLAGS), the flags it shares with other commands and reads
 * (READ_BY), and an example.
 */
export const commandHelp = (command: Command): string => {
  const { arguments: argumentsText, summary, example } = COMMAND_HELP[command];
  const scoped = new Map<string, readonly Command[]>(
    SCOPED_FLAGS.flatMap((rule) =>
      rule.flags.map((flag) => [flag, rule.commands] as const),
    ),
  );
  const flags = Object.keys(FLAG_HELP) as Flag[];
  const own = flags.filter((flag) => scoped.get(flag)?.includes(command));
  const shared = flags.filter(
    (flag) => !scoped.has(flag) && (READ_BY[flag]?.includes(command) ?? true),
  );
  const rows = (list: readonly Flag[]) =>
    list.map((flag) => helpRow(flagLabel(flag), ownText(flag, command)));

  return [
    `symmetria${command === "dashboard" ? "" : ` ${command}`}${argumentsText ? ` ${argumentsText}` : ""} [options]`,
    "",
    `  ${summary}`,
    "",
    ...(own.length ? ["  Options", ...rows(own), ""] : []),
    "  Common options",
    ...rows(shared),
    "",
    "  Example",
    `  ${example}`,
    "",
    '  "symmetria help" lists every command and option.',
    "",
  ].join("\n");
};

/** The command a word names, or an error that suggests the one probably meant. */
export const commandNamed = (name: string): Command => {
  if ((COMMANDS as readonly string[]).includes(name)) {
    return name as Command;
  }

  const meant = closestName(name, [...COMMANDS, "help"]);

  throw new Error(
    `symmetria: unknown command "${name}"; ${meant ? `did you mean "${meant}"? ` : ""}"symmetria help" lists the commands`,
  );
};

/**
 * The help a command line asks for: `--help` or `-h` anywhere, or `help` as
 * the command. With a command (`generate --help`, `help generate`) it is that
 * command's own help; without one, the list of every command and flag.
 * Undefined when the command line asks for none.
 */
export const requestedHelp = ({
  values,
  positionals,
}: CommandLine): string | undefined => {
  const asked = positionals[0] === "help";

  if (!values.help && !asked) {
    return undefined;
  }

  const topic = asked ? positionals[1] : positionals[0];

  if (asked && positionals.length > 2) {
    throw new Error(
      'symmetria: help takes one command, as in "symmetria help generate"',
    );
  }

  return topic === undefined || topic === "help"
    ? help
    : commandHelp(commandNamed(topic));
};

/** Resolves the command and its name, then rejects flags and arguments that do not fit it. */
export const resolveCommand = (
  { values, positionals }: CommandLine,
  interactive: boolean,
): { command: Command; name: string | undefined } => {
  const command = commandNamed(positionals[0] ?? "dashboard");
  const name = positionals[1];

  if (positionals.length > (NAMED.includes(command) ? 2 : 1)) {
    throw new Error("symmetria: unexpected positional arguments");
  }

  if (command === "generate" && !name && !interactive) {
    throw new Error("symmetria: generate requires a migration name");
  }

  if (command === "squash" && !name) {
    throw new Error("symmetria: squash requires a migration name");
  }

  // The flag that does for diff what --strict does for lint and drift.
  if (command === "diff" && values.strict) {
    throw new Error(
      "symmetria: --strict is a lint/drift option; diff --check exits with code 1 when the schema has changes no migration covers",
    );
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

  if (values.ai?.length && values["no-ai"]) {
    throw new Error("symmetria: choose either --ai or --no-ai");
  }

  return { command, name };
};

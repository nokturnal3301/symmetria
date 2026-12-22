# symmetria-kit

Symmetria Kit is the PostgreSQL migration CLI for
[Symmetria](https://www.npmjs.com/package/symmetria), the type-safe query
builder for TypeScript. It does the migration work of an ORM from the same
TypeScript schema as your queries: a schema diff written as SQL migrations you
can review, introspection of an existing database, drift detection and rehearsed
upgrades and rollbacks. A schema browser and a live query profiler run in the
same terminal.

**PostgreSQL 14+ · Node.js 24.11+ or Bun 1.4.4+ · ESM · MIT**

[New database](#create-your-first-migration) ·
[Existing database](#adopting-an-existing-database) ·
[Inspect and profile](#profiling-and-inspection) · [Commands](#commands) ·
[Flags](#flags) · [Deployment](#deployment-controls) ·
[Recovery](#recover-a-failed-change) · [AI agents](#ai-coding-agents)

- **Explore a database.** Import tables with `pull`, follow foreign keys in
  `inspect` and share a
  [searchable schema map](https://nokturnal3301.github.io/symmetria/schema.html).
- **Rehearse a release.** Review the SQL with `migrate --plan`, test an upgrade
  and rollback with `verify` and spot unexpected database changes with `drift`.
- **Investigate a slow request.** Use `profile` to find the queries taking the
  most time, then `advise` to review potential indexes.
- **Brief a coding agent.** `init` and `agents` write Symmetria's rules into
  `AGENTS.md` and the [agent files](#ai-coding-agents) your project has.

## Install

Use the same version of `symmetria` and `symmetria-kit`. In an ESM project:

```sh
npm install symmetria pg
npm install -D symmetria-kit
```

```sh
# Or with Bun
bun add symmetria pg
bun add -d symmetria-kit
```

After an upgrade, run `symmetria diff`. Some releases change what a schema
generates, and `generate` then writes a migration although your schema did not
change. The
[changelog](https://github.com/nokturnal3301/symmetria/blob/main/CHANGELOG.md)
lists those cases under "Upgrading" for each release.

Kit installs the **`symmetria`** command. Run it inside a package script, or
prefix it with `npx --package symmetria-kit` in your terminal. With Bun, use
`bunx --bun --package symmetria-kit`. The generated application connection
imports `symmetria/driver`, which uses `pg`. Kit includes its own `pg`
dependency.

Set `DATABASE_URL` in the shell or `.env`, for example
`postgres://postgres:postgres@localhost:5432/my_app`. If the database already
contains your tables, [start with `pull`](#adopting-an-existing-database).

## Create your first migration

Point `DATABASE_URL` at an empty database. First preview the SQL, then save it:

```sh
npx --package symmetria-kit symmetria init
npx --package symmetria-kit symmetria diff --sql
npx --package symmetria-kit symmetria generate initial
```

`init` creates a `users` table declaration with a UUID key, a unique email and a
name. Edit `src/database/tables/users.ts` to change the fields. The schema in
`src/database/schema.ts` is shared by the connection and the migration config.
It also writes [rules for coding agents](#ai-coding-agents) to `AGENTS.md`; pass
`--no-ai` to leave them out.

```ts
// symmetria.config.ts
import { defineMigrationConfig } from "symmetria-kit";
import { appSchema } from "./src/database/schema.ts";

export default defineMigrationConfig({
  schema: appSchema,
  directory: "./migrations",
  databaseUrl: process.env.DATABASE_URL,
});
```

`init` spells the imports between its files the way your `tsconfig.json` takes
them: `./schema.ts` when `allowImportingTsExtensions` or
`rewriteRelativeImportExtensions` is on (shown here, and written when there is
no `tsconfig.json`), `./schema.js` under `nodenext` or `node16` without those
flags, and `./schema` otherwise.

Kit also resolves extensionless relative imports in the generated config. Keep
`.ts` on imports in application files that Node.js runs directly.

Review `migrations/000001_initial/up.sql` and `down.sql`. Then check the saved
SQL, preview the pending work and apply it:

```sh
npx --package symmetria-kit symmetria lint
npx --package symmetria-kit symmetria migrate --plan
npx --package symmetria-kit symmetria migrate
npx --package symmetria-kit symmetria status
```

`status` should now show the initial migration as applied. Commit the SQL
directories together with `migrations/meta/snapshot.json` and
`migrations/meta/migration.json`. The first file describes the latest generated
schema. The second records the migration chain and the previous snapshot for
undoing the latest generation.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/kit-migrations.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/kit-migrations.webp" width="1280" alt="Generate a migration, apply it, inspect its history and roll it back in a test database.">
</picture>

## Adopting an existing database

In a fresh project, import the schema **before** running `init`. This lets Kit
wire the connection to your existing tables. You can keep your current migration
tool while you try queries.

```sh
npx --package symmetria-kit symmetria pull
npx --package symmetria-kit symmetria init
npx --package symmetria-kit symmetria drift --strict
```

`pull` reads `current_schema()` and writes TypeScript to
`src/database/schema.ts`, or to the file you name. It preserves SQL names, keys,
indexes and many constraints. Review the warnings for objects that need manual
handling, such as triggers, policies, views and shared sequences. `pull --json`
lists each warning with a code and, where available, a suggested fix. It
replaces a file only when you name it and pass `--force`:
`symmetria pull src/database/schema.ts --force`. Without a file name it stops if
`src/database/schema.ts` exists, because that file may be your application's own
schema.

Some objects cannot be declared in a schema: a generated column's expression, an
exclusion constraint, a foreign key over several columns. `pull` lists them in
an `unmanaged` export of the module and `init` passes it to the config. `drift`
and `adopt` then leave those objects as the database has them. Migrations do not
create them, so a new database needs a migration with custom SQL
(`generate <name> --empty`) for each.

If another service owns a table, pass `--ignore-table <name>` when importing and
set `ignoreTables` in the config for later checks. Declaring that table in your
own schema brings it back into comparisons.

When you're ready to transfer migration ownership, stop schema changes from the
previous tool. Reconcile any remaining differences and generate an initial
migration. Review its SQL, then record the matching state:

```sh
npx --package symmetria-kit symmetria generate initial
npx --package symmetria-kit symmetria adopt
npx --package symmetria-kit symmetria status
```

`adopt` verifies the live schema and records the baseline without executing its
SQL. Run it on each matching existing database. Use `migrate` for a new database
and for subsequent changes. See the
[switching guide](https://nokturnal3301.github.io/symmetria/switching.html) and
[import warnings](https://nokturnal3301.github.io/symmetria/api-deployment.html#review-pull-warnings).

## Commands

Run `symmetria` without arguments in a terminal for the dashboard. The commands
below also work in package scripts and CI.

| Command              | What it does                                                                                  |
| -------------------- | --------------------------------------------------------------------------------------------- |
| `init [directory]`   | Create missing project files and rules for coding agents. Keep an existing schema and config. |
| `agents [directory]` | Write or refresh the rules for coding agents in `AGENTS.md` and the project's agent files.    |
| `pull [file]`        | Read a live database into a schema module. The default file is `src/database/schema.ts`.      |
| `inspect [table]`    | Browse fields, relations, indexes and generated SQL.                                          |
| `graph [file]`       | Print Mermaid or write a diagram or offline HTML browser.                                     |
| `diff`               | Compare the TypeScript schema with the last local snapshot.                                   |
| `generate <name>`    | Write SQL and update the local snapshot and journal.                                          |
| `lint`               | Check saved SQL and changes that still need a migration.                                      |
| `status`             | List applied, pending and incomplete migrations.                                              |
| `migrate`            | Apply pending migrations in their configured transaction groups.                              |
| `rollback`           | Run the latest applied migration's `down.sql`.                                                |
| `drift`              | Check the live database for unexpected schema changes.                                        |
| `verify`             | Test installation, upgrade and rollback in disposable databases.                              |
| `adopt`              | Record an existing database at a verified migration boundary.                                 |
| `discard [id]`       | Remove the latest local migration if it hasn't been applied.                                  |
| `squash <name>`      | Replace local migration history with a baseline.                                              |
| `repair <id>`        | Verify the database state after an incomplete migration.                                      |
| `recover`            | Clean up files left by an interrupted generator.                                              |
| `profile`            | Browse requests and timings from a running profiler.                                          |
| `advise [plan.json]` | Suggest indexes from saved plans or live traces.                                              |
| `help [command]`     | List the commands, or show one command's flags and an example.                                |

## Flags

### Project and output

| Flag                           | Use                                                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `--config <file>`              | Load a config other than `symmetria.config.ts`.                                                                                  |
| `--dir <directory>`            | Override the migrations directory relative to the working directory. Config paths are relative to the config file.               |
| `--database-url <url>`         | Override `databaseUrl` and `DATABASE_URL`. Use `postgres://` or `postgresql://` for TCP connections.                             |
| `--json`                       | Print one JSON object. On failure the command prints `{"error":{"message":"…"}}` and exits with code 1.                          |
| `--no-interactive`             | Disable the dashboard, interactive browser and rename questions.                                                                 |
| `--ai <list>`                  | Choose the agent files `init` and `agents` write: `agents`, `claude`, `cursor`, `copilot`, `windsurf`, `gemini`, `zed` or `all`. |
| `--no-ai`                      | Keep `init` from writing rules for coding agents.                                                                                |
| `--no-color`, `--no-animation` | Disable color or the logo and spinner.                                                                                           |
| `--help`, `-h`                 | Show commands and options. After a command, show that command's flags and an example.                                            |
| `--version`, `-v`              | Print the installed Kit version.                                                                                                 |

### Generate and review

| Flag                   | Use                                                                                                                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--sql`                | Print executable SQL with `diff`.                                                                                                                                                                                           |
| `--diff <file.json>`   | Supply rename hints and `USING` conversions to `generate`, `diff` or `lint`.                                                                                                                                                |
| `--rename <hint>`      | Give `generate`, `diff` or `lint` one rename: `table.old=new` for a column or `old=new` for a table. Repeat it for more.                                                                                                    |
| `--check`              | Make `diff` exit with code 1 when the schema has changes that no migration covers.                                                                                                                                          |
| `--empty`              | Generate an editable migration with empty SQL files.                                                                                                                                                                        |
| `--allow-destructive`  | Allow drops and narrowing type changes during generation.                                                                                                                                                                   |
| `--online`             | Plan concurrent indexes and phased validation with `generate`, `diff` or `lint`.                                                                                                                                            |
| `--transaction <mode>` | Choose `batch`, `each` or `none` when generating a migration.                                                                                                                                                               |
| `--pending`            | Lint only the migrations still pending in the target database.                                                                                                                                                              |
| `--strict`             | Fail on any finding from `lint` or `drift`.                                                                                                                                                                                 |
| `--force`              | Overwrite the file you name for `pull` or `graph` (`pull` without a file name never replaces one). For `discard`, confirm an edited file can be lost or that no database has applied the migration when none is configured. |
| `--allow-custom-sql`   | Let `squash` drop SQL the generator didn't write, including edits and seed data.                                                                                                                                            |

### Apply, verify and recover

| Flag                           | Use                                                                                                                               |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `--plan`                       | Preview SQL and transaction groups for `migrate` or `rollback`.                                                                   |
| `--to <id>`                    | Migrate or adopt through the given migration.                                                                                     |
| `--steps <n>`                  | Roll back this many migrations.                                                                                                   |
| `--yes`                        | Confirm rollback without a prompt. Required without a terminal.                                                                   |
| `--verify-url <url>`           | Set the disposable database server for `verify`, `adopt`, `repair` or `drift`.                                                    |
| `--ignore-table <name>`        | Exclude an undeclared table from `pull`, `drift`, `adopt`, `repair` or `verify`. Repeat for more tables.                          |
| `--action <action>`            | Tell `repair` to verify the starting state (`retry`) or final state (`complete`).                                                 |
| `--snapshot <file>`            | Give `repair` a snapshot of the expected state instead of a verification server.                                                  |
| `--connect-timeout <ms>`       | Allow 30 seconds per connection by default. Zero removes Kit's limit.                                                             |
| `--advisory-lock-timeout <ms>` | Wait up to 10 seconds by default for another migration runner.                                                                    |
| `--lock-timeout <ms>`          | Wait up to 5 seconds by default for a DDL lock. Concurrent index work and validation in `none` mode have no default lock timeout. |
| `--statement-timeout <ms>`     | Limit each statement to 10 minutes by default. `none` mode has no default statement timeout.                                      |

### Inspect and profile

| Flag                      | Use                                                                           |
| ------------------------- | ----------------------------------------------------------------------------- |
| `--compact`               | Hide column lists in `graph`.                                                 |
| `--relations`             | Start `inspect` on the relations view.                                        |
| `--profile-url <url>`     | Point `profile` or `advise` at a profiler other than `http://127.0.0.1:7331`. |
| `--profile-token <token>` | Override `SYMMETRIA_PROFILE_TOKEN` for `profile` or `advise`.                 |

See the
[CLI reference](https://nokturnal3301.github.io/symmetria/api-migrations.html#cli-flags)
for config names and
[exit codes](https://nokturnal3301.github.io/symmetria/api-migrations.html#json-output-and-exit-codes).

## Deployment controls

1. **Review the change.** `diff --sql` compares code with the local snapshot.
   Use `--rename posts.title=headline` to describe a rename. Without a hint a
   rename can look like dropping one column and creating another. In CI,
   `diff --check` fails when a schema edit has no migration.
2. **Review the files.** `lint` reads `up.sql`, including hand edits. It fails
   on destructive or blocking statements. `lint --strict` also fails on
   cautions. A statement you have checked takes a
   `-- symmetria: reviewed: <reason>` line directly above it, with no empty line
   between them, or at the end of its own line; lint then lists it apart and no
   longer counts it. A note marks one statement, and lint reports a note that
   marks none. Add the note before the migration is applied.
3. **Rehearse the migration.** `verify --verify-url "$VERIFY_DATABASE_URL"`
   creates, tests and drops temporary databases. The verification role needs
   `CREATEDB`. Add fixture rows and assertions to test what happens to data.
4. **Preview the target.** `migrate --plan --json` shows pending SQL and
   transaction boundaries. Use a direct or session-pooled connection for
   nontransactional migrations.
5. **Apply and check.** Run `migrate`, then `status` and `drift --strict`. If
   the database is behind, `drift` reports pending migrations. Supply
   `--verify-url` to check the older applied state by replaying its history.

The default `batch` mode groups migrations in a transaction. A new enum label
must commit before a later migration uses it. `each` gives each migration its
own transaction. `none` supports operations such as concurrent index builds,
where a later failure can leave earlier statements applied.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/migration-safety.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/migration-safety.gif" width="1280" alt="A rename hint preserves a row, then lint flags a saved DROP COLUMN.">
</picture>

<details>
<summary>Watch an upgrade and rollback with existing data</summary>

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/migration-verification.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/migration-verification.gif" width="1280" alt="Verify that a user survives an upgrade and rollback, detect a removed default and adopt the corrected schema.">
</picture>

</details>

## Recover a failed change

| What happened?                                                      | Next step                                                                                                                                                |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The latest migration was generated locally and hasn't run anywhere. | `discard` restores the previous snapshot. It checks the configured database and refuses applied or incomplete migrations.                                |
| A generator stopped while writing files.                            | Once it has stopped, run `recover` to remove its lock and staged files.                                                                                  |
| A migration completed and you need to reverse it.                   | Inspect `rollback --plan` and `down.sql` before running `rollback`.                                                                                      |
| A nontransactional migration stopped partway through.               | Check `status` and the affected objects. Restore the starting schema for `repair <id> --action retry`, or finish the change and use `--action complete`. |

`repair` checks the state you restored. It does not undo partial SQL for you.
See
[online migrations and recovery](https://nokturnal3301.github.io/symmetria/api-deployment.html#online-ddl-and-recovery)
for choosing a snapshot or verification server.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/migration-recovery.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/migration-recovery.gif" width="1280" alt="A concurrent unique index fails on duplicates. A verified repair permits a retry.">
</picture>

## AI coding agents

A coding agent that has learned Prisma or Drizzle writes their API into a
Symmetria project. `init` adds a block of twelve rules to `AGENTS.md`, creating
the file if needed, and to the agent files the project already has:

| `--ai` name | File                                                               |
| ----------- | ------------------------------------------------------------------ |
| `agents`    | `AGENTS.md`                                                        |
| `claude`    | `CLAUDE.md` or `.claude/CLAUDE.md`, unless it imports `@AGENTS.md` |
| `cursor`    | `.cursor/rules/symmetria.mdc` and `.cursorrules`                   |
| `copilot`   | `.github/copilot-instructions.md`                                  |
| `windsurf`  | `.windsurfrules`                                                   |
| `gemini`    | `GEMINI.md`                                                        |
| `zed`       | `.rules`                                                           |

The block stands between `<!-- symmetria:start -->` and
`<!-- symmetria:end -->`, each on a line of its own; the rest of each file stays
as you wrote it, character for character.

```sh
npx --package symmetria-kit symmetria agents
npx --package symmetria-kit symmetria agents --ai agents,claude
npx --package symmetria-kit symmetria init --no-ai
```

`agents` writes or refreshes the block, for example after an upgrade. `--ai`
names the files to write and creates the ones that are missing; a file that
already carries the block is refreshed either way. A file that cannot take the
block (it is not UTF-8, its block is damaged, it cannot be written) is left as
it is and reported with what to do, the other files are still written, and the
exit code is 1. A directory with a rules file's name and a link that leads out
of the project are skipped with a note. None of this stops `init` from creating
the project. The rules point to the cheat sheet of the installed version,
`node_modules/symmetria/AGENTS.md`; `node_modules/symmetria-kit/AGENTS.md`
covers the migration commands. The documentation is also published as text for
agents: [llms.txt](https://nokturnal3301.github.io/symmetria/llms.txt),
[llms-small.txt](https://nokturnal3301.github.io/symmetria/llms-small.txt) and
[llms-full.txt](https://nokturnal3301.github.io/symmetria/llms-full.txt).

## Schema diagrams

```sh
npx --package symmetria-kit symmetria inspect users
npx --package symmetria-kit symmetria graph schema.html
npx --package symmetria-kit symmetria graph schema.md
```

Open `schema.html` directly to search columns and follow foreign keys in either
direction. The Markdown file contains a Mermaid diagram GitHub can render.
Without a filename `graph` prints Mermaid to the terminal.
[Explore an example](https://nokturnal3301.github.io/symmetria/schema.html).

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/kit-schema.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/kit-schema.webp" width="1280" alt="Browse tables, follow a foreign key and preview indexes and SQL.">
</picture>

## Profiling and inspection

### Browse tables and relations

With the [starter schema](#create-your-first-migration), try:

```sh
npx --package symmetria-kit symmetria inspect users
npx --package symmetria-kit symmetria graph schema.html
```

The browser reads the declaration offline. Press **Tab** to switch panes,
**Enter** to follow a relation, **Backspace** to go back and **q** to quit. Open
`schema.html` in a browser to search the same schema or share it offline.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/kit-schema.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/kit-schema.webp" width="1280" alt="Browse columns, follow a foreign key and inspect indexes and SQL in the terminal.">
</picture>

### Inspect a query

After migrating the starter schema, save this as `inspect.ts` in the project
root and run `bun inspect.ts` or `node --env-file-if-exists=.env inspect.ts`:

```ts
import { db } from "./src/database/index.ts";

try {
  const users = db.users(
    ({ id, name }) => ({
      id,
      name,
    }),
    { orderBy: { id: "asc" }, limit: 10 },
  );
  await users.inspect();
} finally {
  await db.$close();
}
```

The inspector shows the generated SQL, bound values, results and query plan.
With an empty table you can still inspect the SQL and see how PostgreSQL plans
the read.

### Trace a request

For a whole request,
[start the profiler](https://nokturnal3301.github.io/symmetria/performance.html)
and set `SYMMETRIA_PROFILE_TOKEN` in the CLI terminal to the token returned by
`profiler.serve()`.

```sh
npx --package symmetria-kit symmetria profile
```

Press **t** to rank SELECTs by total database time. **Enter** opens a request or
query. **e** estimates a plan, **a** runs `EXPLAIN ANALYZE`, **Esc** goes back
and **q** quits. The local profiler exposes query text and parameters to clients
with the token.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/profiler.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/profiler.webp" width="1280" alt="Open a request, review its SQL timings and inspect the plan.">
</picture>

`symmetria advise` looks for index candidates in the five most expensive query
groups. `symmetria advise plan.json` reads a saved `EXPLAIN (FORMAT JSON)` plan
offline. Neither command creates an index.

## Programmatic migrations

Run the SQL files directly from a release script:

```ts
import { postgres } from "symmetria/pg";
import { migrator } from "symmetria-kit";

const driver = postgres({ url: process.env.DATABASE_URL! });

try {
  const runner = migrator({ driver, directory: "./migrations" });
  await runner.migrate();
  console.log(await runner.status());
} finally {
  await driver.close();
}
```

`pullSchema()` returns TypeScript and warnings without writing files.
`loadMigrationState()` returns the SQL chain, current snapshot and optional undo
record. See the
[migration APIs](https://nokturnal3301.github.io/symmetria/api-deployment.html#migration-apis-and-test-databases)
for generation, verification and drift checks.

## Isolated test databases

`testDatabase()` creates a unique **schema** in a test database. It creates the
tables for you, so the first read below returns `[]`. Closing the fixture drops
the schema and its rows. Required extensions, such as `vector`, stay installed
for future tests.

```ts
import { testDatabase } from "symmetria-kit/testing";
import { appSchema } from "./src/database/schema.ts";

const fixture = await testDatabase({
  url: process.env.SYMMETRIA_TEST_DATABASE_URL!,
  schema: appSchema,
});

try {
  console.log(await fixture.database.users(({ id }) => ({ id })));
} finally {
  await fixture.close();
}
```

[MIT](https://github.com/nokturnal3301/symmetria/blob/main/LICENSE)

# symmetria-kit

Migration and development tools for the
[Symmetria](https://www.npmjs.com/package/symmetria) PostgreSQL query builder on
Node.js 24.11+ or Bun 1.4.4+.

```sh
bun add symmetria
bun add -d symmetria-kit
bunx --package symmetria-kit symmetria init
```

The package installs the **`symmetria`** command. Run it without arguments in a
terminal to open the dashboard. Use matching runtime and Kit versions. On
Node.js, install with npm and run `npx --package symmetria-kit symmetria`. The
CLI uses Node.js by default; `bunx --bun` selects Bun. Kit includes `pg`. The
CLI resolves extensionless relative imports in `symmetria.config.ts` on Node;
application modules that Node runs directly keep their `.ts` extensions.

```ts
// symmetria.config.ts
import { defineMigrationConfig } from "symmetria-kit";
import { appSchema } from "./src/database/schema";

export default defineMigrationConfig({
  schema: appSchema,
  directory: "./migrations",
  databaseUrl: process.env.DATABASE_URL,
});
```

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/kit-migrations.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/kit-migrations.webp" width="1280" alt="A migration is generated, applied, inspected in the history, then rolled back in an isolated database.">
</picture>

## Commands

| Command              | Purpose                                                             |
| -------------------- | ------------------------------------------------------------------- |
| `init [directory]`   | Create missing scaffold files; preserve existing projects           |
| `pull [file]`        | Write a schema module for an existing database (default: schema.ts) |
| `graph [file]`       | Print Mermaid or write a Mermaid diagram or offline HTML browser    |
| `advise [plan.json]` | Suggest index keys from a saved plan or live profiler               |
| `inspect [table]`    | Browse columns, relations (including condition ones), indexes, SQL  |
| `diff`               | Compare source schema to the latest local snapshot                  |
| `lint`               | Check saved SQL and ungenerated changes; fail on unsafe findings    |
| `generate <name>`    | Generate migration SQL and metadata                                 |
| `discard [id]`       | Take back the latest migration while no database has applied it     |
| `migrate`            | Apply pending migrations atomically                                 |
| `status`             | Show applied/pending migrations                                     |
| `rollback`           | Revert the latest migration                                         |
| `drift`              | Compare the live database with the latest local snapshot            |
| `squash <name>`      | Collapse local migration history into a baseline                    |
| `adopt`              | Adopt a matching baseline without replaying its SQL                 |
| `profile`            | Browse live request traces and query timings                        |
| `verify`             | Test installation, upgrades and rollbacks in disposable databases   |
| `repair <id>`        | Verify and resolve an incomplete migration                          |
| `recover`            | Recover files after a crashed generator                             |

| Flag                           | Commands                                     | Purpose                                                                                                                            |
| ------------------------------ | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `--config <file>`              | all                                          | Config module (default `symmetria.config.ts`)                                                                                      |
| `--dir <directory>`            | all with a project                           | Migrations directory, relative to the working directory                                                                            |
| `--database-url <url>`         | database commands, `pull`, `lint`            | Connection; overrides `databaseUrl` and `DATABASE_URL`                                                                             |
| `--connect-timeout <ms>`       | database commands, `pull`, `lint`            | How long the database may take to accept a connection (default 30000; 0 disables)                                                  |
| `--json`                       | all                                          | One JSON object on stdout, `{"error": …}` on failure                                                                               |
| `--sql`                        | `diff`                                       | Print executable SQL                                                                                                               |
| `--diff <file.json>`           | `generate`, `diff`, `lint`                   | Rename hints and `USING` conversions                                                                                               |
| `--empty`                      | `generate`                                   | An empty, editable SQL migration                                                                                                   |
| `--allow-destructive`          | `generate`                                   | Permit drops and narrowing type changes (`allowDestructive`)                                                                       |
| `--transaction <mode>`         | `generate`                                   | `batch` (default), `each` or `none` (`transaction`)                                                                                |
| `--online`                     | `generate`, `diff`, `lint`                   | Concurrent indexes and phased validation (`online`)                                                                                |
| `--allow-custom-sql`           | `squash`                                     | Drop SQL that generate did not write (`allowCustomSQL`)                                                                            |
| `--pending`                    | `lint`                                       | Only migrations pending in the database                                                                                            |
| `--strict`                     | `lint`, `drift`                              | Exit with code 1 for any finding                                                                                                   |
| `--to <id>`                    | `migrate`, `adopt`                           | Apply up to, or adopt through, a migration (`to`)                                                                                  |
| `--steps <n>`                  | `rollback`                                   | Number of migrations to revert (`steps`)                                                                                           |
| `--yes`                        | `rollback`                                   | Run `down.sql` without asking; required without a terminal                                                                         |
| `--plan`                       | `migrate`, `rollback`                        | Show SQL and transaction groups without running them                                                                               |
| `--action <action>`            | `repair`                                     | `retry` or `complete` (`action`)                                                                                                   |
| `--verify-url <url>`           | `verify`, `adopt`, `repair`, `drift`         | Server for disposable databases (`verificationDatabaseUrl`)                                                                        |
| `--snapshot <file>`            | `repair`                                     | Snapshot file of the boundary to verify, instead of `--verify-url`                                                                 |
| `--ignore-table <name>`        | `pull`, `drift`, `adopt`, `repair`, `verify` | Leave an undeclared table out, repeatable (`ignoreTables`)                                                                         |
| `--advisory-lock-timeout <ms>` | commands that run migrations                 | Migration lock wait (`advisoryLockTimeoutMs`, default 10000)                                                                       |
| `--lock-timeout <ms>`          | commands that run migrations                 | DDL lock wait (`lockTimeoutMs`, default 5000; 0 disables; no default for concurrent index DDL and `VALIDATE` in `none` migrations) |
| `--statement-timeout <ms>`     | commands that run migrations                 | Statement duration (`statementTimeoutMs`, default 600000; no default limit in `transaction: "none"` migrations)                    |
| `--force`                      | `pull`, `graph`, `discard`                   | Overwrite the written file; `discard`: no database to ask, or an `up.sql` edited after generation                                  |
| `--compact`                    | `graph`                                      | Entities and relations without column lists                                                                                        |
| `--relations`                  | `inspect`                                    | Start on, or list, the relations                                                                                                   |
| `--profile-url <url>`          | `profile`, `advise`                          | Profiler endpoint (default `http://127.0.0.1:7331`)                                                                                |
| `--profile-token <token>`      | `profile`, `advise`                          | Profiler token (default `SYMMETRIA_PROFILE_TOKEN`)                                                                                 |
| `--no-interactive`             | all                                          | No dashboard, schema browser or rename questions                                                                                   |
| `--no-color`, `--no-animation` | all                                          | Plain output; no logo or spinner animation                                                                                         |
| `--help`, `-h`                 | all                                          | Show the commands and flags                                                                                                        |
| `--version`, `-v`              | all                                          | Print the version of symmetria-kit                                                                                                 |

`--help` prints the same list. A flag of particular commands (`--sql`, `--plan`,
`--to`, `--ignore-table`, …) is refused by the others; connection, directory,
verification-server, profiler, timeout and display flags are accepted everywhere
and used where they apply; a flag that takes a value refuses an empty one. The
names in parentheses are the matching config and API options. With `--json`,
every command prints one JSON object: the result, with lists under a key
(`findings`, `migrations`, `steps`, `tables`, `requests`), or
`{"error": {"message": …}}` with exit code 1. Ctrl-C exits with 130 and SIGTERM
with 143. Ctrl-C at a question (the rollback confirmation, a rename, the
dashboard menu) exits with 130 too and rolls nothing back; Escape closes the
question without it. Config paths resolve relative to the config file. SQL lives
in `migrations/<id>/`; metadata lives in `migrations/meta/snapshot.json` and
`migrations/meta/migration.json`; dot-files such as `.DS_Store` beside them are
ignored. Commit SQL and both JSON files together. `diff` compares snapshots, not
live DB drift.

A migrations directory that does not exist is not an empty chain. The commands
that read it (`migrate`, `status`, `rollback`, `verify`, `adopt`, `repair`,
`drift`, `lint`, `squash`, `discard`, `recover`) fail when the directory named
with `--dir` is missing, and when neither a config file nor `./migrations` is
found where the command runs (the message names the config path it looked for).
In a project whose config file is found and whose directory does not exist yet,
`migrate`, `status`, `rollback`, `verify`, `squash` and `recover` still exit
with 0 and say that `symmetria generate <name>` creates the first migration;
their `--json` output names the directory under `missingDirectory`. The
dashboard's header says the same in place of its migration counts.

A database URL (`--database-url`, `databaseUrl`, `DATABASE_URL`, `--verify-url`,
`verificationDatabaseUrl`) starts with `postgres://` or `postgresql://`; a
socket directory is given in the URL
(`postgres:///app?host=/var/run/postgresql`) or, for the project's database, as
its path (`/var/run/postgresql`). Text without the scheme, such as
`host:5432/app`, is refused: node-postgres would find no host in it and connect
to localhost. The error names the flag or setting, never the value. White space
around the URL is dropped. A URL with an `@` after its host is refused too: a
password that holds `/`, `?` or `#` unencoded ends the host early; write them
percent-encoded (`%2F`, `%3F`, `%23`, and `%40` for `@`).

`init` writes the tables, connection module and config of a new project and
keeps every file that exists. When `src/database/schema.ts` exists, the
connection module and config import its schema: its `appSchema` export, or else
the one `schema(…)` value it exports, by name or as its default. The module is
read, not run; when it offers no such value, several, or a form init cannot read
with certainty (`export *`, a re-export, a schema inside an object or a wrapper
call), init creates nothing, says what to add and exits with 1.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/kit-schema.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/kit-schema.webp" width="1280" alt="The schema browser explores tables and relations, follows a foreign key, and previews indexes and DDL.">
</picture>

The snapshot holds the latest generated schema. The journal holds IDs, parents
and schema hashes for the whole chain, without historical snapshot copies, and
the snapshot before the latest migration (`undo`), so that one step can be taken
back, and `repair --action retry` of the latest migration can verify its
starting point without `--verify-url` or `--snapshot`. Generation updates the
same two files; migrate/rollback only change database history and use
`up.sql`/`down.sql`. `generate --json` reports the SQL and metadata directories,
and the findings `lint` would report for the new migration, which `generate`
also prints: a destructive change is refused without `--allow-destructive`, and
cautions (a table rewritten, an index built while writes wait) are shown with
the generated files.

`discard` removes the latest migration and puts the snapshot and the journal
back as they were before it was generated, so the next `generate` starts from
there. It asks the configured database first and refuses a migration that is
applied or incomplete there (roll it back, then discard it), and refuses while
another process is applying migrations to that database, which `--force` does
not override: the migration may be the one being applied. A run that has read
the directory and holds no lock yet is covered as well: `discard` asks again
with the directory locked, and a run reads the directory again once it holds the
migration lock and stops when a migration it read is gone. Without a database,
`--force` says that none has applied it. It also refuses an `up.sql` edited
after generation, which `--force` would lose. Migrations generated by earlier
releases have no `undo` record; `discard` then takes the earlier snapshot from
the Git history of `meta/snapshot.json`. When a migration was deleted by hand
and `generate`, `status` and `diff` stop with "latest snapshot checksum does not
match the migration journal" or "migration journal … does not match the SQL
directories", `discard` without an ID repairs the chain: it takes a latest
migration whose directory is gone out of the journal, after the same question to
the database (or `--force` without one), and puts the snapshot back from the
same places. The database is asked through its journal table alone, so the
question works while the local chain does not load; putting back only the
snapshot asks nothing.

The database journal defaults to `public._symmetria_migrations`.
`metadataSchema` and `metadataTable` configure its location; migrations create a
missing journal schema transactionally. Application tables follow the
connection's `search_path`, and `drift` inspects `current_schema()`
independently of the journal.

## Schema diagrams

`symmetria graph schema.html` builds a standalone, searchable schema browser.
Follow foreign keys in either direction or enter a column name to filter tables.
`--compact` starts with the column lists collapsed.

`symmetria graph` prints a Mermaid `erDiagram` of the declared schema (or of the
latest migration snapshot) with keys, nullable columns and relation
cardinalities; `graph docs/schema.md` writes it inside a `mermaid` fence that
GitHub renders. `--compact` leaves out column lists; `--json` returns the tables
and edges; `schemaGraph()` and `renderMermaid()` expose the same
programmatically. A column name Mermaid cannot take as it is (a space, a quote,
a leading digit) is written in a safe form with the real name in its note:
`First_Name "name: First Name"`.

```mermaid
erDiagram
  posts {
    integer id PK "identity"
    integer author_id FK
    integer editor_id FK "nullable"
    text title
  }
  users {
    integer id PK "identity"
    text email UK
  }

  users ||..o{ posts : author
  users |o..o{ posts : editor
```

## Adopting an existing database

`symmetria pull` reads the connection's `current_schema()` and writes a schema
module in the Symmetria DSL: tables and columns under any names (with
`casing: "preserve"` and `.named()` where needed), defaults, identities
(`GENERATED BY DEFAULT` as `.auto.byDefault`), collations, enums under their own
names (`oneOf(...).typeName("Role")`, shared by several columns too), foreign
keys as relations (including `ON UPDATE CASCADE`, keys to unique columns and
columns not named `*_id`, through `.by()` and `.column()`), junction tables,
primary keys, unique columns, indexes (including expression, partial, ordered,
`INCLUDE`, collated, `WITH (…)` and non-btree indexes), CHECK constraints and
full-text searches (`.search()` with `fullText()`, for the column and index it
creates). Conditions are predicates where the DSL can write them as PostgreSQL
stored them (`users.score.between(1, 10)`,
`and(users.status.is("active"), users.deletedAt.is(null))`), and `sql` text
otherwise. A schema written with the DSL, migrated and pulled back needs no
migration: `diff` and `generate` compare conditions in a normalized form, so
`above(-100)` and `> '-100'::integer` are the same check. Pulling a database
built from a pulled schema gives back the same schema. A database created by
Prisma pulls as is, and the Prisma client keeps working next to Symmetria;
`drift` then lists only what the warnings announced.

```sh
symmetria pull src/database/schema.ts --database-url "$DATABASE_URL"
```

Everything the DSL cannot express is kept as close as possible and listed for
review: constraints with non-conventional names, Prisma's `_AB_pkey` junction
keys included (with the `RENAME CONSTRAINT` that fixes them), serial columns
(with a fix that makes them `BY DEFAULT` identities continuing after the
existing rows and drops the old sequence), types without a builder such as
`money` (declared through `customType()`), columns of a domain type (declared
through `customType()` with the domain's base type, so a domain over `bigint`
reads bigints; migrations do not create the domain), multi-column unique
constraints (declared as unique indexes; a `DEFERRABLE` one without a fix,
because an index checks at once), unique indexes that stand in for constraints
(with the `ADD CONSTRAINT … USING INDEX` that converts them), composite or
deferrable foreign keys, every further foreign key of a column that has more
than one (the schema declares one per column), operator class parameters of an
index key, and the views, materialized views and triggers the schema does not
manage. Things that exist only in the database are listed too, so nothing
disappears without a word: table inheritance (`inheritance`), row-level security
and policies (`row-security`), functions and procedures (`function`), sequences
no column owns or several columns share (`sequence`, without the identity fix,
which would drop the shared sequence), identity columns whose sequence starts or
steps differently (`sequence`), `UNLOGGED` tables (`unlogged`), table storage
parameters such as `fillfactor` (`storage-parameters`), rules (`rule`), foreign
tables (`foreign-table`) and the number of tables in other schemas, which `pull`
does not read (`other-schema`). The same list is in `--json` output under
`warnings`, each with a `code` and, when one exists, a `fix`. The file is never
overwritten without `--force`.

Then point `symmetria.config.ts` at the module, run `drift` until the remaining
findings are intended, generate the first migration with `generate initial` and
record it on the existing database with `adopt`. Tables Symmetria should not
manage (another service's, PostGIS `spatial_ref_sys`) go in `ignoreTables` in
the config or `--ignore-table <name>`; `pull`, `drift`, `adopt`, `repair` and
`verify` leave them out (a table the schema declares is still compared), and the
CLI always leaves Prisma's `_prisma_migrations` out of the comparisons, so it
can stay until Prisma no longer deploys.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/migration-safety.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/migration-safety.gif" width="1280" alt="Generation rejects an implicit rename, an explicit rename keeps the row, and lint detects a saved DROP COLUMN.">
</picture>

## Deployment controls

- `generate` requires explicit rename hints or `--allow-destructive` for dropped
  tables/columns and for type changes that narrow existing values (a shorter
  `varchar`, fewer decimal places, a smaller integer type or fewer digits before
  the decimal point, an integer to `boolean`). A type change PostgreSQL has no
  cast for in either direction is refused until `using` gives both conversions,
  and conversions that would read the migrating session's time zone convert at
  UTC. A shorter string type is altered without a truncating cast, so PostgreSQL
  refuses values that do not fit instead of cutting them. Declared column order
  is preserved; snapshot hashes are order-independent.
- `lint` checks actual `up.sql` even after generation and fails for destructive
  or blocking findings, reviewing every action of an `ALTER TABLE` and ignoring
  comments and strings. `CHECK` and foreign keys added without `NOT VALID` are
  blocking. `--strict` also fails for cautionary findings; `--pending` selects
  unapplied migrations using database history.
- `migrate --plan --json` shows SQL and transaction groups. `batch` is the
  atomic default; a migration that adds enum labels commits before the next one
  so that it can use them, with every driver, including custom drivers that only
  run whole transactions. `generate --transaction each|none` opts into other
  boundaries; `none` needs a driver with sessions.
- Run migrations over a direct or session-pooled connection. Through a
  transaction-mode pooler (PgBouncer `pool_mode = transaction`), which a session
  lock cannot protect, the runner notices and locks each transaction with
  `pg_advisory_xact_lock` instead, and refuses `none` migrations before anything
  runs.
- `squash` refuses to drop SQL that generate did not write (seeds, views, edited
  `up.sql`) and lists it; `--allow-custom-sql` confirms.
- `--online` generates concurrent indexes, phased constraint validation and
  additive enum changes with commit boundaries. Incomplete nontransactional work
  persists in the journal and requires explicit `repair`; `status` and `drift`
  tell a migration another process is still running (it holds the migration
  lock) from one that stopped part-way, and `drift` names the `repair` it needs.
- DDL lock, statement and advisory-lock timeouts are configurable. Ctrl-C or
  SIGTERM during a database command cancels the running statement and waits up
  to five seconds for its rollback, so its locks end with it; when the server
  does not answer in that time, the CLI exits anyway and says whether a
  statement may still be running. A second Ctrl-C exits at once, and so does the
  first while no connection to the database (for `verify`, to the verification
  server) has been made. The API accepts an abort signal and statement-level
  events.
- A database that does not accept a connection within `--connect-timeout` (30
  seconds unless set; 0 waits as long as the operating system does) ends the
  command with an error that names the host and port. The limit covers every
  connection the command opens to the database and to the verification server
  (`--verify-url`), and none of their statements.
- Ctrl-C or SIGTERM during `generate`, `squash` or `discard` stops before
  anything is published and leaves no lock behind (`signal` in the API). A
  generator that was killed leaves its lock, every command then names
  `symmetria recover`, and `recover` also removes the files it had staged.
- `drift` checks defaults, identities, PK/FK/UNIQUE/CHECK definitions, FK
  actions, enums, indexes and validation state. On a database that is some
  migrations behind the local chain (after `rollback`, say) it reports that
  instead of listing the pending changes as drift, and with `--verify-url` it
  checks the database against the last applied migration. `adopt` verifies the
  live schema before rewriting history, and asks for `--to` when data-only
  migrations make the baseline ambiguous.
- `verify --verify-url "$VERIFY_DATABASE_URL"` uses real disposable PostgreSQL
  databases; the connection needs `CREATEDB`. Config/API hooks add
  representative rows and assert data invariants during upgrade, rollback and
  reapplication.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/migration-verification.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/migration-verification.gif" width="1280" alt="Verification asserts that an existing user survives upgrade and rollback; drift detects a removed default; adoption succeeds once reconciled.">
</picture>

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/migration-recovery.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/migration-recovery.gif" width="1280" alt="A concurrent unique index fails on duplicates, the migration stays incomplete, and a verified repair permits the retry.">
</picture>

See the
[migration reference](https://github.com/nokturnal3301/symmetria/blob/main/docs/reference.md#execution-modes-timeouts-and-plans)
for timeout defaults, historical verification, online workflows and recovery.

## Profiling and inspection

Enable `createProfiler()` in the application, pass it to
`postgres({ url, profiler })`, wrap the request handler with
`profiler.fetch(handler)`, and call `await profiler.serve()`.
`symmetria profile` connects to `http://127.0.0.1:7331`; `--profile-url`
overrides it. Press `t` to rank SELECTs by total database time and Enter to find
a group's slowest call. Enter opens a request/query, `e` estimates a plan, `a`
explicitly runs ANALYZE (both shown as a plan tree), Escape goes back and `q`
exits.

The loopback endpoint checks Host and browser origin and requires the server's
token on every request. Export `SYMMETRIA_PROFILE_TOKEN` for both the
application and the CLI, or pass `--profile-token` with the value returned by
`profiler.serve()`.

`symmetria advise` uses the same endpoint and token to rank successful SELECTs
by total database time and request estimated plans for the five most expensive
groups. `symmetria advise plan.json` reads `EXPLAIN (FORMAT JSON)` offline. Both
suggest index keys without applying DDL. `--json` returns structured results;
see
[query performance](https://github.com/nokturnal3301/symmetria/blob/main/docs/performance.md).

The runtime's `query.inspect()` loads this package for its interactive SQL,
Parameters, Results and Explain tabs. Neither inspector analyzes a query unless
requested. Offline SQL inspection works without a database.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/profiler.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/profiler.webp" width="1280" alt="The live profiler opens a request, shows its SQL and timings, and explains a query plan.">
</picture>

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/query-inspector.png">
  <img src="https://raw.githubusercontent.com/nokturnal3301/symmetria/main/docs/assets/query-inspector.webp" width="1280" alt="The query inspector: generated SQL, bound parameters, nested results and PostgreSQL EXPLAIN plans.">
</picture>

## Programmatic migrations

Exports: `defineMigrationConfig`, `migrationSnapshot`, `parseMigrationSnapshot`,
`snapshotHash`, `emptySnapshot`, `createSchemaSQL`, `diffSchemas`,
`generateMigration`, `discardMigration`, `loadMigrations`, `loadMigrationState`,
`squashMigrations`, `lintMigration`, `lintMigrationSQL`, `detectDrift`,
`normalizeSqlType`, `verifyMigrations`, `recoverMigrationFiles`, `pullSchema`,
`schemaGraph`, `renderMermaid`, their formatting helpers,
`MigrationExecutionError` and `migrator`, with their associated types.
`pullSchema({ execute, ignoreTables })` returns the generated source, the
declared tables and the review warnings without touching the file system.
`loadMigrationState` returns `{ migrations, snapshot, undo? }`: the SQL chain,
the current schema snapshot and `undo: { migration, snapshot }`, the snapshot
from before the latest migration, which `generate` keeps in the journal so that
`discard` can take that migration back (absent after a squash or a discard). No
other earlier snapshot is stored. Generated and squashed migrations include
their new snapshot.

```ts
import { postgres } from "symmetria/driver";
import { migrator } from "symmetria-kit";

const driver = postgres({ url: process.env.DATABASE_URL! });

try {
  await migrator({ driver, directory: "./migrations" }).migrate();
} finally {
  await driver.close();
}
```

## Isolated test databases

`symmetria-kit/testing` creates a unique PostgreSQL schema, creates the declared
tables and returns a typed database. Closing it drops that schema and its data.
Extensions the schema needs, such as pgvector for a search by meaning, are
installed when missing and found on the search path without further options.
Start-up settings in the URL's `options` parameter (`-c TimeZone=…`,
`-c statement_timeout=…`) apply to the test pool too; the test schema's
`search_path` is added after them and wins over one they set. The URL starts
with `postgres://` or `postgresql://`; other text is refused before anything is
created.

```ts
import { testDatabase } from "symmetria-kit/testing";
import { appSchema } from "./src/database/schema";

const fixture = await testDatabase({
  url: process.env.SYMMETRIA_TEST_DATABASE_URL!,
  schema: appSchema,
});

try {
  await fixture.database.users((user) => ({ id: user.id }));
} finally {
  await fixture.close();
}
```

[MIT](https://opensource.org/license/mit).

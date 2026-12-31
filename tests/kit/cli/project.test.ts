import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  chmod,
  readFile,
  writeFile,
  mkdir,
  readdir,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { schema, table, int, text, index } from "../../../packages/runtime/src";
import { embedder } from "../../../packages/runtime/src/entries/search";
import {
  migrationSnapshot,
  diffSchemas,
  emptySnapshot,
  generateMigration,
} from "../../../packages/kit/src";
import {
  exportsValue,
  importClause,
  importSpelling,
  initializeProject,
} from "../../../packages/kit/src/cli/scaffold";
import {
  AGENT_BLOCK_END,
  AGENT_BLOCK_START,
  agentBlock,
  withAgentBlock,
} from "../../../packages/kit/src/cli/agents";
import {
  configLoadError,
  fallbackSpecifiers,
  loadErrorLocation,
  typescriptSiblings,
} from "../../../packages/kit/src/cli/context";
import { renameHint } from "../../../packages/kit/src/migrations/files";
import {
  formatDashboard,
  formatDiff,
  formatSchema,
} from "../../../packages/kit/src/cli/ui/format";
import { resolveRenames } from "../../../packages/kit/src/cli/screens/rename-prompt";
import {
  confirmRollback,
  databaseName,
  rollbackPreview,
  rollbackSummary,
} from "../../../packages/kit/src/cli/screens/rollback-prompt";
import { withMigrationDirectory } from "../../support/directories";
import { postgres } from "../../support/postgres";

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;

const run = async (directory: string, ...argumentsList: string[]) => {
  const child = Bun.spawn(
    [
      process.execPath,
      resolve("packages/kit/src/cli/index.ts"),
      ...argumentsList,
    ],
    {
      cwd: directory,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, DATABASE_URL: "", NO_COLOR: "1" },
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  return { stdout, stderr, exitCode };
};

test("advise reads saved plans and requests estimates for the most expensive live SELECTs", () =>
  withMigrationDirectory(async (directory) => {
    const plan = [
      {
        Plan: {
          "Node Type": "Seq Scan",
          "Relation Name": "posts",
          "Plan Rows": 5,
          Filter: "(author_id = 42)",
        },
      },
    ];
    await writeFile(join(directory, "plan.json"), JSON.stringify(plan));
    const offline = await run(directory, "advise", "plan.json", "--json");
    expect(JSON.parse(offline.stdout).candidates).toEqual([
      {
        table: "posts",
        keys: ['"author_id"'],
        sorted: false,
        estimatedRows: 5,
      },
    ]);
    const urls: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        urls.push(`${req.method} ${url.pathname}${url.search}`);
        if (req.headers.get("x-symmetria-token") !== "test")
          return new Response(null, { status: 403 });
        if (url.pathname === "/requests")
          return Response.json([
            {
              queries: [
                { kind: "select", id: 1, sql: "a", databaseMs: 3 },
                { kind: "select", id: 2, sql: "b", databaseMs: 5 },
                { kind: "select", id: 3, sql: "a", databaseMs: 4 },
                { kind: "update", id: 4, sql: "c", databaseMs: 99 },
              ],
            },
          ]);
        return Response.json(plan);
      },
    });
    try {
      const live = await run(
        directory,
        "advise",
        "--profile-url",
        server.url.href,
        "--profile-token",
        "test",
        "--json",
      );
      expect(JSON.parse(live.stdout).queries[0]).toMatchObject({
        id: 3,
        databaseMs: 7,
        calls: 2,
      });
      expect(urls).toEqual([
        "GET /requests",
        "POST /explain?id=3&analyze=false",
        "POST /explain?id=2&analyze=false",
      ]);
    } finally {
      server.stop(true);
    }
  }));

test("noninteractive generation requires destructive opt-in and lint still fails after generation", () =>
  withMigrationDirectory(async (directory) => {
    const config = join(directory, "symmetria.config.ts");

    const save = (snapshot: unknown) =>
      writeFile(
        config,
        `export default ${JSON.stringify({ schema: snapshot, directory: "migrations" })};`,
      );

    await save(
      schema({ records: { id: int, email: text.nullable } }).$snapshot(),
    );
    expect(
      (await run(directory, "generate", "initial", "--no-interactive"))
        .exitCode,
    ).toBe(0);
    await save(
      schema({ records: { id: int, mail: text.nullable } }).$snapshot(),
    );
    expect(
      (await run(directory, "generate", "mail", "--no-interactive")).exitCode,
    ).toBe(1);
    expect(
      (await run(directory, "generate", "mail", "--allow-destructive"))
        .exitCode,
    ).toBe(0);
    const lint = await run(directory, "lint", "--json");
    expect(lint.exitCode).toBe(1);
    expect(JSON.parse(lint.stdout).findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ level: "destructive", table: "000002_mail" }),
      ]),
    );
    await writeFile(config, 'export default { directory: "migrations" };');
    expect((await run(directory, "lint")).exitCode).toBe(1);
  }));

test("lint stops blocking once the generated NOT NULL column is backfilled, and a reviewed statement no longer counts", () =>
  withMigrationDirectory(async (directory) => {
    const config = join(directory, "symmetria.config.ts");
    const save = (snapshot: unknown) =>
      writeFile(
        config,
        `export default ${JSON.stringify({ schema: snapshot, directory: "migrations" })};`,
      );

    await save(schema({ users: { id: int.auto, email: text } }).$snapshot());
    expect((await run(directory, "generate", "initial")).exitCode).toBe(0);
    await save(
      schema({ users: { id: int.auto, email: text, age: int } }).$snapshot(),
    );
    expect((await run(directory, "generate", "add_age")).exitCode).toBe(0);

    const file = join(directory, "migrations", "000002_add_age", "up.sql");
    const generated = await readFile(file, "utf8");
    const marker =
      '-- Backfill "users"."age" for existing rows before this statement.\n';

    // As generated: the place for the backfill is marked, and lint blocks.
    expect(generated).toContain(marker);
    const blocked = await run(directory, "lint", "--json");
    expect(blocked.exitCode).toBe(1);
    expect(JSON.parse(blocked.stdout).findings).toEqual([
      expect.objectContaining({
        level: "blocking",
        migration: "000002_add_age",
        table: "000002_add_age",
        statement: 2,
      }),
    ]);

    // The author follows the advice: lint has cautions left, and passes.
    await writeFile(
      file,
      generated.replace(marker, `UPDATE "users" SET "age" = 0;\n\n${marker}`),
    );
    const backfilled = await run(directory, "lint", "--json");
    expect(backfilled.exitCode).toBe(0);
    expect(
      JSON.parse(backfilled.stdout).findings.map(
        (finding: { statement: number; level: string }) => [
          finding.statement,
          finding.level,
        ],
      ),
    ).toEqual([
      [2, "caution"],
      [3, "caution"],
    ]);
    expect((await run(directory, "lint", "--strict")).exitCode).toBe(1);

    // Checked statements carry the reason; even --strict passes, and the
    // output still says what was found there.
    await writeFile(
      file,
      generated.replace(
        marker,
        `-- symmetria: reviewed: a few hundred rows\nUPDATE "users" SET "age" = 0;\n\n-- symmetria: reviewed: filled by the UPDATE above\n${marker}`,
      ),
    );
    const reviewed = await run(directory, "lint", "--strict");
    expect(reviewed.exitCode).toBe(0);
    expect(reviewed.stdout).toStartWith(
      "No risky operations found.\n\nReviewed in the SQL (2), not counted:\nREVIEWED    000002_add_age: Statement 2: ",
    );
    expect(reviewed.stdout).toContain(
      "caution; reviewed: filled by the UPDATE above",
    );
    const json = JSON.parse(
      (await run(directory, "lint", "--strict", "--json")).stdout,
    );
    expect(json.findings).toEqual([]);
    expect(
      json.reviewed.map((finding: { statement: number; reviewed: string }) => [
        finding.statement,
        finding.reviewed,
      ]),
    ).toEqual([
      [2, "a few hundred rows"],
      [3, "filled by the UPDATE above"],
    ]);
  }));

test("a snapshot saved without the embedding record: diff announces the migration without SQL and generate writes it once", () =>
  withMigrationDirectory(async (directory) => {
    const model = embedder(4, async (texts) => texts.map(() => [0, 0, 0, 1]), {
      name: "four",
    });
    const declared = schema({
      notes: table({ id: int.auto, body: text }).search((note) => ({
        about: { meaning: model(note.body) },
      })),
    }).$snapshot();
    // What a release before the record wrote for the same declaration.
    const unrecorded = migrationSnapshot(declared);

    for (const column of unrecorded.tables[0]!.columns) {
      delete column.embedding;
    }

    await generateMigration({
      directory: join(directory, "migrations"),
      name: "initial",
      snapshot: unrecorded,
    });
    await writeFile(
      join(directory, "symmetria.config.ts"),
      `export default ${JSON.stringify({ schema: declared, directory: "migrations" })};`,
    );

    const SENTENCE =
      "The snapshot was saved by an earlier release: generate writes a migration without SQL, which records the embedding model and source columns of notes.about in the snapshot, so that a later change of them is noticed and clears the stored embeddings; it changes nothing in the database.";
    const output = async (...argumentsList: string[]) => {
      const result = await run(directory, ...argumentsList, "--no-interactive");

      return [result.exitCode, result.stdout.trim()];
    };

    expect(await output("diff")).toEqual([
      0,
      `No schema changes.\n${SENTENCE}`,
    ]);
    expect(await output("generate", "record")).toEqual([
      0,
      `Generated 000002_record\n  migrations/000002_record/up.sql\n  migrations/000002_record/down.sql\n  migrations/meta/snapshot.json\n  migrations/meta/migration.json\n${SENTENCE}`,
    ]);
    expect(
      await readFile(
        join(directory, "migrations", "000002_record", "up.sql"),
        "utf8",
      ),
    ).toBe(
      "-- symmetria: this migration records the embedding model and source columns of notes.about in the snapshot, so that a later change of them is noticed and clears the stored embeddings; it changes nothing in the database.\n",
    );
    // The record is saved: nothing is left to say or to write.
    expect(await output("diff")).toEqual([0, "No schema changes."]);
    expect(await output("generate", "again")).toEqual([
      0,
      "No schema changes.",
    ]);
    expect(await output("lint", "--strict")).toEqual([
      0,
      "No risky operations found.",
    ]);
  }));

test("strict lint passes a fresh initial migration with unique keys, indexes and foreign keys", () =>
  withMigrationDirectory(async (directory) => {
    const users = table({ id: int.auto, email: text.unique }).indexes(
      (users) => ({ byEmail: index(users.email) }),
    );
    const posts = table({
      id: int.auto,
      author: users.index,
      slug: text,
    }).indexes((posts) => ({ bySlug: index(posts.slug).unique }));
    await writeFile(
      join(directory, "symmetria.config.ts"),
      `export default ${JSON.stringify({
        schema: schema({ users, posts }).$snapshot(),
        directory: "migrations",
      })};`,
    );
    expect(
      (await run(directory, "generate", "initial", "--no-interactive"))
        .exitCode,
    ).toBe(0);
    const lint = await run(directory, "lint", "--strict", "--json");
    expect(JSON.parse(lint.stdout)).toEqual({ findings: [] });
    expect(lint.exitCode).toBe(0);
  }));

test("init scaffolds an importable offline schema and preserves existing files", () =>
  withMigrationDirectory(async (directory) => {
    expect((await run(directory, "init", "--json")).exitCode).toBe(0);
    // Use the workspace's source aliases in the generated test project.
    await writeFile(
      join(directory, "tsconfig.json"),
      JSON.stringify({ extends: resolve("tsconfig.json") }),
    );
    const inspected = await run(directory, "inspect", "users", "--json");
    expect(inspected.exitCode, inspected.stderr).toBe(0);
    expect(JSON.parse(inspected.stdout).tables[0].name).toBe("users");
    expect(
      await readFile(join(directory, "src/database/index.ts"), "utf8"),
    ).toContain(
      "createDatabase({\n  schema: appSchema,\n  driver: postgres({ url }),\n})",
    );
    const original = await readFile(
      join(directory, "symmetria.config.ts"),
      "utf8",
    );
    expect(await initializeProject(directory)).toEqual([]);
    const repeated = await run(directory, "init");
    expect(repeated.exitCode).toBe(0);
    expect(repeated.stdout).toContain("nothing to create");
    expect(repeated.stderr).toBe("");
    expect(await readFile(join(directory, "symmetria.config.ts"), "utf8")).toBe(
      original,
    );
    expect(
      (await run(directory, "generate", "initial", "--json")).exitCode,
    ).toBe(0);
    expect((await run(directory, "diff")).stdout.trim()).toBe(
      "No schema changes.",
    );
  }));

test("init preserves existing files while creating the missing scaffold", () =>
  withMigrationDirectory(async (directory) => {
    const environment = "DATABASE_URL=postgres://localhost/existing\n";
    const users = "export const users = { existing: true };\n";
    await mkdir(join(directory, "src/database/tables"), { recursive: true });
    await writeFile(join(directory, ".env.example"), environment);
    await writeFile(join(directory, "src/database/tables/users.ts"), users);
    const result = await run(directory, "init", "--json");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).files).toEqual([
      "src/database/schema.ts",
      "src/database/index.ts",
      "symmetria.config.ts",
    ]);
    expect(await readFile(join(directory, ".env.example"), "utf8")).toBe(
      environment,
    );
    expect(
      await readFile(join(directory, "src/database/tables/users.ts"), "utf8"),
    ).toBe(users);
  }));

test("init wires the config to an existing schema module's export, or creates nothing when it has none", () =>
  withMigrationDirectory(async (directory) => {
    const wired = join(directory, "wired");
    await mkdir(join(wired, "src/database"), { recursive: true });
    await writeFile(
      join(wired, "tsconfig.json"),
      JSON.stringify({ extends: resolve("tsconfig.json") }),
    );
    // The application's own schema module, exported under another name.
    const own = `import { schema, table, int, text } from "symmetria";\nexport const schemaV1 = schema({ accounts: table({ id: int.auto, name: text }) });\n`;
    await writeFile(join(wired, "src/database/schema.ts"), own);

    const result = await run(wired, "init", "--json");
    expect(result.exitCode, result.stderr).toBe(0);
    // The starter table only serves the starter schema: not written.
    expect(JSON.parse(result.stdout).files).toEqual([
      "src/database/index.ts",
      "symmetria.config.ts",
      ".env.example",
    ]);
    expect(
      await readFile(join(wired, "symmetria.config.ts"), "utf8"),
    ).toContain(
      'import { schemaV1 as appSchema } from "./src/database/schema.ts";',
    );
    expect(await readFile(join(wired, "src/database/schema.ts"), "utf8")).toBe(
      own,
    );
    const inspected = await run(wired, "inspect", "--json");
    expect(inspected.exitCode, inspected.stderr).toBe(0);
    expect(JSON.parse(inspected.stdout).tables[0].name).toBe("accounts");

    // No schema to import: nothing is created, and the message says what to add.
    const unusable = join(directory, "unusable");
    await mkdir(join(unusable, "src/database"), { recursive: true });
    await writeFile(
      join(unusable, "src/database/schema.ts"),
      "export const tables = {};\n",
    );
    const refused = await run(unusable, "init", "--json");
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout).error.message).toContain(
      "nothing was created. Export your schema as appSchema",
    );
    expect(await readdir(unusable)).toEqual(["src"]);
    expect(await readdir(join(unusable, "src/database"))).toEqual([
      "schema.ts",
    ]);
  }));

test("init reads an existing schema module as code: strings and comments do not hide or invent exports", () => {
  const clause = (source: string) =>
    importClause(source, "appSchema", "schema");

  // A string holding "/*" opens no comment.
  expect(
    clause(
      'export const pattern = "tables/*.ts";\nexport const appSchema = schema({});\n/* old */\nexport const legacy = schema({});\n',
    ),
  ).toBe("{ appSchema }");
  // A template mentioning the export is not the export.
  expect(
    clause(
      "export const hint = `export const appSchema = schema(...)`;\nexport const db = schema({});\n",
    ),
  ).toBe("{ db as appSchema }");
  expect(
    clause("// export const appSchema\nexport const v1 = schema({});"),
  ).toBe("{ v1 as appSchema }");
  expect(
    clause('const re = /\\/*"/;\nexport const appSchema = schema({});'),
  ).toBe("{ appSchema }");
  // A default export, also through a binding; one value exported twice is one.
  expect(clause("const db = schema({});\nexport default db;\n")).toBe(
    "appSchema",
  );
  expect(clause("export default schema({});")).toBe("appSchema");
  expect(clause("export const db = schema({});\nexport default db;")).toBe(
    "{ db as appSchema }",
  );
  expect(clause("const x = schema({});\nexport { x as main };")).toBe(
    "{ main as appSchema }",
  );
  // A declaration without an initializer is not the next one's type.
  expect(
    clause(
      "export let current: string | undefined;\n\nexport const db = schema({});\n",
    ),
  ).toBe("{ db as appSchema }");
  // Only top-level forms count: a namespace or `declare module` holds none.
  expect(
    clause(
      "export namespace legacy { export const appSchema = schema({}); }\nexport const db = schema({});",
    ),
  ).toBe("{ db as appSchema }");
  expect(
    clause(
      'declare module "x" { export const appSchema: unknown; }\nexport const db = schema({});',
    ),
  ).toBe("{ db as appSchema }");
  // Types and ambient declarations hold no value.
  expect(
    clause(
      "export interface appSchema { x: 1 }\nexport declare const build: string;\nexport const db = schema({});",
    ),
  ).toBe("{ db as appSchema }");
  expect(clause("export const схема = schema({});")).toBe(
    "{ схема as appSchema }",
  );
  // Unsure: two schemas, or a literal that does not end.
  expect(
    clause("export const a = schema({}), b = schema({});"),
  ).toBeUndefined();
  expect(
    clause("export const схема = schema({});\nexport const db = schema({});"),
  ).toBeUndefined();
  expect(
    clause('const s = schema({});\nexport { s as "appSchema" };'),
  ).toBeUndefined();
  expect(
    clause('export * from "./more";\nexport const db = schema({});'),
  ).toBeUndefined();
  expect(
    clause("export const config = { appSchema: schema({}) };"),
  ).toBeUndefined();
  expect(
    clause(
      "const schema = (x: unknown) => x;\nexport const fake = schema({});",
    ),
  ).toBeUndefined();
  expect(
    clause("export enum appSchema { A }\nexport const db = schema({});"),
  ).toBeUndefined();
  expect(
    clause("export const a = schema({});\nexport const b = schema({});"),
  ).toBeUndefined();
  expect(
    clause("export const s = 'open\nexport const appSchema = schema({});"),
  ).toBeUndefined();
});

test(
  "a bad timeout or database URL names the config key or the flag it came from",
  () =>
    withMigrationDirectory(async (directory) => {
      await writeFile(
        join(directory, "symmetria.config.ts"),
        `export default { directory: "migrations", lockTimeoutMs: -5 };\n`,
      );
      const fromConfig = await run(directory, "status", "--json");
      expect(fromConfig.exitCode).toBe(1);
      expect(JSON.parse(fromConfig.stdout).error.message).toBe(
        "symmetria: invalid lockTimeoutMs in the config: expected whole milliseconds from 0 to 2147483647",
      );

      await writeFile(
        join(directory, "symmetria.config.ts"),
        `export default { directory: "migrations" };\n`,
      );
      // An empty flag is not 0, which would disable the timeout.
      const empty = await run(
        directory,
        "status",
        "--lock-timeout=",
        "--database-url",
        "postgres://127.0.0.1:1/app",
        "--json",
      );
      expect(JSON.parse(empty.stdout).error.message).toBe(
        "symmetria: --lock-timeout needs a value",
      );
      // So does every flag that takes one: `--to ""` is not "no --to".
      for (const flags of [
        ["migrate", "--to", ""],
        ["rollback", "--yes", "--steps", ""],
        ["status", "--ignore-table", ""],
      ]) {
        const refused = await run(directory, ...flags, "--json");
        expect(refused.exitCode).toBe(1);
        expect(JSON.parse(refused.stdout).error.message).toBe(
          `symmetria: ${flags.at(-2)} needs a value`,
        );
      }

      const url = await run(
        directory,
        "status",
        "--database-url",
        "not a url",
        "--json",
      );
      expect(JSON.parse(url.stdout).error.message).toBe(
        "symmetria: invalid database URL in --database-url: expected postgres://user:password@host:5432/database",
      );

      // Text with the `postgres://` forgotten is a URL to a parser too, with
      // `localhost:` or `app:` for a scheme; node-postgres would find no host
      // in it and connect to localhost, the wrong server.
      for (const text of [
        "localhost:55451/postgres",
        "db.example.invalid:6543/app",
        "app:secretpw@192.0.2.1:6543/app",
        "postgres:app",
        "postgres:/app",
        "mysql://app:secretpw@127.0.0.1:1/app",
      ]) {
        for (const [command, flag] of [
          ["status", "--database-url"],
          ["verify", "--verify-url"],
          ["adopt", "--verify-url"],
        ] as const) {
          const refused = await run(
            directory,
            command,
            flag,
            text,
            // For adopt, whose own database is not what is checked here.
            ...(command === "adopt"
              ? ["--database-url", "postgres://127.0.0.1:1/app"]
              : []),
            "--connect-timeout",
            "2000",
          );

          // Where the value came from, and never the value: it holds a password.
          expect(refused).toEqual({
            exitCode: 1,
            stdout: "",
            stderr: `symmetria: invalid database URL in ${flag}: expected postgres://user:password@host:5432/database\n`,
          });
        }
      }

      // Every form that names its server is still read: these get as far as
      // the connection, which nothing accepts.
      for (const text of [
        "postgres://app:p%40ss%2Fword@127.0.0.1:1/app",
        "postgresql://127.0.0.1:1/app",
        "POSTGRES://127.0.0.1:1/app",
        "postgres://[::1]:1/app",
        "postgres:///app?host=/nonexistent/socket/directory",
        "postgres://app:secretpw@/app?host=/nonexistent/socket/directory",
        "/nonexistent/socket/directory",
        "socket:/nonexistent/socket/directory?db=app",
      ]) {
        const tried = await run(
          directory,
          "status",
          "--database-url",
          text,
          "--connect-timeout",
          "2000",
        );

        expect(tried.exitCode).toBe(1);
        expect(tried.stderr).not.toContain("invalid database URL");
        expect(tried.stderr).toMatch(
          /ECONNREFUSED|ENOENT|EADDRNOTAVAIL|ENETUNREACH|EHOSTUNREACH/,
        );
        expect(tried.stderr).not.toContain("secretpw");
      }

      // Milliseconds are plain digits: 1e3 and 0x10 are not 1000 and 16.
      for (const flag of [
        "--lock-timeout",
        "--statement-timeout",
        "--advisory-lock-timeout",
        "--connect-timeout",
      ]) {
        for (const value of ["1e3", "0x10", "1.5", "2147483648"]) {
          const refused = await run(directory, "status", flag, value, "--json");
          expect(refused.exitCode).toBe(1);
          expect(JSON.parse(refused.stdout).error.message).toBe(
            `symmetria: invalid ${flag} "${value}": expected whole milliseconds from 0 to 2147483647`,
          );
        }
      }

      // So is a number of migrations; "abc" used to reach the runner as NaN.
      for (const value of ["abc", "1e1", "0", "1.0"]) {
        const refused = await run(
          directory,
          "rollback",
          "--plan",
          "--steps",
          value,
          "--json",
        );
        expect(JSON.parse(refused.stdout).error.message).toBe(
          `symmetria: invalid --steps "${value}": expected a whole number of migrations, 1 or more`,
        );
      }

      // After "--" a word is an argument, not the flag: the error is not JSON.
      const argument = await run(directory, "status", "--", "--json");
      expect(argument).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: "symmetria: unexpected positional arguments\n",
      });
    }),
  30_000,
);

test("wrong input in a config or a flag's file is refused with a message that names it", () =>
  withMigrationDirectory(async (directory) => {
    const real = await realpath(directory);
    const config = (body: string) =>
      writeFile(join(directory, "symmetria.config.ts"), body);
    const failure = async (...argumentsList: string[]) => {
      const result = await run(directory, ...argumentsList, "--json");

      expect(result.exitCode).toBe(1);

      return JSON.parse(result.stdout).error.message as string;
    };
    const model = JSON.stringify(
      schema({ records: { id: int, name: text } }).$snapshot(),
    );

    await config(
      `export default { schema: ${model}, directory: "migrations" };`,
    );
    await writeFile(join(directory, "null.json"), "null");
    await writeFile(join(directory, "list.json"), "[]");
    await writeFile(join(directory, "broken.json"), "{ nope");
    expect(await failure("diff", "--diff", "null.json")).toBe(
      `symmetria: the --diff file ${join(real, "null.json")} must hold a JSON object with rename hints and USING conversions, such as {"renames": {"columns": {"posts": {"title": "headline"}}}}; it holds null`,
    );
    expect(await failure("generate", "x", "--diff", "list.json")).toEndWith(
      "; it holds an array",
    );
    expect(await failure("lint", "--diff", "broken.json")).toStartWith(
      `symmetria: the --diff file ${join(real, "broken.json")} is not valid JSON (`,
    );
    expect(await failure("diff", "--diff", "absent.json")).toStartWith(
      `symmetria: cannot read the --diff file ${join(real, "absent.json")} (`,
    );
    // Read before the first connection is opened.
    const repair = [
      "repair",
      "000001_initial",
      "--action",
      "retry",
      "--database-url",
      "postgres://127.0.0.1:1/app",
      "--dir",
      ".",
      "--snapshot",
    ];
    expect(await failure(...repair, "broken.json")).toStartWith(
      `symmetria: the --snapshot file ${join(real, "broken.json")} is not valid JSON (`,
    );
    expect(await failure(...repair, "null.json")).toStartWith(
      `symmetria: the --snapshot file ${join(real, "null.json")} is not a migration snapshot such as meta/snapshot.json (`,
    );

    await config("export default { directory: 5 };");
    expect(await failure("diff")).toBe(
      'symmetria: invalid directory in the config: expected a path such as "./migrations"',
    );
    // null is "not set", like undefined: the default directory.
    await config(
      `export default { schema: ${model}, directory: null, databaseUrl: null };`,
    );
    expect(await run(directory, "generate", "initial")).toMatchObject({
      exitCode: 0,
      stdout:
        "Generated 000001_initial\n  migrations/000001_initial/up.sql\n  migrations/000001_initial/down.sql\n  migrations/meta/snapshot.json\n  migrations/meta/migration.json\n",
    });
    expect(await readdir(join(directory, "migrations"))).toContain(
      "000001_initial",
    );
    await rm(join(directory, "migrations"), { recursive: true });
    await config('export default { databaseUrl: 5, directory: "migrations" };');
    expect(await failure("status")).toBe(
      "symmetria: invalid database URL in databaseUrl in the config: expected a string such as postgres://user:password@host:5432/database",
    );
    // A command that opens no connection does not read it.
    expect((await run(directory, "lint")).exitCode).toBe(0);
    await config('export default { schema: {}, directory: "migrations" };');

    for (const command of [["diff"], ["inspect"], ["generate", "x"]]) {
      expect(await failure(...command)).toBe(
        "symmetria: invalid schema in the config: expected a schema() value, or the snapshot its $snapshot() returns",
      );
    }

    // A Promise or an array is an object, and read as a config without a setting.
    for (const [body, found] of [
      [
        "export default Promise.resolve({});",
        "exports a Promise, which is not awaited",
      ],
      ["export default [];", "exports an array"],
      ["export default () => ({});", "exports a function"],
      ["export const config = {};", "has no default export"],
    ] as const) {
      await config(body);
      expect(await failure("diff")).toBe(
        `symmetria: ${join(real, "symmetria.config.ts")} must default-export a migration configuration object, as in "export default defineMigrationConfig({ schema, directory })"; it ${found}`,
      );
    }
  }));

test("a migrations directory that does not exist is a wrong path, or a project before its first generate", () =>
  withMigrationDirectory(async (directory) => {
    const real = await realpath(directory);
    const failure = async (...argumentsList: string[]) => {
      const result = await run(directory, ...argumentsList, "--json");

      expect(result.exitCode).toBe(1);

      return JSON.parse(result.stdout).error.message as string;
    };

    // No config file and no ./migrations: the command runs in the wrong place.
    for (const command of [
      ["migrate"],
      ["status"],
      ["lint", "--strict"],
      ["recover"],
      ["squash", "base"],
    ]) {
      expect(await failure(...command)).toBe(
        `symmetria: no config file was found in the current directory (looked for ${join(real, "symmetria.config.ts")}), and there is no migrations directory at ${join(real, "migrations")} either; run the command in the project's directory, or pass --config <file> or --dir <directory>`,
      );
    }

    const config = join(directory, "symmetria.config.ts");
    await writeFile(
      config,
      `export default { schema: ${JSON.stringify(schema({ records: { id: int } }).$snapshot())}, directory: "migrations" };`,
    );

    // A directory named with --dir must be there for whatever reads it.
    for (const command of [
      ["migrate"],
      ["status"],
      ["rollback", "--yes"],
      ["verify"],
      ["adopt"],
      ["drift"],
      ["lint"],
      ["squash", "base"],
      ["discard"],
      ["recover"],
    ]) {
      expect(await failure(...command, "--dir", "migratoins")).toBe(
        `symmetria: the migrations directory ${join(real, "migratoins")} (--dir) does not exist`,
      );
    }

    // Under a config file the project is new: exit 0, and the reason is said.
    const note = `No migrations yet: the migrations directory ${join(real, "migrations")} does not exist. "symmetria generate <name>" creates the first migration.\n`;

    for (const command of [["recover"], ["squash", "base"]]) {
      expect(await run(directory, ...command)).toEqual({
        exitCode: 0,
        stdout: note,
        stderr: "",
      });
    }

    expect(
      JSON.parse((await run(directory, "squash", "base", "--json")).stdout),
    ).toEqual({ id: null, missingDirectory: join(real, "migrations") });
    expect(
      JSON.parse((await run(directory, "recover", "--json")).stdout),
    ).toEqual({ recovered: false, missingDirectory: join(real, "migrations") });
    expect(await failure("discard", "--force")).toBe(
      `symmetria: there is no migration to discard: the migrations directory ${join(real, "migrations")} does not exist`,
    );
    // Asking created nothing.
    expect(await readdir(directory)).toEqual(["symmetria.config.ts"]);

    // What needs no migrations works without the directory, also a named one.
    expect((await run(directory, "lint", "--strict")).exitCode).toBe(0);

    for (const command of [["diff"], ["inspect", "--json"], ["graph"]]) {
      expect(
        (await run(directory, ...command, "--dir", "migratoins")).exitCode,
      ).toBe(0);
    }

    expect(
      (await run(directory, "generate", "initial", "--dir", "made")).exitCode,
    ).toBe(0);
    expect(await readdir(join(directory, "made"))).toContain("000001_initial");

    // Without a config file an existing ./migrations is the project, as before.
    await rm(config);
    await mkdir(join(directory, "migrations"));
    expect(await run(directory, "recover")).toMatchObject({
      exitCode: 0,
      stdout: "Nothing to recover: no generation lock was left behind.\n",
    });
  }));

test("a database that does not answer ends the command at the connection timeout, and Ctrl-C before any connection exits at once", async () => {
  // Accepts connections and never answers, as a host behind a firewall that
  // drops packets looks to the client.
  const silent = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {}, open() {} },
  });
  const url = `postgres://user:secret@127.0.0.1:${silent.port}/app`;

  try {
    await withMigrationDirectory(async (directory) => {
      await mkdir(join(directory, "migrations"));

      for (const command of [
        ["status"],
        ["migrate"],
        ["lint", "--pending"],
        ["pull", "pulled.ts"],
      ]) {
        const started = performance.now();
        const result = await run(
          directory,
          ...command,
          "--database-url",
          url,
          "--connect-timeout",
          "300",
          "--json",
        );

        expect(result.exitCode).toBe(1);
        // The host and the port, never the password.
        expect(JSON.parse(result.stdout).error.message).toBe(
          `symmetria: no connection to the database: 127.0.0.1:${silent.port} did not answer within 300ms (--connect-timeout <ms> sets the limit; 0 waits as long as the operating system does)`,
        );
        expect(performance.now() - started).toBeLessThan(4000);
      }

      // The server of the disposable verification databases has the same limit.
      const started = performance.now();
      const verified = await run(
        directory,
        "verify",
        "--verify-url",
        url,
        "--connect-timeout",
        "300",
        "--json",
      );

      expect(verified.exitCode).toBe(1);
      expect(JSON.parse(verified.stdout).error.message).toBe(
        `symmetria: no connection to the verification server: 127.0.0.1:${silent.port} did not answer within 300ms`,
      );
      expect(performance.now() - started).toBeLessThan(4000);

      // No limit, and the first connection never opens: nothing has reached
      // the server, so the interrupt has nothing to wait for (work under way
      // gets five seconds to stop). The same for either server.
      for (const [command, flag, server] of [
        ["status", "--database-url", "database"],
        ["verify", "--verify-url", "verification server"],
      ] as const) {
        const child = Bun.spawn(
          [
            process.execPath,
            resolve("packages/kit/src/cli/index.ts"),
            command,
            flag,
            url,
            "--connect-timeout",
            "0",
          ],
          {
            cwd: directory,
            stdout: "pipe",
            stderr: "pipe",
            env: { ...process.env, DATABASE_URL: "", NO_COLOR: "1" },
          },
        );

        await Bun.sleep(800);
        const interrupted = performance.now();
        child.kill("SIGINT");
        const [stderr, exitCode] = await Promise.all([
          new Response(child.stderr).text(),
          child.exited,
        ]);

        expect(exitCode).toBe(130);
        expect(stderr).toBe(
          `symmetria: interrupted: exited before a connection to the ${server} was made; nothing was sent\n`,
        );
        expect(performance.now() - interrupted).toBeLessThan(2500);
      }
    });
  } finally {
    silent.stop(true);
  }
}, 30000);

test.skipIf(!databaseUrl)(
  "with a database: a new project is not reported as up to date, rollback --plan with nothing applied succeeds, and discard repairs a deleted migration",
  async () => {
    const name = `cli_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const admin = postgres({ url: databaseUrl!, max: 1 });
    const address = new URL(databaseUrl!);

    address.pathname = `/${name}`;
    await admin.execute({ sql: `CREATE DATABASE "${name}"`, parameters: [] });

    try {
      await withMigrationDirectory(async (directory) => {
        const real = await realpath(directory);
        const save = (model: { $snapshot: () => unknown }) =>
          writeFile(
            join(directory, "symmetria.config.ts"),
            `export default ${JSON.stringify({ schema: model.$snapshot(), directory: "migrations", databaseUrl: address.toString() })};`,
          );
        const note = `No migrations yet: the migrations directory ${join(real, "migrations")} does not exist. "symmetria generate <name>" creates the first migration.\n`;

        await save(schema({ records: { id: int } }));

        // The commands run as before, so an applied chain of another project
        // would still be reported; only "nothing to do" reads differently.
        for (const command of [
          ["migrate"],
          ["migrate", "--plan"],
          ["status"],
          ["rollback", "--yes"],
          ["rollback", "--plan"],
        ]) {
          expect(await run(directory, ...command)).toEqual({
            exitCode: 0,
            stdout: note,
            stderr: "",
          });
        }

        expect(
          JSON.parse((await run(directory, "migrate", "--json")).stdout),
        ).toEqual({
          applied: [],
          durationMs: expect.any(Number),
          missingDirectory: join(real, "migrations"),
        });
        expect(
          JSON.parse((await run(directory, "status", "--json")).stdout),
        ).toEqual({
          migrations: [],
          missingDirectory: join(real, "migrations"),
        });
        expect(
          (await run(directory, "migrate", "--dir", "migratoins")).stderr,
        ).toBe(
          `symmetria: the migrations directory ${join(real, "migratoins")} (--dir) does not exist\n`,
        );

        expect((await run(directory, "generate", "initial")).exitCode).toBe(0);
        // With migrations and nothing applied the plan is empty, as the
        // rollback itself is.
        expect(await run(directory, "rollback", "--plan")).toMatchObject({
          exitCode: 0,
          stdout: "No applied migrations.\n",
        });
        expect(
          JSON.parse(
            (await run(directory, "rollback", "--plan", "--json")).stdout,
          ),
        ).toEqual({ steps: [] });
        expect(await run(directory, "rollback", "--yes")).toMatchObject({
          exitCode: 0,
          stdout: "No applied migrations.\n",
        });
        expect(await run(directory, "migrate")).toMatchObject({
          exitCode: 0,
          stdout: "Applied 000001_initial\n",
        });
        expect((await run(directory, "rollback", "--plan")).stdout).toContain(
          'DROP TABLE "records"',
        );

        // A second migration that no database has applied, deleted by hand.
        await save(schema({ records: { id: int, note: text.nullable } }));
        expect((await run(directory, "generate", "note")).exitCode).toBe(0);
        await rm(join(directory, "migrations", "000002_note"), {
          recursive: true,
        });
        expect((await run(directory, "status")).stderr).toContain(
          '"symmetria discard" takes it out of the journal',
        );
        // The database is configured and has not applied it: discard repairs.
        expect(await run(directory, "discard")).toEqual({
          exitCode: 0,
          stdout:
            "Discarded 000002_note; the snapshot is the schema before it.\n",
          stderr: "",
        });
        expect((await run(directory, "status")).stdout).toBe(
          "applied 000001_initial\n",
        );

        // One the database has applied stays, with or without its directory.
        expect((await run(directory, "discard", "--force")).stderr).toBe(
          'symmetria: "000001_initial" is applied in the configured database; roll it back first (symmetria rollback), then discard it\n',
        );
        expect((await run(directory, "generate", "note")).exitCode).toBe(0);
        expect((await run(directory, "migrate")).exitCode).toBe(0);
        await rm(join(directory, "migrations", "000002_note"), {
          recursive: true,
        });
        expect((await run(directory, "discard", "--force")).stderr).toBe(
          'symmetria: "000002_note" is applied in the configured database, and its directory is gone: restore the directory (from version control), roll the migration back (symmetria rollback), then discard it\n',
        );
        expect(
          JSON.parse(
            await readFile(
              join(directory, "migrations", "meta", "migration.json"),
              "utf8",
            ),
          ).migrations,
        ).toHaveLength(2);
      });
    } finally {
      await admin.execute({
        sql: `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
        parameters: [],
      });
      await admin.close();
    }
  },
  60000,
);

test.skipIf(!databaseUrl)(
  "with a database: discard refuses while another process is applying migrations, also with --force",
  async () => {
    const name = `cli_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const admin = postgres({ url: databaseUrl!, max: 1 });
    const address = new URL(databaseUrl!);

    address.pathname = `/${name}`;
    await admin.execute({ sql: `CREATE DATABASE "${name}"`, parameters: [] });

    const inside = postgres({ url: address.toString(), max: 1 });

    try {
      await withMigrationDirectory(async (directory) => {
        const save = (model: { $snapshot: () => unknown }) =>
          writeFile(
            join(directory, "symmetria.config.ts"),
            `export default ${JSON.stringify({ schema: model.$snapshot(), directory: "migrations", databaseUrl: address.toString() })};`,
          );

        await save(schema({ records: { id: int } }));
        expect((await run(directory, "generate", "initial")).exitCode).toBe(0);
        expect((await run(directory, "migrate")).exitCode).toBe(0);
        await save(schema({ records: { id: int, note: text.nullable } }));
        expect((await run(directory, "generate", "note")).exitCode).toBe(0);

        // A slow step before the generated SQL: the migration's transaction
        // stays open, and its journal row is in it, unseen by other sessions.
        const up = join(directory, "migrations", "000002_note", "up.sql");
        await writeFile(
          up,
          `SELECT pg_sleep(3);\n\n${await readFile(up, "utf8")}`,
        );
        const migrating = run(directory, "migrate");

        // Until the run holds the migration lock of this database: other
        // databases of the server have runs of their own.
        for (let attempt = 0; ; attempt += 1) {
          const result = await inside.execute({
            sql: "SELECT count(*)::int AS held FROM pg_locks WHERE locktype = 'advisory' AND granted AND classid = 1937339476::oid AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
            parameters: [],
          });
          const [row] = (Array.isArray(result) ? result : result.rows) as {
            held: number;
          }[];

          if (row!.held > 0) {
            break;
          }

          expect(attempt).toBeLessThan(200);
          await Bun.sleep(50);
        }

        // --force is needed for the edited up.sql, and overrides nothing else.
        const refused = await run(directory, "discard", "--force");
        expect(refused.exitCode).toBe(1);
        expect(refused.stdout).toBe("");
        expect(refused.stderr).toMatch(
          /^symmetria: another process holds the migration lock of the configured database \(PostgreSQL process \d+\): a migrate, rollback, adopt or repair is running there and may be applying "000002_note" right now\. Run discard again when it has finished and status shows the migration as pending\n$/,
        );

        expect(await migrating).toMatchObject({
          exitCode: 0,
          stdout: "Applied 000002_note\n",
        });
        // What the database applied is still there.
        expect(await readdir(join(directory, "migrations"))).toContain(
          "000002_note",
        );
        expect((await run(directory, "status")).stdout).toBe(
          "applied 000001_initial\napplied 000002_note\n",
        );
        expect((await run(directory, "discard", "--force")).stderr).toBe(
          'symmetria: "000002_note" is applied in the configured database; roll it back first (symmetria rollback), then discard it\n',
        );

        // One that stopped part-way: rollback refuses it as it is, so the
        // advice names the command that takes it from there.
        await inside.execute({
          sql: "INSERT INTO records (id, note) VALUES (1, 'same'), (2, 'same')",
          parameters: [],
        });
        await save(
          schema({ records: { id: int, note: text.unique.nullable } }),
        );
        expect(
          (await run(directory, "generate", "unique_note", "--online"))
            .exitCode,
        ).toBe(0);
        expect((await run(directory, "migrate")).exitCode).toBe(1);
        expect((await run(directory, "status")).stdout).toContain(
          "incomplete 000003_unique_note",
        );
        expect((await run(directory, "discard", "--force")).stderr).toBe(
          'symmetria: "000003_unique_note" is incomplete in the configured database: it stopped part-way, and rollback refuses it as it is. Either undo by hand what it did and run symmetria repair 000003_unique_note --action retry: it is pending again and is discarded as it is, with no rollback (one would revert the migration before it). Or finish by hand what it began, run symmetria repair 000003_unique_note --action complete, roll it back (symmetria rollback) and discard it\n',
        );
        expect((await run(directory, "rollback", "--yes")).stderr).toContain(
          "use repair",
        );

        // The first of the two ways, followed to the letter: the migration
        // before it stays applied, and its table is still there.
        await inside.execute({
          sql: "DROP INDEX IF EXISTS records_note_key",
          parameters: [],
        });
        expect(
          (
            await run(
              directory,
              "repair",
              "000003_unique_note",
              "--action",
              "retry",
            )
          ).exitCode,
        ).toBe(0);
        expect((await run(directory, "discard", "--force")).stdout).toContain(
          "Discarded 000003_unique_note",
        );
        expect((await run(directory, "status")).stdout).toBe(
          "applied 000001_initial\napplied 000002_note\n",
        );
      });
    } finally {
      await inside.close();
      await admin.execute({
        sql: `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
        parameters: [],
      });
      await admin.close();
    }
  },
  60000,
);

test("the dashboard header names a migrations directory that does not exist instead of counting it as up to date", () => {
  const header = (missing?: string) =>
    formatDashboard({
      address: "PostgreSQL · 127.0.0.1:5432/app",
      connection: "connected",
      snapshot: undefined,
      migrations: "0 applied · 0 pending",
      applied: 0,
      local: 0,
      pending: 0,
      changes: undefined,
      config: "No config · symmetria init to get started",
      ...(missing ? { missing } : {}),
    });
  const note =
    "No config file was found in the current directory, and there is no migrations directory either";
  const { columns } = process.stdout;

  try {
    // The three cards, and the framed list of a narrow terminal.
    for (const width of [100, 60]) {
      Object.assign(process.stdout, { columns: width });
      expect(header()).toContain(
        width === 100 ? "✓ Up to date" : "0 applied · 0 pending",
      );

      const shown = header(note);

      expect(shown).not.toContain("Up to date");
      expect(shown).not.toContain("0 applied");
      // Wrapped or cut to the width; its start is always there.
      expect(shown).toContain("No config file was found");

      if (width === 100) {
        expect(shown).toContain("No directory");
        expect(shown.replace(/\s+/g, " ")).toContain(note);

        // A note of more than three rows is cut in the third, and says so.
        const long = header(`${note}: ${"a path/".repeat(60)}the end`)
          .split("\n")
          .filter((line) => /No config file|a path/.test(line));

        expect(long).toHaveLength(3);
        expect(long[2]).toEndWith("…");
        expect(long.join("")).not.toContain("the end");
      }
    }
  } finally {
    Object.assign(process.stdout, { columns });
  }
});

test("init does not introduce a second schema into a configured project or migration history", () =>
  withMigrationDirectory(async (directory) => {
    for (const name of [
      "symmetria.config.ts",
      "migrations.config.ts",
      "migrations",
    ]) {
      const project = join(directory, name.replaceAll(".", "_"));
      await mkdir(project);

      if (name === "migrations") {
        await mkdir(join(project, "migrations/000001_initial"), {
          recursive: true,
        });
      } else {
        await writeFile(
          join(project, name),
          "export default { schema: existingSchema };\n",
        );
      }

      const result = await run(project, "init", "--json");
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).files).toEqual([]);
      // The rules for coding agents are the one thing it still adds.
      expect((await readdir(project)).sort()).toEqual(["AGENTS.md", name]);
    }
  }));

test("init prints portable commands for the official CLI package", () =>
  withMigrationDirectory(async (directory) => {
    const result = await run(directory, "init");
    expect(result.exitCode).toBe(0);
    // As the README writes it for Bun: `bunx --bun`.
    expect(result.stdout).toContain(
      "bunx --bun --package symmetria-kit symmetria generate initial",
    );
    expect(result.stdout).toContain(
      "bunx --bun --package symmetria-kit symmetria migrate",
    );
  }));

test("init spells the imports between its files as the project's tsconfig takes them: each spelling type-checks and loads", () =>
  withMigrationDirectory(async (directory) => {
    const root = JSON.parse(await readFile("tsconfig.json", "utf8"));
    // The packages by their sources, as this repository's tsconfig maps them:
    // what lets Bun load the generated modules without a build.
    const paths = Object.fromEntries(
      Object.entries(
        root.compilerOptions.paths as Record<string, string[]>,
      ).map(([name, targets]) => [
        name,
        targets.map((target) => resolve(target)),
      ]),
    );
    // For the type check the packages are a few declarations: the sources
    // are written for another module setting than the one under test.
    const declarations = `declare module "symmetria" {
  export const table: (columns: Record<string, unknown>) => { readonly kind: "table" };
  export const uuid: { v4: { brand(name: string): unknown } };
  export const text: { unique: unknown };
  export const schema: (tables: Record<string, unknown>) => { readonly kind: "schema" };
  export const createDatabase: (options: { schema: unknown; driver: unknown }) => unknown;
}
declare module "symmetria/driver" {
  export const postgres: (options: { url: string }) => unknown;
}
declare module "symmetria-kit" {
  export const defineMigrationConfig: <Config>(config: Config) => Config;
}
declare const process: { env: Record<string, string | undefined> };
`;
    const imports = async (project: string) =>
      (
        await Promise.all(
          [
            "symmetria.config.ts",
            "src/database/index.ts",
            "src/database/schema.ts",
          ].map((file) => readFile(join(project, file), "utf8")),
        )
      )
        .join("")
        .match(/from "\.[^"]*"/g);
    /** The errors tsc reports for the project, and whether generate loads its config and schema. */
    const checked = async (project: string) => {
      await writeFile(join(project, "packages.d.ts"), declarations);
      await writeFile(
        join(project, "tsconfig.check.json"),
        JSON.stringify({
          extends: "./tsconfig.json",
          compilerOptions: { paths: {}, types: [] },
        }),
      );
      const child = Bun.spawn(
        [
          resolve("node_modules/.bin/tsc"),
          "-p",
          join(project, "tsconfig.check.json"),
          "--pretty",
          "false",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [errors] = await Promise.all([
        new Response(child.stdout).text(),
        child.exited,
      ]);
      const generated = await run(project, "generate", "initial");

      return [errors.trim(), generated.exitCode, generated.stderr];
    };
    const tsconfig = (compilerOptions: Record<string, unknown>) =>
      // With a comment and a trailing comma, as tsconfig.json may have them.
      `{\n  // written by the test\n  "compilerOptions": ${JSON.stringify({ target: "esnext", strict: true, noEmit: true, skipLibCheck: true, paths, ...compilerOptions })},\n  "include": ["**/*.ts"], /* every file */\n}\n`;
    const node = { module: "nodenext", moduleResolution: "nodenext" };
    const bundler = { module: "esnext", moduleResolution: "bundler" };

    for (const [name, compilerOptions, extension] of [
      // What `tsc --init` writes: the file that will run is named.
      ["nodenext", node, ".js"],
      ["node16", { module: "node16", moduleResolution: "node16" }, ".js"],
      ["nodenext-module-only", { module: "NodeNext" }, ".js"],
      // What Next.js writes, and a bundler's `module: preserve`.
      ["bundler", bundler, ""],
      ["preserve", { module: "preserve" }, ""],
      // Either flag lets a TypeScript file be named as it is.
      ["nodenext-allow", { ...node, allowImportingTsExtensions: true }, ".ts"],
      [
        "nodenext-rewrite",
        { ...node, rewriteRelativeImportExtensions: true },
        ".ts",
      ],
      [
        "node16-allow",
        {
          module: "node16",
          moduleResolution: "node16",
          allowImportingTsExtensions: true,
        },
        ".ts",
      ],
      [
        "bundler-allow",
        { ...bundler, allowImportingTsExtensions: true },
        ".ts",
      ],
    ] as const) {
      const project = join(directory, name);
      await mkdir(project);
      await writeFile(join(project, "package.json"), '{ "type": "module" }\n');
      await writeFile(
        join(project, "tsconfig.json"),
        tsconfig(compilerOptions),
      );

      const result = await run(project, "init", "--no-ai", "--json");

      expect([name, JSON.parse(result.stdout).importExtension]).toEqual([
        name,
        extension,
      ]);
      // One spelling for every import between the files.
      expect([name, await imports(project)]).toEqual([
        name,
        [
          `from "./src/database/schema${extension}"`,
          `from "./schema${extension}"`,
          `from "./tables/users${extension}"`,
        ],
      ]);
      expect([name, ...(await checked(project))]).toEqual([name, "", 0, ""]);
    }

    // The settings of a file the project's tsconfig extends count, its own
    // over them; so does a tsconfig above the project's directory.
    const extended = join(directory, "extended/app");
    await mkdir(extended, { recursive: true });
    await writeFile(
      join(directory, "base.json"),
      tsconfig({ ...node, allowImportingTsExtensions: true }),
    );
    await writeFile(
      join(directory, "extended/tsconfig.json"),
      '{ "extends": ["../base"], "compilerOptions": { "allowImportingTsExtensions": false } }',
    );
    expect(await importSpelling(extended)).toEqual({
      extension: ".js",
      tsconfig: join(directory, "extended/tsconfig.json"),
    });
    await writeFile(
      join(directory, "extended/tsconfig.json"),
      '{ "extends": "../base.json" }',
    );
    expect((await importSpelling(extended)).extension).toBe(".ts");

    // A package is found as TypeScript finds it: in node_modules at or above
    // the extending file, by the `tsconfig` field of its package.json or the
    // tsconfig.json at its root, never by its `main`; a path inside it as
    // written, with `.json` added, or as a directory with a tsconfig.json.
    const put = async (path: string, value: unknown) => {
      await mkdir(dirname(join(directory, path)), { recursive: true });
      await writeFile(
        join(directory, path),
        typeof value === "string" ? value : JSON.stringify(value),
      );
    };
    const base = { compilerOptions: node };

    await put("node_modules/with-main/package.json", { main: "index.js" });
    await put("node_modules/with-main/index.js", "module.exports = {};\n");
    await put("node_modules/with-main/tsconfig.json", base);
    await put("node_modules/with-field/package.json", {
      main: "index.js",
      tsconfig: "./configs/base",
    });
    await put("node_modules/with-field/index.js", "module.exports = {};\n");
    await put("node_modules/with-field/configs/base.json", base);
    await put("node_modules/@scope/base/package.json", {});
    await put("node_modules/@scope/base/tsconfig.json", base);
    await put("node_modules/@scope/base/strict.json", {
      extends: "./tsconfig.json",
      compilerOptions: { allowImportingTsExtensions: true },
    });
    await put("node_modules/@scope/base/next/tsconfig.json", {
      compilerOptions: bundler,
    });

    for (const [name, extension] of [
      ["with-main", ".js"],
      ["with-field", ".js"],
      ["@scope/base", ".js"],
      ["@scope/base/tsconfig.json", ".js"],
      ["@scope/base/tsconfig", ".js"],
      ["@scope/base/strict", ".ts"],
      ["@scope/base/next", ""],
      // Without `./` a name is a package, even with such a file beside.
      ["base.json", ""],
      ["not-installed", ""],
      ["@scope/base/absent.json", ""],
    ] as const) {
      await put("extended/tsconfig.json", { extends: name });
      expect([name, (await importSpelling(extended)).extension]).toEqual([
        name,
        extension,
      ]);
    }

    // A base that is not found does not stop init: what the file itself
    // says is left.
    await put("extended/tsconfig.json", {
      extends: ["not-installed", "./absent"],
      compilerOptions: { module: "node20" },
    });
    await put("extended/app/package.json", { type: "module" });
    expect(
      JSON.parse((await run(extended, "init", "--no-ai", "--json")).stdout)
        .importExtension,
    ).toBe(".js");

    // Without a tsconfig nothing is known: the files name each other as
    // they are, which Node and Bun run, and init says which flag that needs.
    const bare = join(directory, "bare");
    await mkdir(bare);
    const first = await run(bare, "init", "--no-ai");

    expect(first.stdout).toEndWith(
      [
        "",
        "  No tsconfig.json was found: the new files import each other with .ts extensions.",
        '  When you add one, set "allowImportingTsExtensions": true (with "noEmit": true)',
        '  or "rewriteRelativeImportExtensions": true, which that spelling needs.',
        "",
      ].join("\n"),
    );
    expect(await imports(bare)).toEqual([
      'from "./src/database/schema.ts"',
      'from "./schema.ts"',
      'from "./tables/users.ts"',
    ]);
    // With the flag the note names, under either way of resolving modules.
    for (const compilerOptions of [node, bundler]) {
      await writeFile(
        join(bare, "tsconfig.json"),
        tsconfig({ ...compilerOptions, allowImportingTsExtensions: true }),
      );
      await rm(join(bare, "migrations"), { recursive: true, force: true });
      expect(await checked(bare)).toEqual(["", 0, ""]);
    }

    // How Kit's loader reads a JavaScript name written in a TypeScript
    // file, under both runtimes: as TypeScript does, the TypeScript file
    // first. Not in a JavaScript file or under node_modules, and not for a
    // package or another extension.
    expect(
      typescriptSiblings(
        "./src/database/schema.js",
        "/app/symmetria.config.ts",
      ),
    ).toEqual(["./src/database/schema.ts", "./src/database/schema.tsx"]);
    expect(
      typescriptSiblings("../tables/users.mjs", "file:///app/src/schema.mts"),
    ).toEqual(["../tables/users.mts"]);
    expect(typescriptSiblings("./x.cjs", "/app/a.cts")).toEqual(["./x.cts"]);
    expect(typescriptSiblings("./view.jsx", "/app/a.tsx")).toEqual([
      "./view.tsx",
    ]);

    for (const [specifier, importer] of [
      ["./schema.js", "/app/symmetria.config.js"],
      ["./schema.js", "/app/node_modules/shared/index.ts"],
      ["./schema.js", undefined],
      ["pg/lib/index.js", "/app/a.ts"],
      ["/app/schema.js", "/app/a.ts"],
      ["./data.json", "/app/a.ts"],
      ["./schema.ts", "/app/a.ts"],
      ["./schema", "/app/a.ts"],
    ] as const) {
      expect([specifier, typescriptSiblings(specifier, importer)]).toEqual([
        specifier,
        [],
      ]);
    }

    // What it tries under Node for a specifier Node did not find: the
    // extensions an extensionless one may mean, and nothing else.
    expect(fallbackSpecifiers("./schema")).toEqual([
      "./schema.ts",
      "./schema.mts",
      "./schema.js",
      "./schema.mjs",
      "./schema/index.ts",
      "./schema/index.js",
    ]);
    expect(fallbackSpecifiers("./schema.js")).toEqual([]);
    expect(fallbackSpecifiers("./schema.ts")).toEqual([]);
    expect(fallbackSpecifiers("./data.json")).toEqual([]);
    expect(fallbackSpecifiers("pg.js")).toEqual([]);
  }));

test("a compiled .js beside its TypeScript source is not what generate reads: the import names the TypeScript file", () =>
  withMigrationDirectory(async (directory) => {
    const root = JSON.parse(await readFile("tsconfig.json", "utf8"));
    const paths = Object.fromEntries(
      Object.entries(
        root.compilerOptions.paths as Record<string, string[]>,
      ).map(([name, targets]) => [
        name,
        targets.map((target) => resolve(target)),
      ]),
    );

    // What `tsc --init` writes has no outDir: `tsc` then leaves each
    // compiled file beside its source, and init's imports end in `.js`.
    await writeFile(join(directory, "package.json"), '{ "type": "module" }\n');
    await writeFile(
      join(directory, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { module: "nodenext", paths } }),
    );
    expect((await run(directory, "init", "--no-ai")).exitCode).toBe(0);
    expect(
      await readFile(join(directory, "symmetria.config.ts"), "utf8"),
    ).toContain('from "./src/database/schema.js"');

    const tables = join(directory, "src/database/tables");
    const compiled =
      'import { table, uuid, text } from "symmetria";\nexport const users = table({ id: uuid.v4.brand("UserId"), email: text.unique, name: text });\n';

    // The compiled copies of an earlier state, beside the sources.
    await writeFile(join(tables, "users.js"), compiled);
    await writeFile(
      join(directory, "src/database/schema.js"),
      'import { schema } from "symmetria";\nimport { users } from "./tables/users.js";\nexport const appSchema = schema({ users });\n',
    );
    // The sources move on: a column, and a default read from a module that
    // exists as JavaScript only. That module's own import is written in a
    // JavaScript file, so it names the JavaScript file.
    await writeFile(
      join(tables, "suffix.ts"),
      'export const suffix = "the TypeScript file";\n',
    );
    await writeFile(
      join(tables, "suffix.js"),
      'export const suffix = "the JavaScript file";\n',
    );
    await writeFile(
      join(tables, "labels.js"),
      'import { suffix } from "./suffix.js";\nexport const label = "label of " + suffix;\n',
    );
    await writeFile(
      join(tables, "users.ts"),
      'import { table, uuid, text } from "symmetria";\n// @ts-ignore: no declarations\nimport { label } from "./labels.js";\n\nexport const users = table({\n  id: uuid.v4.brand("UserId"),\n  email: text.unique,\n  name: text.default(label),\n  addedToday: text.nullable,\n});\n',
    );

    const generated = await run(directory, "generate", "initial");
    const up = await readFile(
      join(directory, "migrations/000001_initial/up.sql"),
      "utf8",
    ).catch(() => "");

    expect([generated.exitCode, generated.stderr]).toEqual([0, ""]);
    // The schema of the sources, through the config's import and through
    // the schema's own: the new column is there.
    expect(up).toContain('"added_today" text');
    // A JavaScript file without a TypeScript one beside it is still read,
    // and its own imports are left as the runtime resolves them.
    expect(up).toContain("label of the JavaScript file");
  }));

test("init writes the rules for coding agents into AGENTS.md and the agent files a project has", () =>
  withMigrationDirectory(async (directory) => {
    const text = (root: string, file: string) =>
      readFile(join(root, file), "utf8");

    // A fresh project: AGENTS.md alone, and no file of a tool it does not use.
    const fresh = join(directory, "fresh");
    await mkdir(fresh);
    const first = await run(fresh, "init");

    expect(first.exitCode, first.stderr).toBe(0);
    expect(first.stdout).toContain("\nAgent rules\n  AGENTS.md created\n");
    expect(await text(fresh, "AGENTS.md")).toBe(`${agentBlock}\n`);
    expect((await readdir(fresh)).sort()).toEqual([
      ".env.example",
      "AGENTS.md",
      "src",
      "symmetria.config.ts",
    ]);

    // Running it again changes nothing and says so.
    const again = await run(fresh, "init", "--json");

    expect(JSON.parse(again.stdout)).toMatchObject({
      files: [],
      agents: [{ file: "AGENTS.md", action: "unchanged" }],
    });
    expect((await run(fresh, "init")).stdout).toBe(
      "Existing project files preserved; nothing to create.\n",
    );
    expect(await text(fresh, "AGENTS.md")).toBe(`${agentBlock}\n`);

    // Files the project has: the block goes after what they hold, and
    // nothing else in them changes.
    const used = join(directory, "used");
    await mkdir(join(used, ".cursor/rules"), { recursive: true });
    await mkdir(join(used, ".github"));
    await writeFile(join(used, "AGENTS.md"), "# Team rules\n\nUse pnpm.\n");
    await writeFile(join(used, "CLAUDE.md"), "# Claude\r\n\r\nBe brief.\r\n");
    await writeFile(join(used, ".cursorrules"), "Prefer early returns.");
    await writeFile(join(used, ".github/copilot-instructions.md"), "");
    await writeFile(join(used, ".windsurfrules"), "Small commits.\n");
    await writeFile(join(used, "GEMINI.md"), "# Gemini\n");
    await writeFile(join(used, ".rules"), "Zed reads this file first.\n");
    const result = await run(used, "init", "--json");

    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).agents).toEqual([
      { file: "AGENTS.md", action: "updated" },
      { file: "CLAUDE.md", action: "updated" },
      { file: ".cursor/rules/symmetria.mdc", action: "created" },
      { file: ".cursorrules", action: "updated" },
      { file: ".github/copilot-instructions.md", action: "updated" },
      { file: ".windsurfrules", action: "updated" },
      { file: "GEMINI.md", action: "updated" },
      { file: ".rules", action: "updated" },
    ]);
    expect(await text(used, "GEMINI.md")).toBe(`# Gemini\n\n${agentBlock}\n`);
    expect(await text(used, ".rules")).toBe(
      `Zed reads this file first.\n\n${agentBlock}\n`,
    );
    expect(await text(used, "AGENTS.md")).toBe(
      `# Team rules\n\nUse pnpm.\n\n${agentBlock}\n`,
    );
    // A file with Windows line endings keeps them.
    expect(await text(used, "CLAUDE.md")).toBe(
      `# Claude\r\n\r\nBe brief.\r\n\r\n${agentBlock.replaceAll("\n", "\r\n")}\r\n`,
    );
    expect(await text(used, ".cursorrules")).toBe(
      `Prefer early returns.\n\n${agentBlock}\n`,
    );
    expect(await text(used, ".github/copilot-instructions.md")).toBe(
      `${agentBlock}\n`,
    );
    // A Cursor rule of its own, applied always.
    expect(await text(used, ".cursor/rules/symmetria.mdc")).toBe(
      `---\ndescription: Symmetria rules for PostgreSQL queries, schema and migrations\nalwaysApply: true\n---\n\n${agentBlock}\n`,
    );

    // --no-ai: the scaffold without any agent file.
    const without = join(directory, "without");
    await mkdir(without);
    await writeFile(join(without, "CLAUDE.md"), "# Claude\n");
    const skipped = await run(without, "init", "--no-ai", "--json");

    expect(JSON.parse(skipped.stdout).agents).toEqual([]);
    expect(await text(without, "CLAUDE.md")).toBe("# Claude\n");
    expect(await readdir(without)).not.toContain("AGENTS.md");

    // --ai all: every tool's file, also in a project that shows no sign of them.
    const all = join(directory, "all");
    await mkdir(all);
    const forced = await run(all, "init", "--ai", "all", "--json");

    expect(JSON.parse(forced.stdout).agents).toEqual([
      { file: "AGENTS.md", action: "created" },
      { file: "CLAUDE.md", action: "created" },
      { file: ".cursor/rules/symmetria.mdc", action: "created" },
      { file: ".github/copilot-instructions.md", action: "created" },
      { file: ".windsurfrules", action: "created" },
      { file: "GEMINI.md", action: "created" },
      { file: ".rules", action: "created" },
    ]);
    // A list names exactly the files to write.
    const one = join(directory, "one");
    await mkdir(one);

    expect(
      JSON.parse(
        (await run(one, "init", "--ai", "claude, copilot", "--json")).stdout,
      ).agents.map(({ file }: { file: string }) => file),
    ).toEqual(["CLAUDE.md", ".github/copilot-instructions.md"]);

    // A CLAUDE.md that imports AGENTS.md gets the rules through it.
    const imported = join(directory, "imported");
    await mkdir(imported);
    await writeFile(join(imported, "CLAUDE.md"), "See @AGENTS.md first.\n");
    await run(imported, "init");
    expect(await text(imported, "CLAUDE.md")).toBe("See @AGENTS.md first.\n");
    expect(await text(imported, "AGENTS.md")).toContain(AGENT_BLOCK_START);

    // Claude Code reads AGENTS.md where there is no CLAUDE.md: a .claude
    // directory alone gets none. Its own CLAUDE.md, where one exists, takes
    // the place of AGENTS.md for Claude, so it gets the block.
    const settingsOnly = join(directory, "settings-only");
    await mkdir(join(settingsOnly, ".claude"), { recursive: true });
    await writeFile(join(settingsOnly, ".claude/settings.json"), "{}\n");
    expect(
      JSON.parse((await run(settingsOnly, "init", "--json")).stdout).agents,
    ).toEqual([{ file: "AGENTS.md", action: "created" }]);
    expect(await readdir(join(settingsOnly, ".claude"))).toEqual([
      "settings.json",
    ]);

    const nested = join(directory, "nested-claude");
    await mkdir(join(nested, ".claude"), { recursive: true });
    await writeFile(join(nested, ".claude/CLAUDE.md"), "# Claude\n");
    expect(
      JSON.parse((await run(nested, "init", "--json")).stdout).agents,
    ).toEqual([
      { file: "AGENTS.md", action: "created" },
      { file: ".claude/CLAUDE.md", action: "updated" },
    ]);
    await writeFile(join(nested, ".claude/CLAUDE.md"), "@../AGENTS.md\n");
    expect(
      JSON.parse((await run(nested, "agents", "--json")).stdout).files,
    ).toEqual([{ file: "AGENTS.md", action: "unchanged" }]);

    for (const [argumentsList, message] of [
      [
        ["init", "--ai", "claud"],
        'symmetria: --ai takes agents, claude, cursor, copilot, windsurf, gemini, zed or all, separated by commas; received "claud" (did you mean claude?)\n',
      ],
      [
        ["init", "--ai", "all", "--no-ai"],
        "symmetria: choose either --ai or --no-ai\n",
      ],
      [["agents", "--no-ai"], "symmetria: --no-ai is an init option\n"],
      [["status", "--ai", "all"], "symmetria: --ai is an init/agents option\n"],
    ] as const) {
      expect(await run(one, ...argumentsList)).toMatchObject({
        exitCode: 1,
        stdout: "",
        stderr: message,
      });
    }
  }));

test("agents refreshes the block a project's agent files hold and leaves the rest of each file alone", () =>
  withMigrationDirectory(async (directory) => {
    const stale = `${AGENT_BLOCK_START}\n## Symmetria\n\nRules of an earlier release.\n${AGENT_BLOCK_END}`;
    const before = "# Team rules\n\nUse pnpm.\n\n";
    const after = "\n\n## Deploys\n\nOn Fridays, never.\n";

    await writeFile(join(directory, "AGENTS.md"), `${before}${stale}${after}`);
    await writeFile(join(directory, "CLAUDE.md"), "# Claude\n");

    const refreshed = await run(directory, "agents");

    expect(refreshed).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "Agent rules\n  AGENTS.md updated\n  CLAUDE.md updated\n",
    });
    // The block is replaced where it stands.
    expect(await readFile(join(directory, "AGENTS.md"), "utf8")).toBe(
      `${before}${agentBlock}${after}`,
    );
    expect(await readFile(join(directory, "CLAUDE.md"), "utf8")).toBe(
      `# Claude\n\n${agentBlock}\n`,
    );

    const repeated = await run(directory, "agents", "--json");

    expect(JSON.parse(repeated.stdout)).toEqual({
      directory: await realpath(directory),
      files: [
        { file: "AGENTS.md", action: "unchanged" },
        { file: "CLAUDE.md", action: "unchanged" },
      ],
    });
    expect(await readFile(join(directory, "AGENTS.md"), "utf8")).toBe(
      `${before}${agentBlock}${after}`,
    );

    // It works without a config, in a directory given by name, and --ai
    // names the files as it does for init.
    const other = join(directory, "service");
    await mkdir(other);
    const named = await run(directory, "agents", "service", "--ai", "cursor");

    expect(named.stdout).toBe(
      "Agent rules\n  .cursor/rules/symmetria.mdc created\n",
    );
    expect(await readdir(other)).toEqual([".cursor"]);
    expect(await run(directory, "agents", "nowhere")).toMatchObject({
      exitCode: 1,
      stderr:
        'symmetria: agents writes into a project directory, and "nowhere" is not one\n',
    });

    // A block whose marks are damaged is not guessed at: that file is left
    // as it is and named with what to do, the others are written, and the
    // exit code is 1. init creates the project all the same.
    const damaged = `# Notes\n\n${AGENT_BLOCK_START}\nhalf a block\n`;
    const reason = `AGENTS.md not written: it holds a damaged Symmetria block: the lines "${AGENT_BLOCK_START}" and "${AGENT_BLOCK_END}" must each stand once, the first above the second. Restore the two lines or delete the block, then run "symmetria agents" again.`;
    const broken = join(directory, "broken");
    await mkdir(broken);
    await writeFile(join(broken, "AGENTS.md"), damaged);
    await writeFile(join(broken, "CLAUDE.md"), "# Claude\n");

    expect(await run(broken, "agents")).toEqual({
      exitCode: 1,
      stderr: "",
      stdout: `Agent rules\n  ${reason}\n  CLAUDE.md updated\n`,
    });
    expect(await readFile(join(broken, "AGENTS.md"), "utf8")).toBe(damaged);
    expect(await readFile(join(broken, "CLAUDE.md"), "utf8")).toBe(
      `# Claude\n\n${agentBlock}\n`,
    );
    expect((await readdir(broken)).sort()).toEqual(["AGENTS.md", "CLAUDE.md"]);

    const initialized = await run(broken, "init");

    expect(initialized.exitCode).toBe(1);
    expect(initialized.stderr).toBe("");
    expect(initialized.stdout).toStartWith(
      `Created\n  src/database/tables/users.ts\n  src/database/schema.ts\n  src/database/index.ts\n  symmetria.config.ts\n  .env.example\n\nAgent rules\n  ${reason}\n\nNext\n`,
    );
    expect(await readFile(join(broken, "AGENTS.md"), "utf8")).toBe(damaged);
    expect(
      JSON.parse((await run(broken, "agents", "--json")).stdout).files,
    ).toEqual([
      {
        file: "AGENTS.md",
        action: "failed",
        reason: reason.slice("AGENTS.md not written: ".length),
      },
      { file: "CLAUDE.md", action: "unchanged" },
    ]);
  }));

test("an agent file that is not UTF-8 text is left as it is, byte for byte, and the others are written", () =>
  withMigrationDirectory(async (directory) => {
    const bytes = (file: string) => readFile(join(directory, file));
    // Windows PowerShell 5 writes UTF-16 with `>`; an editor may save Windows-1252.
    const utf16 = Buffer.from([
      0xff,
      0xfe,
      ...Buffer.from("# Team rules\r\n", "utf16le"),
    ]);
    const bare = Buffer.from("# Team rules\n", "utf16le");
    const latin = Buffer.from([
      ...Buffer.from("# caf"),
      0xe9,
      ...Buffer.from(" rules\n"),
    ]);
    // A UTF-8 byte order mark is fine and stays where it is.
    const marked = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("# Zed\n")]);

    await writeFile(join(directory, "AGENTS.md"), utf16);
    await writeFile(join(directory, "CLAUDE.md"), latin);
    await writeFile(join(directory, "GEMINI.md"), bare);
    await writeFile(join(directory, ".rules"), marked);
    await writeFile(join(directory, ".windsurfrules"), "Small commits.\n");

    const result = await run(directory, "agents");
    const again = 'Save it as UTF-8, then run "symmetria agents" again.';

    expect(result).toEqual({
      exitCode: 1,
      stderr: "",
      stdout: [
        "Agent rules",
        `  AGENTS.md not written: it is UTF-16 text, not UTF-8 (Windows PowerShell 5 writes that with ">"), and adding the rules would damage it. ${again}`,
        `  CLAUDE.md not written: it is not UTF-8 text (it holds bytes of another encoding, such as Windows-1252), and adding the rules would damage it. ${again}`,
        "  .windsurfrules updated",
        `  GEMINI.md not written: it holds NUL bytes, so it is not UTF-8 text (UTF-16 without a byte order mark, or not text at all), and adding the rules would damage it. ${again}`,
        "  .rules updated",
        "",
      ].join("\n"),
    });
    expect(await bytes("AGENTS.md")).toEqual(utf16);
    expect(await bytes("CLAUDE.md")).toEqual(latin);
    expect(await bytes("GEMINI.md")).toEqual(bare);
    expect(await bytes(".rules")).toEqual(
      Buffer.concat([marked, Buffer.from(`\n${agentBlock}\n`)]),
    );
    expect(await readFile(join(directory, ".windsurfrules"), "utf8")).toBe(
      `Small commits.\n\n${agentBlock}\n`,
    );

    // init: the same, and the project is created.
    const initialized = await run(directory, "init", "--json");

    expect(initialized.exitCode).toBe(1);
    expect(JSON.parse(initialized.stdout)).toMatchObject({
      files: [
        "src/database/tables/users.ts",
        "src/database/schema.ts",
        "src/database/index.ts",
        "symmetria.config.ts",
        ".env.example",
      ],
      agents: [
        { file: "AGENTS.md", action: "failed" },
        { file: "CLAUDE.md", action: "failed" },
        { file: ".windsurfrules", action: "unchanged" },
        { file: "GEMINI.md", action: "failed" },
        { file: ".rules", action: "unchanged" },
      ],
    });
    expect(await bytes("AGENTS.md")).toEqual(utf16);
  }));

test("a directory with an agent file's name, a link out of the project and a file that cannot be written stop nothing else", () =>
  withMigrationDirectory(async (directory) => {
    // Directories that only have the name of a rules file: a note, and init
    // creates the project as it did before it wrote agent files.
    const named = join(directory, "named");

    for (const name of [".rules", ".cursorrules", "GEMINI.md", "CLAUDE.md"]) {
      await mkdir(join(named, name), { recursive: true });
      await writeFile(join(named, name, "lint.yml"), "x: 1\n");
    }

    const initialized = await run(named, "init");

    expect(initialized.exitCode, initialized.stderr).toBe(0);
    expect(initialized.stdout).toContain(
      [
        "Agent rules",
        "  AGENTS.md created",
        "  CLAUDE.md skipped: it is a directory, not a file.",
        "  .cursorrules skipped: it is a directory, not a file.",
        "  GEMINI.md skipped: it is a directory, not a file.",
        "  .rules skipped: it is a directory, not a file.",
        "",
        "Next",
      ].join("\n"),
    );
    expect(await readdir(join(named, "src/database"))).toContain("schema.ts");
    expect(await readdir(join(named, ".rules"))).toEqual(["lint.yml"]);
    // Asked for by name, such a path is a failure, after the rest is written.
    expect(await run(named, "agents", "--ai", "zed,gemini,copilot")).toEqual({
      exitCode: 1,
      stderr: "",
      stdout: [
        "Agent rules",
        "  AGENTS.md unchanged",
        "  .github/copilot-instructions.md created",
        '  GEMINI.md not written: it is a directory, not a file. Remove or rename it, then run "symmetria agents" again.',
        '  .rules not written: it is a directory, not a file. Remove or rename it, then run "symmetria agents" again.',
        "",
      ].join("\n"),
    });

    // AGENTS.md itself as a directory: reported, and the project is created.
    const taken = join(directory, "taken");
    await mkdir(join(taken, "AGENTS.md"), { recursive: true });
    const refused = await run(taken, "init");

    expect(refused.exitCode).toBe(1);
    expect(refused.stdout).toContain(
      'Agent rules\n  AGENTS.md not written: it is a directory, not a file. Remove or rename it, then run "symmetria agents" again.\n',
    );
    expect(await readdir(taken)).toContain("symmetria.config.ts");

    // A place nothing can be created in: `.cursor/rules` is a file.
    const flat = join(directory, "flat");
    await mkdir(join(flat, ".cursor"), { recursive: true });
    await writeFile(join(flat, ".cursor/rules"), "one file\n");

    expect(await run(flat, "agents", "--ai", "all")).toEqual({
      exitCode: 1,
      stderr: "",
      stdout: [
        "Agent rules",
        "  AGENTS.md created",
        "  CLAUDE.md created",
        '  .cursor/rules/symmetria.mdc not written: .cursor/rules is a file, so nothing can be created in it. Remove or rename .cursor/rules, then run "symmetria agents" again.',
        "  .github/copilot-instructions.md created",
        "  .windsurfrules created",
        "  GEMINI.md created",
        "  .rules created",
        "",
      ].join("\n"),
    });
    expect(await readFile(join(flat, ".cursor/rules"), "utf8")).toBe(
      "one file\n",
    );

    // Without --ai, a path nothing stands at is of no interest, whatever is
    // in its way: a file named .github, links that lead out to nothing.
    const plain = join(directory, "plain");
    await mkdir(join(directory, "elsewhere"));
    await mkdir(plain);
    await writeFile(join(plain, ".github"), "not a directory\n");
    await symlink(join(directory, "elsewhere"), join(plain, ".claude"));
    await symlink(join(directory, "elsewhere/none"), join(plain, ".rules"));

    expect(await run(plain, "agents")).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "Agent rules\n  AGENTS.md created\n",
    });
    expect(await readdir(join(directory, "elsewhere"))).toEqual([]);

    // Links. One that stays in the project is followed, and two names of
    // one file get the block once; one that leads out is left alone, also
    // through a linked directory and when its target does not exist.
    const outside = join(directory, "outside");
    const linked = join(directory, "linked");
    await mkdir(join(outside, "github"), { recursive: true });
    await mkdir(join(linked, "docs"), { recursive: true });
    await writeFile(join(outside, "shared.md"), "# Shared by every project\n");
    await writeFile(join(outside, "github/copilot-instructions.md"), "c\n");
    await writeFile(join(linked, "docs/rules.md"), "# Rules\n");
    await symlink(join("docs", "rules.md"), join(linked, "AGENTS.md"));
    await symlink("AGENTS.md", join(linked, "CLAUDE.md"));
    await symlink(join(outside, "shared.md"), join(linked, "GEMINI.md"));
    await symlink(join(outside, "github"), join(linked, ".github"));
    await symlink(join(outside, "missing.md"), join(linked, ".rules"));
    await symlink("new-rules.md", join(linked, ".windsurfrules"));

    const out = (await realpath(outside)).replaceAll("\\", "/");
    const left = (target: string) =>
      `it is a link that leads out of the project, to ${out}/${target}, and only files inside the project are written. Replace the link with a file to keep the rules here.`;
    const links = await run(linked, "agents", "--ai", "all");

    expect({
      ...links,
      stdout: links.stdout.replaceAll("\\", "/"),
    }).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: [
        "Agent rules",
        "  AGENTS.md updated",
        "  CLAUDE.md skipped: it is the same file as AGENTS.md, which carries the rules.",
        "  .cursor/rules/symmetria.mdc created",
        `  .github/copilot-instructions.md skipped: ${left("github/copilot-instructions.md")}`,
        "  .windsurfrules created",
        `  GEMINI.md skipped: ${left("shared.md")}`,
        `  .rules skipped: ${left("missing.md")}`,
        "",
      ].join("\n"),
    });
    expect(await readFile(join(linked, "docs/rules.md"), "utf8")).toBe(
      `# Rules\n\n${agentBlock}\n`,
    );
    expect(await readFile(join(linked, "new-rules.md"), "utf8")).toBe(
      `${agentBlock}\n`,
    );
    expect(await readFile(join(outside, "shared.md"), "utf8")).toBe(
      "# Shared by every project\n",
    );
    expect(
      await readFile(join(outside, "github/copilot-instructions.md"), "utf8"),
    ).toBe("c\n");
    expect((await readdir(outside)).sort()).toEqual(["github", "shared.md"]);

    // A file that cannot be written or read: named with what to do, after
    // the others are written. (Permissions do not hold back an administrator.)
    if (process.getuid?.() !== 0 && process.platform !== "win32") {
      const locked = join(directory, "locked");
      await mkdir(locked);
      await writeFile(join(locked, "CLAUDE.md"), "# Claude\n");
      await writeFile(join(locked, "GEMINI.md"), "# Gemini\n");
      await chmod(join(locked, "CLAUDE.md"), 0o444);
      await chmod(join(locked, "GEMINI.md"), 0o000);

      const partial = await run(locked, "init");

      await chmod(join(locked, "GEMINI.md"), 0o644);
      expect(partial.exitCode).toBe(1);
      expect(partial.stderr).toBe("");
      expect(partial.stdout).toContain(
        [
          "Agent rules",
          "  AGENTS.md created",
          '  CLAUDE.md not written: it could not be written (EACCES: permission denied). Make it writable, then run "symmetria agents" again.',
          '  GEMINI.md not written: it cannot be read (EACCES). Allow reading and writing it, then run "symmetria agents" again.',
          "",
          "Next",
        ].join("\n"),
      );
      expect(await readFile(join(locked, "CLAUDE.md"), "utf8")).toBe(
        "# Claude\n",
      );
      expect(await readdir(locked)).toContain("symmetria.config.ts");
    }
  }));

test("a file that carries the block is brought up to date whatever --ai names, and an import counts only as Claude Code reads it", () =>
  withMigrationDirectory(async (directory) => {
    const stale = `${AGENT_BLOCK_START}\n## Symmetria\n\nRules of an earlier release.\n${AGENT_BLOCK_END}\n`;
    const states = async (root: string, files: readonly string[]) =>
      Promise.all(
        files.map(async (file) => {
          const text = await readFile(join(root, file), "utf8");

          return text.includes("earlier release")
            ? "stale"
            : text.includes(agentBlock)
              ? "current"
              : "none";
        }),
      );

    // CLAUDE.md got the block, then an import of AGENTS.md; .claude/CLAUDE.md
    // got it before a root CLAUDE.md existed; the rest came from --ai all.
    const project = join(directory, "project");
    const files = [
      "AGENTS.md",
      "CLAUDE.md",
      ".claude/CLAUDE.md",
      ".cursor/rules/symmetria.mdc",
      ".github/copilot-instructions.md",
      ".windsurfrules",
      "GEMINI.md",
      ".rules",
    ];

    for (const file of files) {
      await mkdir(join(project, file, ".."), { recursive: true });
      await writeFile(
        join(project, file),
        `${file === "CLAUDE.md" ? "@AGENTS.md\n\n" : ""}${stale}`,
      );
    }

    expect(await run(project, "agents", "--ai", "agents")).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: `Agent rules\n${files.map((file) => `  ${file} updated\n`).join("")}`,
    });
    expect(await states(project, files)).toEqual(files.map(() => "current"));

    // Without the block, a file --ai does not name is not touched.
    await writeFile(join(project, "GEMINI.md"), "# Gemini\n");
    await writeFile(join(project, ".rules"), stale);
    expect((await run(project, "agents", "--ai", "agents")).stdout).toBe(
      `Agent rules\n${files.map((file) => (file === "GEMINI.md" ? "" : `  ${file} ${file === ".rules" ? "updated" : "unchanged"}\n`)).join("")}`,
    );
    expect(await readFile(join(project, "GEMINI.md"), "utf8")).toBe(
      "# Gemini\n",
    );

    // init --no-ai touches none of them.
    await writeFile(join(project, "AGENTS.md"), stale);
    expect((await run(project, "init", "--no-ai", "--json")).exitCode).toBe(0);
    expect(await states(project, ["AGENTS.md"])).toEqual(["stale"]);

    // What counts as CLAUDE.md importing AGENTS.md: the import as Claude
    // Code follows it, also at the end of a sentence; not one in a fenced
    // code block or a code span, an address, or another file.
    for (const [text, imports] of [
      ["@AGENTS.md\n", true],
      ["@./AGENTS.md\n", true],
      ["See @AGENTS.md for the rules.\n", true],
      ["The rules are in @AGENTS.md.\n", true],
      ["Read @AGENTS.md, then ask.\n", true],
      ["Example of an import:\n```\n@AGENTS.md\n```\n", false],
      ["~~~md\n@AGENTS.md\n~~~\n", false],
      ["Never write `@AGENTS.md` here.\n", false],
      ["mail bob@AGENTS.md now\n", false],
      ["@docs/AGENTS.md\n", false],
      ["@AGENTS.md.bak\n", false],
      ["@AGENTS.mdx\n", false],
      ["@agents.md\n", false],
      // A fence that never closes hides nothing.
      ["```\nan example without an end\n\n@AGENTS.md\n", true],
    ] as const) {
      const claude = join(directory, `claude-${randomUUID()}`);
      await mkdir(claude);
      await writeFile(join(claude, "CLAUDE.md"), text);

      expect([
        text,
        JSON.parse((await run(claude, "agents", "--json")).stdout).files,
      ]).toEqual([
        text,
        [
          { file: "AGENTS.md", action: "created" },
          ...(imports ? [] : [{ file: "CLAUDE.md", action: "updated" }]),
        ],
      ]);
    }
  }));

test("the agent block is put in place of an earlier one, or after a file's own text", () => {
  expect(withAgentBlock(undefined, "AGENTS.md")).toEqual({
    action: "created",
    text: `${agentBlock}\n`,
  });
  expect(withAgentBlock("", "AGENTS.md").text).toBe(`${agentBlock}\n`);
  expect(withAgentBlock("# Mine", "AGENTS.md")).toEqual({
    action: "updated",
    text: `# Mine\n\n${agentBlock}\n`,
  });
  // Text after the block stays after it, with its own spacing.
  expect(
    withAgentBlock(
      `a\n${AGENT_BLOCK_START}\nold\n${AGENT_BLOCK_END}\n\n\nb`,
      "AGENTS.md",
    ).text,
  ).toBe(`a\n${agentBlock}\n\n\nb`);
  expect(withAgentBlock(`${agentBlock}\n`, "AGENTS.md").action).toBe(
    "unchanged",
  );

  for (const damaged of [
    `${AGENT_BLOCK_END}\n${AGENT_BLOCK_START}`,
    `${agentBlock}\n${agentBlock}`,
    AGENT_BLOCK_END,
    `${AGENT_BLOCK_START}\n${AGENT_BLOCK_START}\nrules\n${AGENT_BLOCK_END}\n${AGENT_BLOCK_END}`,
  ]) {
    expect(() => withAgentBlock(damaged, "CLAUDE.md")).toThrow(
      "symmetria: CLAUDE.md holds a damaged Symmetria block",
    );
  }

  // Short enough to sit in a file people also read, and one block only.
  expect(agentBlock.split("\n").length).toBeLessThanOrEqual(40);
  expect(agentBlock.split(AGENT_BLOCK_START)).toHaveLength(2);
});

test("only the text between the two marks changes: every character outside the block stays", () => {
  const stale = `${AGENT_BLOCK_START}\nold rules\n${AGENT_BLOCK_END}`;
  const windows = agentBlock.replaceAll("\n", "\r\n");
  const after = (text: string) => withAgentBlock(text, "AGENTS.md").text;

  // A new block goes after the file's text as that text stands: trailing
  // spaces (a Markdown hard break), empty lines and a missing last line
  // break are kept, and only what parts the block from the text is added.
  for (const [text, added] of [
    ["# Notes\n", "\n"],
    ["# Notes", "\n\n"],
    ["# Notes\n\n", ""],
    ["# Notes\n\n\n\n", ""],
    ["Last line with a hard break  \n", "\n"],
    ["Last line with a hard break  \n\n\n", ""],
    ["Last line with a hard break  ", "\n\n"],
    ["    code at the end\n\t\n", ""],
    ["text\n  ", "\n"],
    ["\n", ""],
    ["  \n", ""],
  ] as const) {
    expect([text, after(text)]).toEqual([
      text,
      `${text}${added}${agentBlock}\n`,
    ]);
  }

  // A file with Windows line endings gets the block with them; the block
  // takes the line endings the file uses most.
  expect(after("# Notes\r\n\r\nBe brief.")).toBe(
    `# Notes\r\n\r\nBe brief.\r\n\r\n${windows}\r\n`,
  );
  expect(after("# Notes\r\n")).toBe(`# Notes\r\n\r\n${windows}\r\n`);
  expect(after("one\ntwo\nthree\r\n")).toBe(
    `one\ntwo\nthree\r\n\n${agentBlock}\n`,
  );
  expect(
    after(`# Top\r\n\r\n${stale.replaceAll("\n", "\r\n")}\r\n\r\ntail\r\n`),
  ).toBe(`# Top\r\n\r\n${windows}\r\n\r\ntail\r\n`);
  // A byte order mark stays the first character, also in a file that holds
  // nothing else, and the mark of a block on the first line is found.
  expect(after("\uFEFF# Notes\n")).toBe(`\uFEFF# Notes\n\n${agentBlock}\n`);
  expect(after("\uFEFF")).toBe(`\uFEFF${agentBlock}\n`);
  expect(after(`\uFEFF${stale}\ntail\n`)).toBe(`\uFEFF${agentBlock}\ntail\n`);

  // A mark is a whole line of its own. Named in a sentence, with other
  // text on its line, or inside a fenced code block, it is the file's text:
  // nothing between two such mentions is replaced.
  for (const text of [
    `Symmetria keeps its rules between \`${AGENT_BLOCK_START}\` and \`${AGENT_BLOCK_END}\`; do not edit them.\n\n## Deploy\nAsk Dana first.\n`,
    `The block begins with \`${AGENT_BLOCK_START}\`.\n`,
    `intro ${AGENT_BLOCK_START} old ${AGENT_BLOCK_END} outro\n`,
    `Docs:\n\`\`\`md\n${stale}\n\`\`\`\n`,
    `~~~~\n${AGENT_BLOCK_START}\n~~~\nstill the example\n${AGENT_BLOCK_END}\n~~~~\n`,
    "<!-- SYMMETRIA:START -->\nold\n<!-- SYMMETRIA:END -->\n",
  ]) {
    expect([text, after(text)]).toEqual([text, `${text}\n${agentBlock}\n`]);
    // The next run finds the block it wrote, and only that one.
    expect(withAgentBlock(after(text), "AGENTS.md").action).toBe("unchanged");
  }

  // A block below such an example is the one that is replaced.
  expect(after(`Docs:\n\`\`\`md\n${stale}\n\`\`\`\n\n${stale}\nafter\n`)).toBe(
    `Docs:\n\`\`\`md\n${stale}\n\`\`\`\n\n${agentBlock}\nafter\n`,
  );
  // Spaces and tabs around a mark leave it a mark, and stay.
  expect(
    after(
      `- list\n  ${AGENT_BLOCK_START}\t\n  old\n  ${AGENT_BLOCK_END}  \n- more\n`,
    ),
  ).toBe(`- list\n  ${agentBlock}  \n- more\n`);
  // A fence that is never closed is no fence: the block written after it
  // is found again, and the file does not grow with every run.
  const open = "```\nan example without an end\n";

  expect(after(open)).toBe(`${open}\n${agentBlock}\n`);
  expect(withAgentBlock(after(open), "AGENTS.md").action).toBe("unchanged");
});

test("init uses the schema module pull wrote: at its default path, at ./schema.ts of earlier releases, and with its unmanaged list", () =>
  withMigrationDirectory(async (directory) => {
    const pulled = (extra = "") =>
      `// Generated by symmetria pull from schema "public".\n\nimport { int, schema, table, text } from "symmetria";\n\nexport const appSchema = schema({\n  accounts: table({ id: int.auto, name: text }),\n});\n${extra}`;
    const project = async (name: string, path: string, source: string) => {
      const root = join(directory, name);

      await mkdir(join(root, path, ".."), { recursive: true });
      await writeFile(join(root, path), source);
      await writeFile(
        join(root, "tsconfig.json"),
        JSON.stringify({ extends: resolve("tsconfig.json") }),
      );

      return root;
    };

    // The path pull writes to by default is the one init reads.
    const current = await project(
      "current",
      "src/database/schema.ts",
      pulled(),
    );
    const first = await run(current, "init");

    expect(first.exitCode, first.stderr).toBe(0);
    // No starter table and no second schema; the steps are those of a
    // database that exists.
    expect(first.stdout).toBe(
      [
        "Created",
        "  src/database/index.ts",
        "  symmetria.config.ts",
        "  .env.example",
        "",
        "Agent rules",
        "  AGENTS.md created",
        "",
        "Next",
        "  Set DATABASE_URL (see .env.example)",
        '  Review src/database/schema.ts, which pull wrote (lines marked "pull:")',
        "  Match the schema with the database, then record it as the baseline:",
        "  bunx --bun --package symmetria-kit symmetria drift --strict",
        "  bunx --bun --package symmetria-kit symmetria generate initial",
        "  bunx --bun --package symmetria-kit symmetria adopt",
        "",
      ].join("\n"),
    );
    expect((await readdir(join(current, "src/database"))).sort()).toEqual([
      "index.ts",
      "schema.ts",
    ]);

    // A module of an earlier release's default path is used where it is.
    const legacy = await project("legacy", "schema.ts", pulled());
    const second = await run(legacy, "init", "--json");

    expect(second.exitCode, second.stderr).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({
      files: ["src/database/index.ts", "symmetria.config.ts", ".env.example"],
      schema: "schema.ts",
    });
    expect(
      await readFile(join(legacy, "symmetria.config.ts"), "utf8"),
    ).toContain('import { appSchema } from "./schema.ts";');
    expect(
      await readFile(join(legacy, "src/database/index.ts"), "utf8"),
    ).toContain('import { appSchema } from "../../schema.ts";');
    expect(await readdir(join(legacy, "src/database"))).toEqual(["index.ts"]);

    const inspected = await run(legacy, "inspect", "--json");

    expect(inspected.exitCode, inspected.stderr).toBe(0);
    expect(JSON.parse(inspected.stdout).tables[0].name).toBe("accounts");

    // A ./schema.ts that pull did not write is the application's own file.
    const own = await project(
      "own",
      "schema.ts",
      "export const appSchema = {};\n",
    );

    expect(
      JSON.parse((await run(own, "init", "--json")).stdout).files,
    ).toContain("src/database/schema.ts");

    // What the schema cannot declare goes from the module to the config.
    const listed = await project(
      "listed",
      "src/database/schema.ts",
      pulled(
        '\nexport const unmanaged = [\n  { table: "accounts", constraint: "accounts_pair_fkey" },\n];\n',
      ),
    );

    expect((await run(listed, "init")).exitCode).toBe(0);
    expect(await readFile(join(listed, "symmetria.config.ts"), "utf8")).toBe(
      'import { defineMigrationConfig } from "symmetria-kit";\nimport { appSchema, unmanaged } from "./src/database/schema.ts";\n\nexport default defineMigrationConfig({\n  schema: appSchema,\n  unmanaged,\n  directory: "./migrations",\n  databaseUrl: process.env.DATABASE_URL,\n});\n',
    );
    // Read as code: a comment or a string that mentions it exports nothing.
    expect(exportsValue("export const unmanaged = [];", "unmanaged")).toBe(
      true,
    );
    expect(
      exportsValue(
        "const list = [];\nexport { list as unmanaged };",
        "unmanaged",
      ),
    ).toBe(true);
    expect(
      exportsValue(
        '// export const unmanaged = [];\nexport const s = "export const unmanaged";\nexport type unmanaged = string;',
        "unmanaged",
      ),
    ).toBe(false);
  }));

test("diff --check exits with code 1 while the schema has changes that no migration covers", () =>
  withMigrationDirectory(async (directory) => {
    const save = (model: { $snapshot: () => unknown }) =>
      writeFile(
        join(directory, "symmetria.config.ts"),
        `export default ${JSON.stringify({ schema: model.$snapshot(), directory: "migrations" })};`,
      );
    const LINE =
      'The schema has changes that no migration covers: run "symmetria generate <name>" and commit the migration (diff --check exits with code 1 until then).';

    await save(schema({ records: { id: int } }));

    // Without the flag diff only reports, as before.
    expect((await run(directory, "diff")).exitCode).toBe(0);

    const pending = await run(directory, "diff", "--check");

    expect(pending.exitCode).toBe(1);
    expect(pending.stderr).toBe("");
    expect(pending.stdout).toContain("  + records\n");
    expect(pending.stdout).toEndWith(`\n${LINE}\n`);

    // The exit code says the same for SQL and JSON, whose output stays as it is.
    const sql = await run(directory, "diff", "--check", "--sql");

    expect(sql.exitCode).toBe(1);
    expect(sql.stdout).toBe((await run(directory, "diff", "--sql")).stdout);
    expect(sql.stdout).toStartWith('CREATE TABLE "records"');

    const json = await run(directory, "diff", "--check", "--json");

    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.stdout).up).toHaveLength(1);

    expect((await run(directory, "generate", "initial")).exitCode).toBe(0);
    expect(await run(directory, "diff", "--check")).toEqual({
      exitCode: 0,
      stdout: "No schema changes.\n",
      stderr: "",
    });

    // A change after the last migration is caught again.
    await save(schema({ records: { id: int, note: text.nullable } }));
    expect((await run(directory, "diff", "--check")).exitCode).toBe(1);

    // The flag belongs to diff.
    const scoped = await run(directory, "lint", "--check");

    expect(scoped.exitCode).toBe(1);
    expect(scoped.stderr).toContain("symmetria: --check is a diff option");
  }));

test("a config or a schema module that does not load is reported with the file and the line", () =>
  withMigrationDirectory(async (directory) => {
    const real = await realpath(directory);
    const config = join(real, "symmetria.config.ts");
    const module = join(real, "tables.ts");
    const runtime = JSON.stringify(resolve("packages/runtime/src/index.ts"));

    await writeFile(
      join(directory, "symmetria.config.ts"),
      'import { appSchema } from "./tables";\n\nexport default { schema: appSchema, directory: "migrations" };\n',
    );

    const failure = async (source: string) => {
      await writeFile(join(directory, "tables.ts"), source);

      const result = await run(directory, "diff", "--json");

      expect(result.exitCode).toBe(1);

      // The line is the declaration's; the column is the engine's business.
      return (JSON.parse(result.stdout).error.message as string).replace(
        /(\.ts:\d+):\d+/g,
        "$1:_",
      );
    };

    // A builder that was not imported: the error alone names no file.
    expect(
      await failure(
        `import { schema, text } from ${runtime};\n\nexport const appSchema = schema({\n  users: { id: int.auto, name: text },\n});\n`,
      ),
    ).toBe(
      `symmetria: cannot load the config ${config}: int is not defined\n  at ${module}:4:_`,
    );

    // A syntax error, at the place the parser reports (each one, when the
    // parser reports several).
    const syntax = await failure(
      `import { schema, text } from ${runtime};\n\nexport const appSchema = schema({\n  users: { name: text,, },\n});\n`,
    );

    expect(syntax).toStartWith(`symmetria: cannot load the config ${config}: `);
    expect(syntax).toContain(`\n  at ${module}:4:_`);

    // An error of the runtime keeps its words; the line is the declaration
    // that made the call, not the runtime's own.
    expect(
      await failure(
        `import { schema, text } from ${runtime};\n\nexport const appSchema = schema({\n  users: { name: text.named("") },\n});\n`,
      ),
    ).toBe(
      `symmetria: named() expects the column's SQL name\n  at ${module}:4:_ (loading the config ${config})`,
    );

    // A module that is not found: the message names the importing file.
    const absent = await failure('export { appSchema } from "./absent";\n');

    expect(absent).toStartWith(`symmetria: cannot load the config ${config}: `);
    expect(absent).toContain("./absent");
    expect(absent).not.toContain("\n  at ");

    // On stderr the place is its own line, after the message.
    await writeFile(
      join(directory, "tables.ts"),
      "export const appSchema = x;\n",
    );
    expect((await run(directory, "inspect")).stderr).toMatch(
      /^symmetria: cannot load the config .+symmetria\.config\.ts: x is not defined\n {2}at .+tables\.ts:1:\d+\n$/,
    );
  }));

test("the place of a load error is read from Bun's and Node's reports, the project's own code first", () => {
  const config = "/work/app/symmetria.config.ts";

  // Node: a stack of file: URLs; the runtime's frame comes first.
  expect(
    loadErrorLocation(
      {
        stack: [
          "Error: symmetria: named() expects the column's SQL name",
          "    at Object.value (file:///work/app/node_modules/symmetria/dist/core.js:84:55)",
          "    at file:///work/app/src/database/tables/users.ts:5:22",
          "    at ModuleJob.run (node:internal/modules/esm/module_job:413:25)",
        ].join("\n"),
      },
      config,
    ),
  ).toBe("/work/app/src/database/tables/users.ts:5:22");
  // Node: a syntax error opens with the file and the line.
  expect(
    loadErrorLocation(
      {
        stack: [
          "file:///work/app/src/database/schema.ts:5",
          "  email: text.unique,,",
          "                     ^",
          "",
          "SyntaxError [ERR_INVALID_TYPESCRIPT_SYNTAX]: Unexpected token `,`.",
          "    at parseTypeScript (node:internal/modules/typescript:72:36)",
        ].join("\n"),
      },
      config,
    ),
  ).toBe("/work/app/src/database/schema.ts:5");
  // Bun: a module it could not parse has a position and no stack.
  expect(
    loadErrorLocation(
      {
        message: 'Expected identifier but found ","',
        position: { file: "/work/app/schema.ts", line: 5, column: 22 },
      },
      config,
    ),
  ).toBe("/work/app/schema.ts:5:22");
  // A runtime that is not under node_modules (a workspace) is still passed
  // over for a line in the config's directory; this command's own lines never count.
  expect(
    loadErrorLocation(
      {
        stack: [
          "Error: symmetria: duplicate table",
          "    at schema (/work/runtime/src/schema/assembly.ts:10:9)",
          `    at loadProject (${resolve("packages/kit/src/cli/context.ts")}:400:20)`,
          "    at /work/app/schema.ts:3:26",
        ].join("\n"),
      },
      config,
    ),
  ).toBe("/work/app/schema.ts:3:26");
  // A schema outside the config's directory (a sibling package) is named too.
  expect(
    loadErrorLocation(
      {
        stack:
          "ReferenceError: int is not defined\n    at /work/shared/schema.ts:7:8",
      },
      config,
    ),
  ).toBe("/work/shared/schema.ts:7:8");
  // Nothing to name: the message stands alone.
  expect(
    loadErrorLocation(
      {
        stack:
          "Error: boom\n    at ModuleJob.run (node:internal/modules/esm/module_job:413:25)",
      },
      config,
    ),
  ).toBeUndefined();
  expect(loadErrorLocation("boom", config)).toBeUndefined();
  expect(configLoadError(new Error("boom"), config).message).toStartWith(
    `symmetria: cannot load the config ${config}: boom`,
  );
});

test("a rename without a terminal: the refusal shows the hint to paste, --rename gives it, and a hints file with unknown keys is refused", () =>
  withMigrationDirectory(async (directory) => {
    const real = await realpath(directory);
    const save = (model: { $snapshot: () => unknown }) =>
      writeFile(
        join(directory, "symmetria.config.ts"),
        `export default ${JSON.stringify({ schema: model.$snapshot(), directory: "migrations" })};`,
      );
    const failure = async (...argumentsList: string[]) => {
      const result = await run(directory, ...argumentsList, "--json");

      expect(result.exitCode).toBe(1);

      return JSON.parse(result.stdout).error.message as string;
    };

    await save(schema({ people: { id: int, name: text, bio: text.nullable } }));
    expect((await run(directory, "generate", "initial")).exitCode).toBe(0);
    await save(
      schema({ people: { id: int, fullName: text, bio: text.nullable } }),
    );

    // The refusal names the flag and the file that would keep the data.
    expect(await failure("generate", "rename")).toBe(
      [
        "symmetria: destructive migration requires explicit rename hints or allowDestructive (--allow-destructive):",
        '  - people.name: Column "name" is dropped; its data is lost.',
        "If this is a rename, say so and the data is kept:",
        "  --rename people.name=full_name",
        "or the same in a --diff file:",
        '  {"renames":{"columns":{"people":{"name":"full_name"}}}}',
      ].join("\n"),
    );

    // The flag as printed, for diff, lint and generate.
    const hint = ["--rename", "people.name=full_name"];

    expect((await run(directory, "diff", "--sql", ...hint)).stdout).toBe(
      'ALTER TABLE "people" RENAME COLUMN "name" TO "full_name";\n',
    );
    expect((await run(directory, "lint", "--strict", ...hint)).exitCode).toBe(
      0,
    );
    // The file as printed says the same.
    await writeFile(
      join(directory, "hints.json"),
      '{"renames":{"columns":{"people":{"name":"full_name"}}}}',
    );
    expect(
      (await run(directory, "diff", "--sql", "--diff", "hints.json")).stdout,
    ).toBe('ALTER TABLE "people" RENAME COLUMN "name" TO "full_name";\n');
    // Both at once agree; a second target for one column is refused.
    expect(
      (await run(directory, "diff", "--diff", "hints.json", ...hint)).exitCode,
    ).toBe(0);
    expect(
      await failure(
        "diff",
        "--diff",
        "hints.json",
        "--rename",
        "people.name=bio",
      ),
    ).toBe(
      'symmetria: --rename people.name=bio conflicts with the --diff file, which renames "people"."name" to "full_name"',
    );
    expect(await failure("diff", ...hint, "--rename", "people.name=bio")).toBe(
      'symmetria: --rename people.name=bio conflicts with another --rename, which renames "people"."name" to "full_name"',
    );
    expect(await failure("diff", "--rename", "people.name")).toStartWith(
      'symmetria: invalid --rename "people.name": expected <table>.<old>=<new> for a column (the table by its new name) or <old>=<new> for a table',
    );
    expect(await failure("status", ...hint)).toBe(
      "symmetria: --rename is a generate/diff/lint option",
    );

    // A key the file does not take was left out without a word, and the
    // column dropped: it is refused, with the key that was meant.
    const hints = async (content: unknown) => {
      await writeFile(join(directory, "bad.json"), JSON.stringify(content));

      return failure("generate", "rename", "--diff", "bad.json");
    };
    const file = `symmetria: the --diff file ${join(real, "bad.json")}`;
    const example =
      'as in {"renames": {"tables": {"people": "users"}, "columns": {"users": {"name": "full_name"}}}}';

    expect(
      await hints({ rename: { columns: { people: { name: "full_name" } } } }),
    ).toBe(
      `${file} has an unknown key "rename"; did you mean "renames"? It takes "renames" and "using", ${example}`,
    );
    expect(
      await hints({ renames: { column: { people: { name: "full_name" } } } }),
    ).toBe(
      `${file} has an unknown key "column" in "renames"; did you mean "columns"? It takes "tables" and "columns" in "renames", ${example}`,
    );
    // A key that resembles none of them: the sentence ends before the next.
    expect(await hints({ comment: "renamed in May" })).toBe(
      `${file} has an unknown key "comment". It takes "renames" and "using", ${example}`,
    );
    expect(
      await hints({ renames: { columns: { "people.name": "full_name" } } }),
    ).toBe(
      `${file} must hold an object of old name to new name in "renames"."columns"."people.name", ${example}`,
    );
    expect(await hints({ renames: [] })).toBe(
      `${file} must hold an object in "renames", ${example}`,
    );

    const generated = await run(directory, "generate", "rename", ...hint);

    expect(generated.exitCode, generated.stderr).toBe(0);
    expect(
      await readFile(
        join(directory, "migrations", "000002_rename", "up.sql"),
        "utf8",
      ),
    ).toBe('ALTER TABLE "people" RENAME COLUMN "name" TO "full_name";\n');

    // A table, written old=new.
    await save(
      schema({ users: { id: int, fullName: text, bio: text.nullable } }),
    );
    expect(await failure("generate", "users")).toContain(
      '\n  --rename people=users\nor the same in a --diff file:\n  {"renames":{"tables":{"people":"users"}}}',
    );
    expect(
      (await run(directory, "diff", "--sql", "--rename", "people=users"))
        .stdout,
    ).toStartWith('ALTER TABLE "people" RENAME TO "users";');
  }));

test("the rename hint of a refused generation names every candidate, the format when there is none, and nothing when nothing is dropped", () => {
  const before = migrationSnapshot(
    schema({ items: { id: int, title: text, size: int } }).$snapshot(),
  );
  const after = (columns: Record<string, typeof int | typeof text>) =>
    migrationSnapshot(schema({ items: { id: int, ...columns } }).$snapshot());

  // Two columns could continue the dropped one: the first is written out.
  expect(
    renameHint(before, after({ name: text, label: text, size: int })),
  ).toBe(
    'If this is a rename, say so and the data is kept:\n  --rename items.title=name   (or =label)\nor the same in a --diff file:\n  {"renames":{"columns":{"items":{"title":"name"}}}}',
  );
  // A hint already given is not suggested again.
  expect(
    renameHint(before, after({ name: text, size: int }), {
      columns: { items: { title: "name" } },
    }),
  ).toBe("");
  // Dropped, and nothing of its type arrives: the format of both.
  expect(renameHint(before, after({ title: text }))).toStartWith(
    "If a table or column was renamed, say so and its data is kept: --rename <table>.<old>=<new> for a column",
  );
  // A change that drops nothing gets no rename hint.
  expect(
    renameHint(before, after({ title: text, size: int, extra: text })),
  ).toBe("");
});

test("diff and inspect are offline, support SQL and JSON, and expose relations and constraints", () =>
  withMigrationDirectory(async (directory) => {
    const model = schema({
      users: { id: int, name: text },
      posts: ({ users }) =>
        table({ id: int, author: users, title: text })
          .indexes((posts) => ({ title: index(posts.title) }))
          .checks((posts) => ({ title: posts.title.isNot("") })),
    });
    await writeFile(
      join(directory, "symmetria.config.ts"),
      `export default { schema: ${JSON.stringify(model.$snapshot())}, directory: "migrations" };`,
    );
    const diff = await run(directory, "diff");
    expect(diff.exitCode).toBe(0);
    expect(diff.stdout).toContain("+ posts");
    expect(diff.stdout).toContain("CHECK");
    const sql = await run(directory, "diff", "--sql");
    expect(sql.stdout).toContain('CREATE TABLE "posts"');
    expect(sql.stdout).toContain('REFERENCES "users" ("id")');
    expect(
      JSON.parse((await run(directory, "diff", "--json")).stdout).up,
    ).toEqual(diffSchemas(emptySnapshot(), model.$snapshot()).up);
    expect(
      (await run(directory, "inspect", "posts", "--relations")).stdout,
    ).toContain("posts.author ── users");
    expect((await run(directory, "inspect", "missing")).exitCode).toBe(1);
    expect((await run(directory, "diff", "--sql", "--json")).exitCode).toBe(1);
    expect((await run(directory)).stdout).toContain("inspect [table]");

    // Every --json success is one object, never a bare array.
    expect(
      JSON.parse(
        (await run(directory, "inspect", "posts", "--relations", "--json"))
          .stdout,
      ),
    ).toMatchObject({ tables: [{ name: "posts", relations: {} }] });
    expect(
      JSON.parse((await run(directory, "lint", "--json")).stdout),
    ).toMatchObject({ findings: expect.any(Array) });

    // --online previews the online SQL in diff, as generate writes it.
    expect(
      (await run(directory, "diff", "--sql", "--online")).stdout,
    ).toContain('CREATE INDEX CONCURRENTLY "posts_title_idx"');
    expect((await run(directory, "squash", "x", "--online")).stderr).toContain(
      "--online is a generate/diff/lint option",
    );
  }));

test("interactive rename decisions generate actual renames and support cancellation", async () => {
  const before = migrationSnapshot(
    schema({ posts: { id: int, name: text } }).$snapshot(),
  );
  const after = migrationSnapshot(
    schema({ posts: { id: int, title: text } }).$snapshot(),
  );
  const options = await resolveRenames(
    before,
    after,
    async (question, choices) => {
      expect(question).toContain("posts.name");
      expect(choices[0]).toBe("Rename name → title");

      return 0;
    },
  );
  expect(diffSchemas(before, after, options).up).toEqual([
    'ALTER TABLE "posts" RENAME COLUMN "name" TO "title"',
  ]);
  expect(
    formatDiff(diffSchemas(before, after, options), false, options.renames),
  ).toContain("~ name → title");
  const separate = await resolveRenames(
    before,
    after,
    async (_question, choices) => choices.length - 1,
  );
  expect(diffSchemas(before, after, separate).up.join("\n")).toContain(
    "DROP COLUMN",
  );
  await expect(
    resolveRenames(before, after, async () => undefined),
  ).rejects.toThrow(/cancelled/);
  const renamedTable = migrationSnapshot(
    schema({ articles: { id: int, name: text } }).$snapshot(),
  );
  const tables = await resolveRenames(before, renamedTable, async () => 0);
  expect(diffSchemas(before, renamedTable, tables).up.join("\n")).toContain(
    'RENAME TO "articles"',
  );
});

test("rollback asks before down.sql runs and wants the database name before dropping tables", async () => {
  const column = rollbackSummary([
    {
      id: "000002_reference",
      statements: [
        'ALTER TABLE "products" RENAME COLUMN "name" TO "title"',
        'ALTER TABLE "orders" DROP COLUMN "reference"',
      ],
    },
  ]);

  expect(column).toEqual({
    migrations: ["000002_reference"],
    statements: 2,
    destructive: ['ALTER TABLE "orders" DROP COLUMN "reference"'],
    droppedTables: 0,
    emptiedTables: 0,
  });
  expect(rollbackPreview(column, "shop")).toContain(
    'Rollback on "shop": 000002_reference',
  );

  const written: string[] = [];
  const prompts = (choice: number | undefined, typed = "") => ({
    write: (text: string) => void written.push(text),
    select: async (question: string, choices: readonly string[]) => {
      expect(question).toBe('Roll back 1 migration on "shop"?');
      // Cancel comes first, so Enter alone changes nothing.
      expect(choices).toEqual(["Cancel", "Roll back"]);

      return choice;
    },
    ask: async () => typed,
  });

  expect(await confirmRollback(column, "shop", prompts(1))).toBe(true);
  expect(await confirmRollback(column, "shop", prompts(0))).toBe(false);
  expect(await confirmRollback(column, "shop", prompts(undefined))).toBe(false);
  expect(written.join("")).toContain('DROP COLUMN "reference"');

  const baseline = rollbackSummary([
    {
      id: "000001_baseline",
      statements: ['DROP TABLE "orders"', 'DROP TABLE "users"'],
    },
  ]);

  expect(baseline.droppedTables).toBe(2);
  // A comment in front of the statement does not hide it.
  expect(
    rollbackSummary([
      {
        id: "000001_baseline",
        statements: ['-- remove orders\nDROP TABLE "orders"'],
      },
    ]).droppedTables,
  ).toBe(1);
  // TRUNCATE and DROP SCHEMA remove whole tables too.
  const emptied = rollbackSummary([
    {
      id: "000003_reset",
      statements: ['TRUNCATE "orders"', 'DROP SCHEMA "archive" CASCADE'],
    },
  ]);

  expect(emptied).toMatchObject({ droppedTables: 0, emptiedTables: 2 });
  expect(
    await confirmRollback(emptied, "shop", {
      write: () => {},
      select: async () => {
        throw new Error("the menu must not be used");
      },
      ask: async (question) => {
        expect(question).toContain("This drops or empties whole tables");

        return "shop";
      },
    }),
  ).toBe(true);
  // Dropping tables never goes through the two-item menu.
  const typed = (answer: string) =>
    confirmRollback(baseline, "shop", {
      write: () => {},
      select: async () => {
        throw new Error("the menu must not be used");
      },
      ask: async (question) => {
        expect(question).toContain('Type the database name "shop"');

        return answer;
      },
    });

  expect(await typed("shop")).toBe(true);
  expect(await typed("")).toBe(false);
  expect(await typed("yes")).toBe(false);
  expect(
    databaseName("postgres://u:p@127.0.0.1:5432/shop?sslmode=require"),
  ).toBe("shop");
});

test("schema display includes physical names and expression index details", () => {
  const model = schema({
    userProfiles: table({ id: int, displayName: text }).indexes((profiles) => ({
      name: index(profiles.displayName).unique,
    })),
  });
  expect(formatSchema(model.$snapshot())).toContain(
    "userProfiles (user_profiles)",
  );
  expect(formatDiff(diffSchemas(emptySnapshot(), model.$snapshot()))).toContain(
    "UNIQUE btree",
  );
});

test("pull needs a connection and keeps --force to itself", () =>
  withMigrationDirectory(async (directory) => {
    const missing = await run(directory, "pull");
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain(
      "no database: set databaseUrl in the config, DATABASE_URL or --database-url",
    );

    const scoped = await run(directory, "drift", "--force");
    expect(scoped.exitCode).toBe(1);
    expect(scoped.stderr).toContain("--force is a pull/graph/discard option");

    // Without a file name pull never replaces a file, with --force or
    // without, and says so before it asks for a database.
    const own = "// The application's own schema module.\n";
    await mkdir(join(directory, "src/database"), { recursive: true });
    await writeFile(join(directory, "src/database/schema.ts"), own);

    for (const flags of [[], ["--force"]]) {
      expect(await run(directory, "pull", ...flags)).toEqual({
        exitCode: 1,
        stdout: "",
        stderr:
          'symmetria: src/database/schema.ts exists, and pull without a file name never replaces a file, with --force or without. To replace it, name it: "symmetria pull src/database/schema.ts --force". To keep it, pull into another file: "symmetria pull pulled-schema.ts"\n',
      });
      expect(
        await readFile(join(directory, "src/database/schema.ts"), "utf8"),
      ).toBe(own);
    }

    // A place no file can be written in is found before the database is
    // asked for too, with the file to name: a file where a directory has
    // to be, or a directory where the file has to be.
    const blocked = join(directory, "blocked");
    await mkdir(join(blocked, "adir"), { recursive: true });
    await writeFile(join(blocked, "src"), "a file named src\n");

    for (const [argumentsList, message] of [
      [
        ["pull"],
        'symmetria: pull writes src/database/schema.ts when no file is named, and src is a file, not a directory. Name the file to write: "symmetria pull schema.ts"\n',
      ],
      [
        ["pull", "src/schema.ts", "--force"],
        'symmetria: src/schema.ts cannot be written: src is a file, not a directory. Name another file to write: "symmetria pull schema.ts"\n',
      ],
      [
        ["pull", "adir", "--force"],
        'symmetria: adir is a directory. Name another file to write: "symmetria pull schema.ts"\n',
      ],
    ] as const) {
      expect(await run(blocked, ...argumentsList)).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: message,
      });
    }

    expect((await readdir(blocked)).sort()).toEqual(["adir", "src"]);
    await mkdir(join(directory, "taken/src/database/schema.ts"), {
      recursive: true,
    });
    expect((await run(join(directory, "taken"), "pull")).stderr).toBe(
      'symmetria: pull writes src/database/schema.ts when no file is named, and that path is a directory. Name the file to write: "symmetria pull schema.ts"\n',
    );
  }));

test.skipIf(!databaseUrl)(
  "with a database: pull without a file writes the module init reads, and init wires the project to it",
  async () => {
    const name = `cli_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const admin = postgres({ url: databaseUrl!, max: 1 });
    const address = new URL(databaseUrl!);

    address.pathname = `/${name}`;
    await admin.execute({ sql: `CREATE DATABASE "${name}"`, parameters: [] });

    try {
      const database = postgres({ url: address.toString(), max: 1 });

      try {
        await database.execute({
          sql: "CREATE TABLE accounts (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text NOT NULL UNIQUE)",
          parameters: [],
        });
      } finally {
        await database.close();
      }

      await withMigrationDirectory(async (directory) => {
        const real = await realpath(directory);
        const pulled = await run(
          directory,
          "pull",
          "--database-url",
          address.toString(),
          "--json",
        );

        expect(pulled.exitCode, pulled.stderr).toBe(0);
        // One path for both commands: no file argument is needed.
        expect(JSON.parse(pulled.stdout)).toMatchObject({
          path: join(real, "src/database/schema.ts"),
          tables: ["accounts"],
        });

        const created = await run(directory, "init", "--json");

        expect(created.exitCode, created.stderr).toBe(0);
        // No starter `users` table beside the pulled schema.
        expect(JSON.parse(created.stdout)).toMatchObject({
          files: [
            "src/database/index.ts",
            "symmetria.config.ts",
            ".env.example",
          ],
          schema: "src/database/schema.ts",
        });
        await writeFile(
          join(directory, "tsconfig.json"),
          JSON.stringify({ extends: resolve("tsconfig.json") }),
        );

        const inspected = await run(directory, "inspect", "--json");

        expect(inspected.exitCode, inspected.stderr).toBe(0);
        expect(
          JSON.parse(inspected.stdout).tables.map(
            (table: { sqlName: string }) => table.sqlName,
          ),
        ).toEqual(["accounts"]);

        // The project that results matches the database it was pulled from.
        const drift = await run(
          directory,
          "drift",
          "--strict",
          "--database-url",
          address.toString(),
        );

        expect(drift.exitCode, `${drift.stdout}${drift.stderr}`).toBe(0);
      });
    } finally {
      await admin.execute({
        sql: `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
        parameters: [],
      });
      await admin.close();
    }
  },
  30000,
);

test.skipIf(!databaseUrl)(
  "with a database: a generated column and a composite foreign key are adopted through the pulled `unmanaged` list, and drift that finds differences names --strict",
  async () => {
    const name = `cli_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const admin = postgres({ url: databaseUrl!, max: 1 });
    const address = new URL(databaseUrl!);

    address.pathname = `/${name}`;
    await admin.execute({ sql: `CREATE DATABASE "${name}"`, parameters: [] });

    try {
      const database = postgres({ url: address.toString(), max: 1 });

      try {
        for (const sql of [
          "CREATE TABLE items (order_id bigint NOT NULL, line_no smallint NOT NULL, PRIMARY KEY (order_id, line_no))",
          "CREATE TABLE events (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, order_id bigint NOT NULL, line_no smallint NOT NULL, title text NOT NULL, shout text GENERATED ALWAYS AS (upper(title)) STORED, FOREIGN KEY (order_id, line_no) REFERENCES items (order_id, line_no) ON DELETE CASCADE)",
        ]) {
          await database.execute({ sql, parameters: [] });
        }
      } finally {
        await database.close();
      }

      await withMigrationDirectory(async (directory) => {
        const FOREIGN_KEY =
          "FOREIGN KEY (order_id, line_no) REFERENCES items(order_id, line_no) ON DELETE CASCADE";
        const config = (unmanaged: string) =>
          writeFile(
            join(directory, "symmetria.config.ts"),
            `import { appSchema, unmanaged } from "./src/database/schema";\n\nvoid unmanaged;\n\nexport default { schema: appSchema, ${unmanaged}directory: "migrations", databaseUrl: ${JSON.stringify(address.toString())} };\n`,
          );
        const pulled = await run(
          directory,
          "pull",
          "src/database/schema.ts",
          "--database-url",
          address.toString(),
        );

        expect(pulled.exitCode, pulled.stderr).toBe(0);
        // The review says what the schema cannot declare, and the end says
        // where the list of it goes.
        expect(pulled.stdout).toContain(
          `[foreign-key] foreign key "events_order_id_line_no_fkey" is kept as a plain column: composite foreign keys are not supported; it stays in the database as it is and is listed in the module's \`unmanaged\` export`,
        );
        expect(pulled.stdout).toEndWith(
          "\nUnmanaged (2)\n  2 objects of the database cannot be declared (see the review) and are listed in the module's `unmanaged` export.\n  Pass it to the migration config, and drift, adopt and repair leave them as the database has them:\n    defineMigrationConfig({ schema: appSchema, unmanaged, … })\n  Migrations do not create these objects: add them in a migration with custom SQL (generate --empty) if a new database needs them.\n",
        );
        await writeFile(
          join(directory, "tsconfig.json"),
          JSON.stringify({ extends: resolve("tsconfig.json") }),
        );

        // Without the list in the config both objects are differences, and
        // the command that still exits 0 says so in its last line.
        await config("");

        const differences = [
          `default-mismatch      "events"."shout" (expected nothing, found GENERATED ALWAYS AS (upper(title)) STORED)`,
          `extra-constraint      "events" (expected nothing, found events_order_id_line_no_fkey)`,
        ].join("\n");

        // Both are of a kind the schema may be unable to declare: the
        // output says where the list of such objects comes from.
        const hint =
          "If the database holds objects the schema cannot declare (a generated column, a composite foreign key, an exclusion constraint, an index it cannot name), `symmetria pull` lists them in the module's `unmanaged` export; with that list in the config (`unmanaged`), drift, adopt and repair leave them as the database has them.";

        expect(await run(directory, "drift")).toEqual({
          exitCode: 0,
          stdout: `${differences}\n\n${hint}\n\n2 differences found. drift still exits with code 0; pass --strict to exit with code 1 when it finds differences, as a CI check needs.\n`,
          stderr: "",
        });
        expect(await run(directory, "drift", "--strict")).toEqual({
          exitCode: 1,
          stdout: `${differences}\n\n${hint}\n\n2 differences found: drift exits with code 1 (--strict).\n`,
          stderr: "",
        });
        expect(
          Object.keys(
            JSON.parse((await run(directory, "drift", "--json")).stdout),
          ),
        ).toEqual(["findings"]);
        expect((await run(directory, "generate", "initial")).exitCode).toBe(0);
        expect((await run(directory, "adopt")).stderr).toBe(
          `symmetria: schema does not match the adoption/recovery target\n${differences}\n${hint}\n`,
        );

        // With it they are listed apart, and nothing is a difference.
        await config("unmanaged, ");
        expect(await run(directory, "drift", "--strict")).toEqual({
          exitCode: 0,
          stdout: `No schema drift detected.\n\nLeft alone, as \`unmanaged\` in the config lists them (not differences):\nunmanaged             "events" (constraint events_order_id_line_no_fkey, found ${FOREIGN_KEY})\nunmanaged             "events"."shout" (generated column, found GENERATED ALWAYS AS (upper(title)) STORED)\n`,
          stderr: "",
        });
        expect(
          JSON.parse((await run(directory, "drift", "--json")).stdout),
        ).toEqual({
          findings: [],
          unmanaged: [
            {
              table: "events",
              constraint: "events_order_id_line_no_fkey",
              definition: FOREIGN_KEY,
              found: FOREIGN_KEY,
            },
            {
              table: "events",
              column: "shout",
              generated: "upper(title)",
              found: "GENERATED ALWAYS AS (upper(title)) STORED",
            },
          ],
        });
        expect(await run(directory, "adopt")).toEqual({
          exitCode: 0,
          stdout: "Adopted 000001_initial\n",
          stderr: "",
        });
        expect((await run(directory, "status")).stdout).toBe(
          "applied 000001_initial\n",
        );

        // An entry that names nothing is refused where the config is read.
        await config('unmanaged: [{ table: "events" }], ');
        expect(await run(directory, "drift")).toEqual({
          exitCode: 1,
          stdout: "",
          stderr:
            'symmetria: invalid unmanaged in the config: entry 1 ({"table":"events"}) names no column, constraint or index; expected { table, column }, { table, constraint } or { table, index }, each a name as the database spells it, with an optional generated or definition text and a reason, or { table, rowSecurity: true } with an optional reason\n',
        });

        // After a squash the journal names a migration the chain no longer
        // has: status says what to run, and adopt records the new chain.
        await config("unmanaged, ");
        expect(
          (await run(directory, "generate", "marker", "--empty")).exitCode,
        ).toBe(0);
        expect((await run(directory, "migrate")).stdout).toBe(
          "Applied 000002_marker\n",
        );
        expect((await run(directory, "squash", "baseline")).exitCode).toBe(0);

        const stale = await run(directory, "status");

        expect(stale.exitCode).toBe(1);
        expect(stale.stderr).toBe(
          'symmetria: applied migration "000001_initial" is missing or out of order in the local chain: the database applied it as migration 1, where the local chain has "000001_baseline", and no local migration has that ID. If the local history was squashed or rewritten, run adopt (`symmetria adopt`, adopt() in the API): it checks that the database schema matches the local chain, then records that chain as applied. If the migration was applied from another branch, get its files here instead; and if this is another project\'s database, check the database URL and the migrations directory\n',
        );
        expect((await run(directory, "adopt")).stdout).toBe(
          "Adopted 000001_baseline\n",
        );
      });
    } finally {
      await admin.execute({
        sql: `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
        parameters: [],
      });
      await admin.close();
    }
  },
  60000,
);

test("graph prints a Mermaid diagram offline and writes fenced Markdown", () =>
  withMigrationDirectory(async (directory) => {
    const model = schema({
      users: { id: int, name: text.unique },
      posts: ({ users }) =>
        table({
          id: int,
          author: users,
          editor: users.nullable.inverse("edited"),
          title: text,
        }),
    });
    await writeFile(
      join(directory, "symmetria.config.ts"),
      `export default { schema: ${JSON.stringify(model.$snapshot())}, directory: "migrations" };`,
    );
    const printed = await run(directory, "graph");
    expect(printed.exitCode, printed.stderr).toBe(0);
    expect(printed.stdout).toContain("erDiagram");
    expect(printed.stdout).toContain("users ||..o{ posts : author");
    expect(printed.stdout).toContain("users |o..o{ posts : editor");
    expect(printed.stdout).toContain("text name UK");

    const compact = await run(directory, "graph", "--compact");
    expect(compact.stdout).not.toContain("UK");

    const written = await run(directory, "graph", "docs/schema.md");
    const html = await run(directory, "graph", "docs/schema.html");
    expect(html.exitCode).toBe(0);
    const browser = await readFile(join(directory, "docs/schema.html"), "utf8");
    expect(browser).toContain('type="search"');
    expect(browser).toContain('href="#t');
    expect(written.exitCode, written.stderr).toBe(0);
    const file = await readFile(join(directory, "docs/schema.md"), "utf8");
    expect(file.startsWith("```mermaid\nerDiagram")).toBe(true);
    expect(file.endsWith("```\n")).toBe(true);
    expect((await run(directory, "graph", "docs/schema.md")).exitCode).toBe(1);
    expect(
      (await run(directory, "graph", "docs/schema.md", "--force")).exitCode,
    ).toBe(0);
    expect(
      JSON.parse((await run(directory, "graph", "--json")).stdout).edges,
    ).toHaveLength(2);
  }));

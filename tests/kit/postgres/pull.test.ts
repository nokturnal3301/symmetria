import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  and,
  bigint,
  bool,
  createDatabase,
  customType,
  date,
  doublePrecision,
  not,
  oneOf,
  or,
  real,
  schema,
  smallint,
  table,
  junction,
  index,
  int,
  interval,
  jsonb,
  many,
  numeric,
  one,
  sql,
  text,
  timestamp,
  timestamptz,
  tsvector,
  uuid,
  varchar,
  time,
  inet,
  type Decimal,
} from "../../../packages/runtime/src";
import { fullText } from "../../../packages/runtime/src/entries/search";
import {
  normalizeResult,
  objectName,
} from "../../../packages/runtime/src/entries/internal";
import { postgres, type Driver } from "../../support/postgres";
import {
  createSchemaSQL,
  detectDrift,
  diffSchemas,
  generateMigration,
  loadMigrationState,
  migrator,
  pullSchema as pullWholeDatabase,
  verifyMigrations,
  type PullWarning,
} from "../../../packages/kit/src";
import { migrationDirectory } from "../../support/directories";

/**
 * The test database is shared: the schemas of other suites come and go, so the
 * `other-schema` entry is left out here and checked in a test of its own. A
 * server image may also ship extensions in schemas of their own (ParadeDB
 * does), which `pull` rightly mentions and no suite here is about.
 */
const ownSchema = <Warning extends Pick<PullWarning, "code">>(
  warnings: readonly Warning[],
): Warning[] =>
  warnings.filter(
    (warning) =>
      warning.code !== "other-schema" && warning.code !== "extension",
  );

const pullSchema = async (options: Parameters<typeof pullWholeDatabase>[0]) => {
  const result = await pullWholeDatabase(options);

  return { ...result, warnings: ownSchema(result.warnings) };
};

const url = process.env.SYMMETRIA_TEST_DATABASE_URL;
const runtime = resolve("packages/runtime/src/index.ts");

/** What a warning says of an object `pull` lists as unmanaged. */
const UNMANAGED_NOTE =
  "it stays in the database as it is and is listed in the module's `unmanaged` export, which the migration config takes; migrations do not create it";
const UNMANAGED_LISTED =
  "it is listed in the module's `unmanaged` export, which the migration config takes, so drift and adopt leave it as it is";

const sandbox = async (
  callback: (context: {
    driver: Driver;
    directory: string;
    namespace: string;
    address: string;
    run: (sql: string) => Promise<unknown>;
  }) => Promise<void>,
) => {
  const namespace = `pull_${randomUUID().replaceAll("-", "")}`;
  const directory = await migrationDirectory();
  const address = new URL(url!);
  address.searchParams.set("options", `-c search_path=${namespace}`);
  const driver = postgres({ url: address.toString(), max: 2 });
  const run = (statement: string) =>
    driver.execute({ sql: statement, parameters: [] });

  try {
    await run(`CREATE SCHEMA "${namespace}"`);
    await callback({
      driver,
      directory,
      namespace,
      address: address.toString(),
      run,
    });
  } finally {
    await run(`DROP SCHEMA "${namespace}" CASCADE`);
    await driver.close();
    await rm(directory, { recursive: true, force: true });
  }
};

/**
 * What the compiler says about pulled modules, under the repository's own
 * compiler options; empty when they type-check. The files are written below
 * `.build/`, inside the repository, where the compiler finds its type packages.
 */
const typeErrors = async (modules: Record<string, string>): Promise<string> => {
  const directory = resolve(`.build/pull-typecheck-${randomUUID()}`);
  await mkdir(directory, { recursive: true });

  try {
    for (const [name, source] of Object.entries(modules)) {
      await writeFile(join(directory, name), source);
    }

    await writeFile(
      join(directory, "tsconfig.json"),
      JSON.stringify({
        extends: "../../tsconfig.json",
        compilerOptions: { noEmit: true },
        include: ["*.ts"],
        exclude: [],
      }),
    );
    const child = Bun.spawn(
      [resolve("node_modules/.bin/tsc"), "-p", directory],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [output, errors] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    return `${output}${errors}`.trim();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

/**
 * Builds a schema's tables in a schema of their own, `<namespace>_copy`, and
 * hands over a runner whose statements see that schema only.
 */
const rebuilt = async (
  namespace: string,
  model: { $snapshot: () => Parameters<typeof createSchemaSQL>[0] },
  callback: (run: (sql: string) => Promise<unknown>) => Promise<void>,
) => {
  const copy = `${namespace}_copy`;
  const address = new URL(url!);
  address.searchParams.set("options", `-c search_path=${copy}`);
  const driver = postgres({ url: address.toString(), max: 1 });
  const run = (statement: string) =>
    driver.execute({ sql: statement, parameters: [] });

  try {
    await run(`CREATE SCHEMA "${copy}"`);

    for (const statement of createSchemaSQL(model.$snapshot())) {
      await run(statement.sql);
    }

    await callback(run);
  } finally {
    await run(`DROP SCHEMA IF EXISTS "${copy}" CASCADE`);
    await driver.close();
  }
};

/** Whether a statement runs, or the constraint that refuses it. */
const outcome = async (
  run: (sql: string) => Promise<unknown>,
  statement: string,
): Promise<string> => {
  try {
    await run(statement);

    return "accepted";
  } catch (error) {
    return (
      /violates check constraint/.exec(String((error as Error).message))?.[0] ??
      String((error as Error).message)
    );
  }
};

const LEGACY = [
  `CREATE TYPE users_role_enum AS ENUM ('admin', 'member')`,
  `CREATE TYPE mood AS ENUM ('happy', 'sad')`,
  `CREATE TABLE users (
    id serial PRIMARY KEY,
    email text NOT NULL UNIQUE,
    role users_role_enum NOT NULL DEFAULT 'member',
    mood mood,
    other_mood mood,
    last_ip inet,
    born date,
    score smallint NOT NULL DEFAULT 0,
    tags text[] NOT NULL DEFAULT '{}'::text[],
    settings jsonb NOT NULL DEFAULT '{}'::jsonb,
    balance numeric(12,2) NOT NULL DEFAULT 0.00,
    nick varchar(40),
    created_at timestamptz NOT NULL DEFAULT now(),
    token uuid NOT NULL DEFAULT gen_random_uuid(),
    big bigint GENERATED BY DEFAULT AS IDENTITY,
    active boolean NOT NULL DEFAULT true,
    "CamelCol" text,
    code text COLLATE "C",
    CONSTRAINT users_score_check CHECK ((score > -100) = true)
  )`,
  `CREATE INDEX users_settings_idx ON users USING gin (settings)`,
  `CREATE INDEX users_email_c_idx ON users (email COLLATE "C")`,
  `CREATE TABLE events (
    id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    at timestamptz NOT NULL,
    code text NOT NULL
  )`,
  `CREATE INDEX events_at_idx ON events (at DESC)`,
  `CREATE INDEX events_code_idx ON events (code) WITH (fillfactor = 50)`,
  `CREATE TABLE posts (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    author_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    editor_id integer REFERENCES users(id) ON DELETE SET NULL,
    reviewer_id integer REFERENCES users(id),
    created_by integer REFERENCES users(id) ON DELETE CASCADE,
    author_email text NOT NULL REFERENCES users(email),
    title text NOT NULL,
    body text,
    document tsvector,
    published_at timestamptz,
    CONSTRAINT posts_title_not_empty_check CHECK (length(title) > 0),
    CONSTRAINT body_long CHECK (body IS NULL OR length(body) > 3)
  )`,
  `CREATE INDEX posts_author_id_idx ON posts (author_id)`,
  `CREATE INDEX posts_title_lower_idx ON posts (lower(title) DESC NULLS LAST)`,
  `CREATE INDEX posts_recent_idx ON posts (published_at DESC, id) INCLUDE (body) WHERE published_at IS NOT NULL AND title <> 'draft'`,
  `CREATE INDEX legacy_posts_by_editor ON posts (editor_id, published_at)`,
  `CREATE INDEX "Posts_Odd_Name" ON posts (body)`,
  `CREATE INDEX posts_title_pattern_idx ON posts (title text_pattern_ops)`,
  `CREATE UNIQUE INDEX posts_title_unique_idx ON posts (title)`,
  `CREATE INDEX posts_body_search_idx ON posts USING gin (to_tsvector('english', coalesce(body, '')))`,
  `CREATE TABLE tags (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    label text NOT NULL,
    CONSTRAINT tags_label_unique UNIQUE (label)
  )`,
  `CREATE TABLE post_tags (
    post_id integer NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    tag_id bigint NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    added_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (post_id, tag_id)
  )`,
  `CREATE TABLE categories (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL,
    parent_id integer REFERENCES categories(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE profiles (
    user_id integer PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    bio text
  )`,
  `CREATE TABLE audit (
    code text NOT NULL,
    seq integer NOT NULL,
    note text,
    PRIMARY KEY (code, seq),
    UNIQUE (code, note)
  )`,
  `CREATE TABLE loose (id integer, label text)`,
];

const cli = async (cwd: string, ...argumentsList: string[]) => {
  const child = Bun.spawn(
    [
      process.execPath,
      resolve("packages/kit/src/cli/index.ts"),
      ...argumentsList,
    ],
    {
      cwd,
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

describe.skipIf(!url)("pull", () => {
  test("raw predicates, with or without .is(true), are drift-clean", () =>
    sandbox(async ({ driver, run }) => {
      await run(
        `CREATE TABLE products (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, price numeric NOT NULL, published_at timestamptz,
          CONSTRAINT products_positive_check CHECK (price > 0::numeric))`,
      );
      await run(
        `CREATE INDEX products_published_idx ON products (published_at DESC) WHERE published_at IS NOT NULL`,
      );
      const model = (compared: boolean) =>
        schema({
          products: table({
            id: int.auto,
            price: numeric(),
            publishedAt: timestamptz.nullable,
          })
            .checks((products) => {
              const positive = sql<boolean>`${products.price} > 0`;

              return { positive: compared ? positive.is(true) : positive };
            })
            .indexes((products) => {
              const published = sql<boolean>`${products.publishedAt} IS NOT NULL`;

              return {
                published: index(products.publishedAt.descending).where(
                  compared ? published.is(true) : published,
                ),
              };
            }),
        });

      for (const compared of [true, false]) {
        expect(
          await detectDrift({
            execute: driver.execute,
            snapshot: model(compared).$snapshot(),
          }),
        ).toEqual([]);
      }
    }));

  test("the pulled schema loads and drifts only where the warnings said it would", () =>
    sandbox(async ({ driver, directory, namespace, run }) => {
      for (const statement of LEGACY) {
        await run(statement);
      }

      const result = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });
      const path = join(directory, "schema.ts");
      await writeFile(path, result.source);
      const loaded = await import(pathToFileURL(path).href);
      const findings = await detectDrift({
        execute: driver.execute,
        snapshot: loaded.appSchema.$snapshot(),
      });

      expect(result.schemaName).toBe(namespace);
      expect(result.tables).toEqual([
        "audit",
        "categories",
        "events",
        "loose",
        "post_tags",
        "posts",
        "profiles",
        "tags",
        "users",
      ]);
      expect(result.enumerations).toEqual(["mood", "users_role_enum"]);
      // A shared enum keeps its name on each column; the owned one stays derived.
      expect(result.source).toContain(
        'role: oneOf("admin", "member").default("member"),',
      );
      expect(result.source).toContain(
        'mood: oneOf("happy", "sad").typeName("mood").nullable,',
      );
      expect(result.source).toContain(
        'otherMood: oneOf("happy", "sad").typeName("mood").nullable,',
      );
      // Collations of columns and index keys are declared.
      expect(result.source).toContain('code: text.collate("C").nullable,');
      expect(result.source).toContain(
        'emailC: index(sql<string>`${users.email} COLLATE "C"`),',
      );
      // Conventionally named indexes keep their ordering and storage options.
      expect(result.source).toContain("at: index(events.at.descending),");
      expect(result.source).toContain(
        "code: index(events.code).with({ fillfactor: 50 }),",
      );
      expect(result.source).toContain("id: int.auto.byDefault,");
      // A check stored as `(expr) = true` is declared without the comparison,
      // and as a predicate rather than SQL text.
      expect(result.source).toContain("score: users.score.above(-100),");
      // No `.noIndex`: "legacy_posts_by_editor" leads with the column, so the
      // schema gives the reference no index of its own either.
      expect(result.source).toContain(
        'editor: maybe(users.inverse("postsByEditor")).setNull,',
      );
      expect(result.source).toContain(
        'reviewer: maybe(users.inverse("postsByReviewer")).noIndex.onDelete.noAction,',
      );
      expect(result.source).toContain(
        'createdBy: maybe(users.column("created_by").inverse("postsByCreatedBy")).noIndex.cascade,',
      );
      expect(result.source).toContain(
        'authorEmail: one(users.by("email").column("author_email").inverse("postsByAuthorEmail")).noIndex.onDelete.noAction,',
      );
      expect(result.source).toContain("postTags: ({ posts, tags }) =>");
      // Both keys cascade: a link.
      expect(result.source).toContain("link({");
      expect(result.source).toContain("        post: posts,\n");
      expect(result.source).toContain("author: one(users).cascade,");
      // Each referenced table lists its reverse sides, a self reference too.
      expect(result.source).toContain("postsByEditor: many,");
      expect(result.source).toContain(
        'parent: maybe(categories.inverse("categoriesByParent")).noIndex.cascade,\n        categoriesByParent: many,',
      );
      expect(result.source).toContain(
        ".primaryKey((audit) => [audit.code, audit.seq])",
      );
      expect(result.source).toContain(
        ".primaryKey((profiles) => [profiles.userId])",
      );
      expect(result.source).toContain("big: bigint.auto.byDefault,");
      expect(result.source).toContain(
        'camelCol: text.named("CamelCol").nullable,',
      );
      expect(result.source).toContain(
        "titleLower: index(sql<string>`lower(${posts.title})`.descending.nullsLast),",
      );
      expect(result.source).toContain(
        'recent: index(posts.publishedAt.descending, posts.id).include(posts.body).where(and(posts.publishedAt.isNot(null), posts.title.isNot("draft"))),',
      );
      expect(result.source).toContain(
        "titleUnique: index(posts.title).unique,",
      );
      expect(result.source).toContain("document: tsvector.nullable,");
      expect(result.source).toContain(
        "bodySearch: index(sql<string>`to_tsvector('english'::regconfig, COALESCE(${posts.body}, ''::text))`).using(\"gin\"),",
      );
      expect(result.source).toContain(
        'settings: index(users.settings).using("gin"),',
      );
      expect(result.source).toContain(
        "legacy_posts_by_editor: index(posts.editorId, posts.publishedAt), // pull: name kept exactly",
      );
      expect(result.source).toContain(
        "audit_code_note_key: index(audit.code, audit.note).unique,",
      );
      expect(result.source).toContain(
        "titleNotEmpty: sql<boolean>`(length(${posts.title}) > 0)`,",
      );

      // Every finding is predicted by a warning; nothing representable drifts.
      expect(
        findings.map((finding) =>
          `${finding.kind} ${finding.table}${finding.column ? `.${finding.column}` : ""} ${finding.expected ?? finding.actual ?? ""}`.trim(),
        ),
      ).toEqual([
        "extra-constraint audit audit_code_note_key",
        "extra-column loose.id",
        "missing-index post_tags post_tags_tag_id_post_id_idx",
        "missing-constraint posts posts_body_long_check",
        "extra-constraint posts body_long",
        "extra-index posts Posts_Odd_Name",
        "missing-constraint tags tags_label_key",
        "extra-constraint tags tags_label_unique",
      ]);
      expect(
        result.warnings.map((warning) => String(warning.code)).sort(),
      ).toEqual(
        [
          "unique-constraint",
          "primary-key",
          "junction-index",
          "constraint-name",
          "index",
          "constraint-name",
          "serial",
        ].sort(),
      );

      // Applying every suggested fix removes the drift the warnings predicted.
      for (const fix of result.warnings.flatMap((warning) =>
        warning.fix ? [warning.fix] : [],
      )) {
        await run(fix);
      }

      const repulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });
      // Bun caches file imports by path, so the fixed schema gets its own module.
      const fixed = join(directory, "schema-fixed.ts");
      await writeFile(fixed, repulled.source);
      const reloaded = await import(pathToFileURL(fixed).href);
      const remaining = await detectDrift({
        execute: driver.execute,
        snapshot: reloaded.appSchema.$snapshot(),
      });

      expect(remaining.map((finding) => String(finding.kind))).toEqual([
        "extra-index", // "Posts_Odd_Name" cannot be named by the schema
      ]);
      // It is what the module lists as unmanaged: with the list, no drift.
      expect(reloaded.unmanaged).toEqual([
        {
          table: "posts",
          index: "Posts_Odd_Name",
          definition:
            'CREATE INDEX "Posts_Odd_Name" ON posts USING btree (body)',
        },
      ]);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: reloaded.appSchema.$snapshot(),
          unmanaged: reloaded.unmanaged,
        }),
      ).toEqual([]);
      expect(
        repulled.warnings.map((warning) => String(warning.code)).sort(),
      ).toEqual(["index"]);

      // Drift sees collation changes of columns and index keys.
      await run(
        `ALTER TABLE users ALTER COLUMN code TYPE text COLLATE "POSIX"`,
      );
      await run(`DROP INDEX users_email_c_idx`);
      await run(`CREATE INDEX users_email_c_idx ON users (email)`);
      expect(
        (
          await detectDrift({
            execute: driver.execute,
            snapshot: reloaded.appSchema.$snapshot(),
          })
        ).map((finding) =>
          [finding.kind, finding.column, finding.expected, finding.actual]
            .filter(Boolean)
            .join(" | "),
        ),
      ).toEqual([
        "extra-index | Posts_Odd_Name",
        "collation-mismatch | code | C | POSIX",
        `index-mismatch | CREATE INDEX "users_email_c_idx" ON "users" USING btree (("email" COLLATE "C")) | CREATE INDEX users_email_c_idx ON ${namespace}.users USING btree (email)`,
      ]);
    }));

  test("tables named like builders or reserved words get bindings that shadow nothing", () =>
    sandbox(async ({ driver, directory, run }) => {
      for (const statement of [
        `CREATE TABLE "date" (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, day date NOT NULL UNIQUE)`,
        `CREATE TABLE "text" (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, body text NOT NULL)`,
        `CREATE TABLE "sql" (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text NOT NULL, CONSTRAINT sql_label_check CHECK (length(label) > 0))`,
        `CREATE INDEX sql_lower_idx ON "sql" (lower(label))`,
        `CREATE TABLE "delete" (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, sql_id integer NOT NULL REFERENCES "sql"(id), note text)`,
        `CREATE TABLE "index" (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at time NOT NULL, uuid uuid NOT NULL)`,
        `CREATE INDEX index_at_uuid_idx ON "index" (at, uuid)`,
        `CREATE INDEX legacy_index_lookup ON "index" (uuid, at)`,
        `CREATE TABLE "passthrough" (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text NOT NULL)`,
        `CREATE TABLE sales (
          id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          date_id integer NOT NULL REFERENCES "date"(id),
          text_id integer REFERENCES "text"(id),
          passthrough_id integer REFERENCES "passthrough"(id),
          sold_on date NOT NULL,
          at time,
          amount money
        )`,
      ]) {
        await run(statement);
      }

      const result = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });

      expect(result.source).toContain(
        "sales: ({ date: dateTable, passthrough: passthroughTable, text: textTable }) =>",
      );
      expect(result.source).toContain("date: dateTable,");
      expect(result.source).toContain("soldOn: date,");
      expect(result.source).toContain(
        'amount: customType<string>("money", passthrough<string>()).nullable,',
      );
      expect(result.source).toContain("delete: ({ sql: sqlTable }) =>");
      expect(result.source).toContain(".checks((sqlTable) => ({");
      expect(result.source).toContain(
        "lower: index(sql<string>`lower(${sqlTable.label})`),",
      );
      expect(result.source).toContain(
        "atUuid: index(indexTable.at, indexTable.uuid),",
      );
      expect(result.source).toContain("indexes: ({ index: indexTable }) => ({");
      // The money column is the only approximation.
      expect(result.warnings.map((warning) => warning.code)).toEqual([
        "custom-type",
      ]);

      const path = join(directory, "builders.ts");
      await writeFile(path, result.source);
      const loaded = await import(pathToFileURL(path).href);

      expect(
        loaded.appSchema
          .$snapshot()
          .tables.find((table: { name: string }) => table.name === "sales")
          .columns.map((column: { sqlName: string; sqlType: string }) => [
            column.sqlName,
            column.sqlType,
          ]),
      ).toEqual([
        ["id", "integer"],
        ["date_id", "integer"],
        ["text_id", "integer"],
        ["passthrough_id", "integer"],
        ["sold_on", "date"],
        ["at", "time"],
        ["amount", "money"],
      ]);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: loaded.appSchema.$snapshot(),
        }),
      ).toEqual([]);
    }));

  test("pulling a database built from a pulled schema gives the same schema", () =>
    sandbox(async ({ driver, directory, namespace, run }) => {
      const longTable = "customer_subscription_billing_adjustments";
      const longIndex = objectName(
        longTable,
        "previous_invoice_reference",
        "idx",
      );

      for (const statement of [
        `CREATE TYPE "Role" AS ENUM ('USER', 'ADMIN')`,
        `CREATE TABLE accounts (
          id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
          role "Role" NOT NULL DEFAULT 'USER',
          previous_role "Role",
          code text COLLATE "C" NOT NULL,
          small smallint NOT NULL,
          label text NOT NULL,
          deleted_at timestamptz,
          CONSTRAINT accounts_small_check CHECK (small > -100),
          CONSTRAINT accounts_wrapped_check CHECK ((small < 100) = true)
        )`,
        `CREATE INDEX accounts_live_idx ON accounts (label) WHERE deleted_at IS NULL`,
        `CREATE INDEX accounts_code_idx ON accounts (code DESC) WITH (fillfactor = 70)`,
        `CREATE INDEX accounts_label_c_idx ON accounts (label COLLATE "C")`,
        `CREATE TABLE ${longTable} (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, previous_invoice_reference text NOT NULL)`,
        `CREATE INDEX "${longIndex}" ON ${longTable} (previous_invoice_reference)`,
      ]) {
        await run(statement);
      }

      const first = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });
      expect(first.warnings).toEqual([]);
      expect(first.source).toContain("previousInvoiceReference: text.index,");
      expect(first.source).toContain("wrapped: accounts.small.below(100),");

      const firstPath = join(directory, "first.ts");
      await writeFile(firstPath, first.source);
      const { appSchema: firstSchema } = await import(
        pathToFileURL(firstPath).href
      );
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: firstSchema.$snapshot(),
        }),
      ).toEqual([]);

      // Build a second database from the pulled schema's own DDL and pull it.
      const copy = `${namespace}_copy`;
      await run(`CREATE SCHEMA "${copy}"`);

      try {
        for (const statement of createSchemaSQL(firstSchema.$snapshot())) {
          await run(`SET search_path TO "${copy}", public`);
          await run(statement.sql);
        }

        await run(`SET search_path TO "${copy}", public`);
        const second = await pullSchema({
          execute: driver.execute,
          schemaName: copy,
          module: runtime,
        });
        const secondPath = join(directory, "second.ts");
        await writeFile(secondPath, second.source);
        const { appSchema: secondSchema } = await import(
          pathToFileURL(secondPath).href
        );

        expect(second.warnings).toEqual([]);
        expect(second.source.replaceAll(copy, namespace)).toBe(first.source);
        expect(
          diffSchemas(firstSchema.$snapshot(), secondSchema.$snapshot()).up,
        ).toEqual([]);
        expect(
          await detectDrift({
            execute: driver.execute,
            schemaName: copy,
            snapshot: firstSchema.$snapshot(),
          }),
        ).toEqual([]);
      } finally {
        await run(`SET search_path TO "${namespace}"`);
        await run(`DROP SCHEMA "${copy}" CASCADE`);
      }
    }));

  test("the serial fix keeps ids unique on a table with rows", () =>
    sandbox(async ({ driver, directory, run }) => {
      await run(
        `CREATE TABLE items (id serial PRIMARY KEY, label text NOT NULL)`,
      );
      await run(`INSERT INTO items (label) VALUES ('a'), ('b'), ('c')`);
      await run(`INSERT INTO items (id, label) VALUES (10, 'explicit')`);
      // Rows were deleted after the sequence moved on; their ids stay unused.
      await run(`SELECT setval('items_id_seq', 20)`);

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });
      const [serial] = pulled.warnings;
      expect(serial).toMatchObject({ code: "serial", table: "items" });
      await run(serial!.fix!);

      const fixed = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });
      expect(fixed.warnings).toEqual([]);
      expect(fixed.source).toContain("id: int.auto.byDefault,");

      const path = join(directory, "items.ts");
      await writeFile(path, fixed.source);
      const { appSchema } = await import(pathToFileURL(path).href);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: appSchema.$snapshot(),
        }),
      ).toEqual([]);

      const database = createDatabase({ schema: appSchema, driver });
      const next = await database.items
        .insert({ label: "new" })
        .returning((item: { id: unknown }) => ({ id: item.id }));
      const explicit = await database.items
        .insert({ id: 5, label: "chosen" })
        .returning((item: { id: unknown }) => ({ id: item.id }));

      expect([next, explicit]).toEqual([{ id: 21 }, { id: 5 }]);
      // The old sequence is gone.
      expect(
        normalizeResult(
          await driver.execute({
            sql: `SELECT to_regclass('items_id_seq')::text AS sequence`,
            parameters: [],
          }),
        ).rows,
      ).toEqual([{ sequence: null }]);
    }));

  test("inheritance, row-level security, routines, loose and shared sequences and other schemas are reported", () =>
    sandbox(async ({ driver, namespace, run }) => {
      const neighbour = `${namespace}_neighbour`;

      for (const statement of [
        `CREATE TABLE people (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL)`,
        `CREATE TABLE staff (salary integer NOT NULL, PRIMARY KEY (id)) INHERITS (people)`,
        `CREATE TABLE events (id integer NOT NULL, at date NOT NULL, PRIMARY KEY (id, at)) PARTITION BY RANGE (at)`,
        `CREATE TABLE events_2024 PARTITION OF events FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')`,
        `ALTER TABLE people ENABLE ROW LEVEL SECURITY`,
        `CREATE POLICY people_read ON people FOR SELECT USING (true)`,
        `CREATE POLICY staff_all ON staff USING (true)`,
        `CREATE FUNCTION full_name(first text, last text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT first || ' ' || last $$`,
        `CREATE FUNCTION full_name(single text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT single $$`,
        `CREATE PROCEDURE cleanup() LANGUAGE sql AS $$ DELETE FROM staff WHERE salary < 0 $$`,
        `CREATE SEQUENCE invoice_numbers`,
        `CREATE SEQUENCE document_ids`,
        `CREATE TABLE invoices (id integer PRIMARY KEY DEFAULT nextval('document_ids'), number integer NOT NULL DEFAULT nextval('invoice_numbers'))`,
        `CREATE TABLE receipts (id integer PRIMARY KEY DEFAULT nextval('document_ids'))`,
        `CREATE TABLE tickets (id serial PRIMARY KEY)`,
        `CREATE TABLE refunds (id serial PRIMARY KEY, ticket integer NOT NULL DEFAULT nextval('tickets_id_seq'))`,
        `CREATE SCHEMA "${neighbour}"`,
        `CREATE TABLE "${neighbour}".audit_log (id integer PRIMARY KEY)`,
        `CREATE TABLE "${neighbour}".audit_users (id integer PRIMARY KEY)`,
      ]) {
        await run(statement);
      }

      try {
        const result = await pullWholeDatabase({
          execute: driver.execute,
          module: runtime,
        });
        const summary = result.warnings
          // Extensions the server image ships are not this test's subject.
          .filter((warning) => warning.code !== "extension")
          .map((warning) =>
            [
              warning.code,
              warning.table ?? "",
              warning.column ?? "",
              warning.fix === undefined ? "" : "fix",
            ]
              .join(" ")
              .trim(),
          );

        expect(summary.sort()).toEqual(
          [
            "inheritance staff",
            "row-security people",
            "row-security staff",
            "function",
            "sequence",
            "other-schema",
            "partition events",
            "partition events_2024",
            // Borrowed or free-standing sequences keep their default, unfixed.
            "sequence invoices id",
            "sequence invoices number",
            "sequence receipts id",
            "sequence tickets id",
            "sequence refunds ticket",
            // Only a sequence nothing else draws from becomes an identity.
            "serial refunds id fix",
          ].sort(),
        );

        const message = (code: string, table?: string) =>
          result.warnings.find(
            (warning) => warning.code === code && warning.table === table,
          )!.message;

        expect(message("function")).toContain(
          '2 functions and procedures "cleanup", "full_name" are not declared',
        );
        expect(message("sequence")).toContain(
          '2 sequences "document_ids", "invoice_numbers" are not owned by a column',
        );
        expect(message("row-security", "people")).toContain(
          'row-level security enabled with policy "people_read"',
        );
        // A table that hides rows is where rowSecurity: false would be wrong.
        expect(message("row-security", "people")).toContain(
          "Do not pass rowSecurity: false to schema() unless the application always connects as a role the policies do not apply to",
        );
        expect(message("row-security", "staff")).toContain(
          'has policy "staff_all" but row-level security is not enabled',
        );
        expect(message("row-security", "staff")).not.toContain("rowSecurity");
        // The warning says how the config vouches for the table; pull does
        // not write that entry: it cannot know the application's role.
        expect(message("row-security", "people")).toContain(
          'drift reports the table until the migration config vouches for it: unmanaged: [{ table: "people", rowSecurity: true }]',
        );
        expect(JSON.stringify(result.unmanaged)).not.toContain("rowSecurity");
        expect(result.source).not.toContain("rowSecurity");
        expect(message("inheritance", "staff")).toContain(
          '"staff" inherits from "people"',
        );
        expect(message("sequence", "tickets")).toContain(
          "is also the default of 1 other column",
        );
        expect(message("other-schema")).toMatch(
          /^\d+ tables? in (?:another schema was|other schemas were) not read: /,
        );
        expect(message("other-schema")).toContain(`"${neighbour}" (2)`);
        expect(message("other-schema")).toEndWith(
          `pull reads one schema, here "${namespace}"`,
        );

        // The one fix leaves the shared sequences and their defaults alone.
        await run(
          result.warnings.find((warning) => warning.fix !== undefined)!.fix!,
        );
        await run(`INSERT INTO invoices DEFAULT VALUES`);
        await run(`INSERT INTO receipts DEFAULT VALUES`);
        await run(`INSERT INTO refunds DEFAULT VALUES`);
        const again = await pullSchema({
          execute: driver.execute,
          module: runtime,
        });
        expect(again.source).toContain("id: int.auto.byDefault,");
        expect(
          again.warnings.filter((warning) => warning.code === "serial"),
        ).toEqual([]);
        expect(
          again.warnings.filter((warning) => warning.fix !== undefined),
        ).toEqual([]);
      } finally {
        await run(`DROP SCHEMA "${neighbour}" CASCADE`);
      }
    }));

  test("PostgreSQL 18: a temporal key is listed as unmanaged, kept by adopt and verify, and reported by drift without the list", () =>
    sandbox(async ({ driver, directory, namespace, run }) => {
      const version = Number(
        normalizeResult(
          await driver.execute({
            sql: "SHOW server_version_num",
            parameters: [],
          }),
        ).rows[0]!.server_version_num,
      );

      // WITHOUT OVERLAPS, and the catalog column that tells of it, are new
      // in 18. The catalog query itself runs on every server: the other
      // tests of this file are that check.
      if (version < 180000) {
        return;
      }

      for (const statement of [
        `CREATE TABLE rooms (room int4range, during tstzrange, PRIMARY KEY (room, during WITHOUT OVERLAPS))`,
        `CREATE TABLE slots (id integer PRIMARY KEY, room int4range NOT NULL, during tstzrange NOT NULL, CONSTRAINT slots_room_during_key UNIQUE (room, during WITHOUT OVERLAPS))`,
        `INSERT INTO rooms VALUES ('[1,2)', '[2026-01-01, 2026-01-10)')`,
      ]) {
        await run(statement);
      }

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });
      const unmanaged = [
        {
          table: "rooms",
          constraint: "rooms_pkey",
          definition: "PRIMARY KEY (room, during WITHOUT OVERLAPS)",
        },
        {
          table: "slots",
          constraint: "slots_room_during_key",
          definition: "UNIQUE (room, during WITHOUT OVERLAPS)",
        },
      ];
      const temporal = pulled.warnings.filter(
        (warning) => warning.code === "temporal-key",
      );

      expect(pulled.unmanaged).toEqual(unmanaged);
      expect(temporal.map((warning) => warning.message)).toEqual([
        'primary key "rooms_pkey" is temporal (PRIMARY KEY (room, during WITHOUT OVERLAPS)), which the schema cannot declare: its columns are declared as a plain primary key, so a database built from the migrations accepts overlapping ranges until a migration with custom SQL (generate --empty) replaces the key; it is listed in the module\'s `unmanaged` export, which the migration config takes, so drift and adopt leave it as it is',
        'temporal key "slots_room_during_key" (UNIQUE (room, during WITHOUT OVERLAPS)) cannot be declared; it stays in the database as it is and is listed in the module\'s `unmanaged` export, which the migration config takes; migrations do not create it',
      ]);
      // Nothing advises to put a plain unique index in its place, and the
      // key's GiST index is not taken for an index to declare.
      expect(
        pulled.warnings.filter(
          (warning) =>
            warning.fix !== undefined ||
            ["unique-constraint", "index"].includes(warning.code),
        ),
      ).toEqual([]);
      // The table keeps a key to be read and written by.
      expect(pulled.source).toContain(
        ".primaryKey((rooms) => [rooms.room, rooms.during])",
      );
      expect(pulled.source).not.toContain("slots_room_during_key:");

      const path = join(directory, "schema.ts");
      await writeFile(path, pulled.source);
      const loaded = await import(pathToFileURL(path).href);
      const snapshot = loaded.appSchema.$snapshot();

      // Without the list drift names both keys, the primary key as one the
      // schema declares as less than the database has; with it, neither.
      expect(
        (await detectDrift({ execute: driver.execute, snapshot })).map(
          (finding) => [finding.kind, finding.actual, finding.note],
        ),
      ).toEqual([
        [
          "constraint-mismatch",
          "PRIMARY KEY (room, during WITHOUT OVERLAPS)",
          "the database has a temporal key (WITHOUT OVERLAPS) where the schema declares a plain one, which is all it can declare; `symmetria pull` lists the key in the module's `unmanaged` export, and with that entry in the config drift accepts it",
        ],
        ["extra-constraint", "slots_room_during_key", undefined],
      ]);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot,
          unmanaged: loaded.unmanaged,
        }),
      ).toEqual([]);
      // An entry that reads otherwise accepts nothing.
      expect(
        (
          await detectDrift({
            execute: driver.execute,
            snapshot,
            unmanaged: [
              { ...unmanaged[0]!, definition: "PRIMARY KEY (room, during)" },
              unmanaged[1]!,
            ],
          })
        ).map((finding) => finding.kind),
      ).toEqual(["constraint-mismatch"]);

      const initial = (await generateMigration({
        directory,
        name: "initial",
        snapshot,
      }))!;
      const runner = (options: { unmanaged?: typeof unmanaged } = {}) =>
        migrator({
          driver,
          directory,
          metadataSchema: namespace,
          verificationDatabaseUrl: url!,
          ...options,
        });

      await expect(runner().adopt()).rejects.toThrow(
        /schema does not match the adoption\/recovery target\nconstraint-mismatch/,
      );
      expect(await runner({ unmanaged }).adopt()).toEqual([initial.id]);
      // A replay of the migrations builds the plain key: the temporal one
      // is read as that key, and the rows are untouched.
      expect(
        await verifyMigrations({
          directory,
          url: url!,
          schemaName: namespace,
          metadataSchema: namespace,
          unmanaged,
        }),
      ).toMatchObject({ verified: true });
      expect(
        normalizeResult(
          await driver.execute({
            sql: "SELECT count(*)::integer AS rows FROM rooms",
            parameters: [],
          }),
        ).rows,
      ).toEqual([{ rows: 1 }]);
    }));

  test("uuid.v7 needs PostgreSQL 18, where it generates, drifts clean and pulls back", () =>
    sandbox(async ({ driver, directory, run }) => {
      const appSchema = schema({
        tokens: table({ id: uuid.v7, label: text }),
      });
      const version = Number(
        normalizeResult(
          await driver.execute({
            sql: "SHOW server_version_num",
            parameters: [],
          }),
        ).rows[0]!.server_version_num,
      );
      const create = async () => {
        for (const statement of createSchemaSQL(appSchema.$snapshot())) {
          await run(statement.sql);
        }
      };

      if (version < 180000) {
        // Older servers lack the function; the DDL fails before any table exists.
        await expect(create()).rejects.toMatchObject({
          message: expect.stringContaining("uuidv7()"),
        });

        return;
      }

      await create();
      const database = createDatabase({ schema: appSchema, driver });
      const { id } = await database.tokens
        .insert({ label: "first" })
        .returning((tokens) => [tokens.id]);
      // The version nibble of a UUIDv7.
      expect(id[14]).toBe("7");
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: appSchema.$snapshot(),
        }),
      ).toEqual([]);

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });
      expect(pulled.warnings).toEqual([]);
      expect(pulled.source).toContain("id: uuid.v7,");
      const path = join(directory, "uuid-v7.ts");
      await writeFile(path, pulled.source);
      const { appSchema: back } = await import(pathToFileURL(path).href);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: back.$snapshot(),
        }),
      ).toEqual([]);
    }));

  test("PostgreSQL prices no statement of pull or drift high enough to compile it with JIT", () =>
    sandbox(async ({ driver, namespace, run }) => {
      for (const statement of [
        `CREATE TABLE authors (id integer PRIMARY KEY, email text NOT NULL, name text COLLATE "C")`,
        `CREATE TABLE posts (id integer PRIMARY KEY, author_id integer NOT NULL REFERENCES authors (id), title text NOT NULL, body tsvector, tags text[], at timestamptz)`,
        `CREATE UNIQUE INDEX authors_email_idx ON authors (lower(email)) WHERE email <> ''`,
        `CREATE INDEX authors_name_idx ON authors (name DESC NULLS LAST, email text_pattern_ops) INCLUDE (id)`,
        `CREATE INDEX posts_author_id_idx ON posts (author_id, at DESC)`,
        `CREATE INDEX posts_body_idx ON posts USING gist (body tsvector_ops (siglen = 64))`,
        `CREATE INDEX posts_tags_idx ON posts USING gin (tags)`,
        `ALTER TABLE posts ENABLE ROW LEVEL SECURITY`,
        `CREATE POLICY posts_own ON posts USING (author_id = 1)`,
      ]) {
        await run(statement);
      }

      const sent = new Map<string, readonly unknown[]>();
      const execute: Driver["execute"] = (query) => {
        sent.set(query.sql, query.parameters);

        return driver.execute(query);
      };

      await pullSchema({ execute, metadataSchema: namespace });
      await detectDrift({
        execute,
        snapshot: schema({ authors: { id: int, email: text } }).$snapshot(),
        schemaName: namespace,
        metadataSchema: namespace,
        unmanaged: [
          { table: "posts", rowSecurity: true, reason: "owner connects" },
        ],
      });

      // jit_above_cost as PostgreSQL ships it. A statement priced above it is
      // compiled before it runs, which takes longer than reading a catalog.
      const threshold = 100_000;
      const priced: { cost: number; rows: number; sql: string }[] = [];

      for (const [statement, parameters] of sent) {
        if (!/^\s*(?:SELECT|WITH)\b/i.test(statement)) {
          continue;
        }

        const plan = normalizeResult(
          await driver.execute({
            sql: `EXPLAIN (FORMAT JSON) ${statement}`,
            parameters: [...parameters],
          }),
        ).rows[0]?.["QUERY PLAN"];
        const top = (
          (typeof plan === "string" ? JSON.parse(plan) : plan) as {
            Plan: { "Total Cost": number; "Plan Rows": number };
          }[]
        )[0]!.Plan;

        priced.push({
          cost: top["Total Cost"],
          rows: top["Plan Rows"],
          sql: statement.replace(/\s+/g, " ").trim().slice(0, 80),
        });
      }

      expect(priced.length).toBeGreaterThan(10);
      expect(priced.filter(({ cost }) => cost >= threshold)).toEqual([]);

      // The statement that reads the indexes asks for each column position of
      // each index. Its price for one index says whether a schema of fifty
      // stays under the threshold, whatever the planner guesses of this one.
      const indexes = priced.filter(({ sql }) =>
        sql.includes("indexrelation.relname AS index_name"),
      );

      expect(indexes).toHaveLength(1);
      expect(
        (indexes[0]!.cost / Math.max(indexes[0]!.rows, 1)) * 50,
      ).toBeLessThan(threshold);
    }));

  test("the migration journal is never pulled", () =>
    sandbox(async ({ driver, namespace, run }) => {
      await run(`CREATE TABLE _symmetria_migrations (id text PRIMARY KEY)`);
      await run(`CREATE TABLE items (id integer PRIMARY KEY)`);

      const result = await pullSchema({
        execute: driver.execute,
        metadataSchema: namespace,
      });

      expect(result.tables).toEqual(["items"]);
    }));

  test("the CLI writes the file, refuses to overwrite without --force and reports JSON", () =>
    sandbox(async ({ directory, address, run }) => {
      await run(
        `CREATE TABLE users (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text NOT NULL UNIQUE)`,
      );
      await run(
        `CREATE TABLE posts (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, author_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE, title text NOT NULL)`,
      );
      const target = join(directory, "db", "schema.ts");

      const first = await cli(
        directory,
        "pull",
        target,
        "--database-url",
        address,
      );
      expect(first.exitCode).toBe(0);
      expect(first.stdout).toContain("Created");
      // Other suites' schemas may be listed; nothing of this schema is.
      expect(first.stdout).not.toMatch(/^ +\[(?!other-schema\]|extension\])/m);
      expect(await readFile(target, "utf8")).toContain(
        "author: one(users).noIndex.cascade,",
      );

      const second = await cli(
        directory,
        "pull",
        target,
        "--database-url",
        address,
      );
      expect(second.exitCode).toBe(1);
      expect(second.stderr).toContain("--force");

      const third = await cli(
        directory,
        "pull",
        target,
        "--database-url",
        address,
        "--force",
        "--json",
      );
      expect(third.exitCode).toBe(0);
      const report = JSON.parse(third.stdout);
      expect({ ...report, warnings: ownSchema(report.warnings) }).toMatchObject(
        {
          path: target,
          tables: ["posts", "users"],
          enumerations: [],
          warnings: [],
        },
      );

      // Without a file name pull writes src/database/schema.ts, and only
      // where no file stands: --force replaces a file that is named, never
      // this one, which may be the schema the application is written against.
      const byDefault = join(directory, "src", "database", "schema.ts");
      const fourth = await cli(directory, "pull", "--database-url", address);
      expect(fourth.exitCode, fourth.stderr).toBe(0);
      expect(await readFile(byDefault, "utf8")).toContain("one(users)");

      const own = "// The application's own schema module.\n";
      await writeFile(byDefault, own);

      for (const flags of [[], ["--force"]]) {
        const kept = await cli(
          directory,
          "pull",
          "--database-url",
          address,
          ...flags,
        );
        expect(kept.exitCode).toBe(1);
        expect(kept.stderr).toContain(
          'symmetria: src/database/schema.ts exists, and pull without a file name never replaces a file, with --force or without. To replace it, name it: "symmetria pull src/database/schema.ts --force".',
        );
        expect(await readFile(byDefault, "utf8")).toBe(own);
      }

      // Named, the same file is refused without --force and replaced with it.
      const named = [
        "pull",
        "src/database/schema.ts",
        "--database-url",
        address,
      ];
      expect((await cli(directory, ...named)).stderr).toContain(
        "exists; use --force to overwrite it",
      );
      expect(await readFile(byDefault, "utf8")).toBe(own);
      expect((await cli(directory, ...named, "--force")).exitCode).toBe(0);
      expect(await readFile(byDefault, "utf8")).toContain("one(users)");
    }));
});

/**
 * A schema written with the DSL: checks and predicates of every shape `pull`
 * reads back. None of the tables needs a database extension.
 */
const handWritten = (extensions: string[]) =>
  schema(
    {
      accounts: table({
        id: int.auto,
        small: smallint,
        big: bigint,
        score: int,
        lower: int,
        upper: int,
        price: numeric(10, 2),
        ratio: real,
        dbl: doublePrecision,
        name: text,
        nick: varchar(20).nullable,
        code: text.collate("C"),
        status: oneOf("active", "banned", "pending").default("pending"),
        role: oneOf("admin", "member").typeName("Role").default("member"),
        previousRole: oneOf("admin", "member").typeName("Role").nullable,
        active: bool.default(true),
        born: date.nullable,
        at: timestamptz.nullable,
        stamp: timestamp(3).nullable,
        deletedAt: timestamptz.nullable,
      })
        .checks((accounts) => ({
          small: accounts.small.above(-100),
          bigPositive: accounts.big.atLeast(0n),
          price: accounts.price.above("0"),
          ratio: accounts.ratio.below(1.5),
          dbl: accounts.dbl.atMost(2.5),
          range: accounts.score.between(1, 10),
          status: accounts.status.in(["active", "pending"]),
          statusNot: accounts.status.notIn(["banned"]),
          statusOne: accounts.status.in(["active"]),
          role: accounts.role.isNot("admin"),
          nameLike: accounts.name.like("a%"),
          nameIlike: not(accounts.name.ilike("%b")),
          nick: or(accounts.nick.is(null), accounts.nick.isNot("")),
          nickPresent: not(accounts.nick.is(null)),
          nickIn: accounts.nick.in(["a", "b"]),
          ordered: accounts.lower.atMost(accounts.upper),
          arithmetic: accounts.score.plus(1).above(accounts.lower.multiply(2)),
          total: accounts.price.plus("1").above("2"),
          active: accounts.active,
          activeTrue: accounts.active.is(true),
          complex: and(
            accounts.score.above(0),
            or(accounts.small.below(5), accounts.name.isNot("x")),
          ),
          raw: sql<boolean>`${accounts.score} > 0`,
          rawLength: sql<boolean>`length(${accounts.name}) > 0`,
          born: accounts.born.above("2000-01-01"),
          at: accounts.at.above(new Date("2020-01-01T00:00:00Z")),
          stamp: accounts.stamp.below(new Date("2030-06-01T12:30:00.250Z")),
          code: accounts.code.isNot("zz"),
          distinct: accounts.score.isDistinctFrom(3),
          outside: not(accounts.upper.between(100, 200)),
          roles: accounts.previousRole.isDistinctFrom(accounts.role),
        }))
        .indexes((accounts) => ({
          live: index(accounts.name).where(accounts.deletedAt.is(null)),
          partial: index(accounts.score).where(
            and(accounts.status.is("active"), accounts.score.above(5)),
          ),
          flagged: index(accounts.code).where(accounts.active),
          lowerName: index(sql<string>`lower(${accounts.name})`.descending),
          next: index(accounts.score.plus(1)),
          collated: index(sql<string>`${accounts.name} COLLATE "C"`),
        })),
      entries: ({ accounts }) =>
        table({
          id: int.auto,
          account: accounts.onDelete.cascade,
          amount: int,
        }).checks((entries) => ({
          positive: entries.amount.above(0),
          owner: entries.accountId.above(0),
        })),
    },
    { extensions },
  );

describe.skipIf(!url)("pull round trip", () => {
  test(
    "a DSL schema, migrated and pulled back, needs no migration and pulls again unchanged",
    () =>
      sandbox(async ({ driver, directory, namespace, run }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: handWritten([]).$snapshot(),
        });
        await migrator({
          driver,
          directory,
          metadataSchema: namespace,
        }).migrate();

        const pulled = await pullSchema({
          execute: driver.execute,
          metadataSchema: namespace,
          module: runtime,
        });
        expect(pulled.warnings).toEqual([]);
        expect(pulled.extensions).toEqual([]);

        // Conditions come back as predicates; only the function call stays SQL.
        for (const line of [
          "small: accounts.small.above(-100),",
          "bigPositive: accounts.big.atLeast(0n),",
          'price: accounts.price.above("0"),',
          "ratio: accounts.ratio.below(1.5),",
          "range: accounts.score.between(1, 10),",
          'status: accounts.status.in(["active", "pending"]),',
          'statusNot: accounts.status.isNot("banned"),',
          'nameIlike: not(accounts.name.ilike("%b")),',
          'nick: or(accounts.nick.is(null), accounts.nick.isNot("")),',
          'nickIn: accounts.nick.in(["a", "b"]),',
          "arithmetic: accounts.score.plus(1).above(accounts.lower.multiply(2)),",
          'total: accounts.price.plus("1").above("2"),',
          "activeTrue: accounts.active,",
          'at: accounts.at.above(new Date("2020-01-01T00:00:00.000Z")),',
          'stamp: accounts.stamp.below(new Date("2030-06-01T12:30:00.250Z")),',
          "outside: or(accounts.upper.below(100), accounts.upper.above(200)),",
          "roles: accounts.previousRole.isDistinctFrom(accounts.role),",
          "rawLength: sql<boolean>`(length(${accounts.name}) > 0)`,",
          "live: index(accounts.name).where(accounts.deletedAt.is(null)),",
          'partial: index(accounts.score).where(and(accounts.status.is("active"), accounts.score.above(5))),',
          "flagged: index(accounts.code).where(accounts.active),",
          "next: index(accounts.score.plus(1)),",
          "owner: entries.accountId.above(0),",
        ]) {
          expect(pulled.source).toContain(line);
        }

        const path = join(directory, "pulled.ts");
        await writeFile(path, pulled.source);
        const { appSchema } = await import(pathToFileURL(path).href);
        const { snapshot } = await loadMigrationState(directory);
        const plan = diffSchemas(snapshot, appSchema.$snapshot());

        expect([plan.up, plan.down]).toEqual([[], []]);
        expect(
          await generateMigration({
            directory,
            name: "pulled",
            snapshot: appSchema.$snapshot(),
          }),
        ).toBeNull();
        expect(
          await detectDrift({
            execute: driver.execute,
            snapshot: appSchema.$snapshot(),
            metadataSchema: namespace,
          }),
        ).toEqual([]);

        // The CLI with the pulled module as its schema agrees.
        const config = join(directory, "symmetria.config.ts");
        await writeFile(
          config,
          `import { appSchema } from "./pulled.ts";\nexport default { schema: appSchema, directory: ".", metadataSchema: ${JSON.stringify(namespace)} };\n`,
        );
        expect(await cli(directory, "diff")).toMatchObject({
          exitCode: 0,
          stdout: "No schema changes.\n",
        });
        expect(
          await cli(directory, "generate", "pulled", "--no-interactive"),
        ).toMatchObject({ exitCode: 0, stdout: "No schema changes.\n" });

        // Pulling a database built from the pulled module gives the same module.
        const again = await pullSchema({
          execute: driver.execute,
          metadataSchema: namespace,
          module: runtime,
        });
        expect(again.source).toBe(pulled.source);
        const copy = `${namespace}_copy`;
        await run(`CREATE SCHEMA "${copy}"`);

        try {
          await run(`SET search_path TO "${copy}", public`);

          for (const statement of createSchemaSQL(appSchema.$snapshot())) {
            await run(statement.sql);
          }

          const rebuilt = await pullSchema({
            execute: driver.execute,
            schemaName: copy,
            module: runtime,
          });
          expect(rebuilt.source.replaceAll(copy, namespace)).toBe(
            pulled.source,
          );
        } finally {
          await run(`SET search_path TO "${namespace}"`);
          await run(`DROP SCHEMA "${copy}" CASCADE`);
        }

        // A real change to a check is still a migration.
        const changed = join(directory, "changed.ts");
        await writeFile(
          changed,
          pulled.source.replace(
            "accounts.small.above(-100)",
            "accounts.small.above(-99)",
          ),
        );
        const { appSchema: edited } = await import(pathToFileURL(changed).href);
        expect(diffSchemas(snapshot, edited.$snapshot()).up).toEqual([
          'ALTER TABLE "accounts" DROP CONSTRAINT "accounts_small_check"',
          'ALTER TABLE "accounts" ADD CONSTRAINT "accounts_small_check" CHECK ("small" > (-99))',
        ]);
      }),
    30000,
  );

  test("hand-written conditions become predicates only where PostgreSQL stored the DSL's form", () =>
    sandbox(async ({ driver, directory, run }) => {
      const cutoff = "TIMESTAMPTZ '2020-01-01 00:00:00+00'";
      await run(`CREATE TABLE readings (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        big bigint NOT NULL,
        ratio real NOT NULL,
        dbl double precision NOT NULL,
        price numeric(10, 2) NOT NULL,
        label varchar(10) NOT NULL,
        active boolean NOT NULL,
        at timestamptz,
        CONSTRAINT readings_big_check CHECK (big < 10),
        CONSTRAINT readings_big_typed_check CHECK (big < 10::bigint),
        CONSTRAINT readings_ratio_check CHECK (ratio < 1.5),
        CONSTRAINT readings_dbl_check CHECK (dbl BETWEEN 0 AND 1),
        CONSTRAINT readings_price_check CHECK (price > 0 AND price <> 0.5),
        CONSTRAINT readings_label_check CHECK (label NOT LIKE 'x%' AND label IN ('a', 'b', 'c')),
        CONSTRAINT readings_active_check CHECK (active = false OR big IS NOT NULL),
        CONSTRAINT readings_at_check CHECK (at > ${cutoff} AND at < now())
      )`);

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });

      // PostgreSQL prints the stored instant in the session's time zone.
      const [{ literal }] = normalizeResult(
        await driver.execute({
          sql: `SELECT quote_literal(${cutoff}) AS literal`,
          parameters: [],
        }),
      ).rows as [{ literal: string }];
      for (const line of [
        // A bigint compared with an integer literal uses another operator than the DSL's.
        "big: sql<boolean>`(${readings.big} < 10)`,",
        "bigTyped: readings.big.below(10n),",
        // The literal is double precision, where the DSL compares as real.
        "ratio: sql<boolean>`(${readings.ratio} < (1.5)::double precision)`,",
        "dbl: readings.dbl.between(0, 1),",
        'price: and(readings.price.above("0"), readings.price.isNot("0.5")),',
        'label: and(not(readings.label.like("x%")), readings.label.in(["a", "b", "c"])),',
        "active: or(readings.active.is(false), readings.big.isNot(null)),",
        `at: sql<boolean>\`((\${readings.at} > ${literal}::timestamp with time zone) AND (\${readings.at} < now()))\`,`,
      ]) {
        expect(pulled.source).toContain(line);
      }

      const path = join(directory, "readings.ts");
      await writeFile(path, pulled.source);
      const { appSchema } = await import(pathToFileURL(path).href);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: appSchema.$snapshot(),
        }),
      ).toEqual([]);
    }));

  test("a division pulls back as PostgreSQL computes it, and the rebuilt checks hold for the same rows", () =>
    sandbox(async ({ driver, directory, namespace, run }) => {
      await run(`CREATE TABLE boxes (
        id integer PRIMARY KEY,
        items integer NOT NULL,
        big bigint,
        small smallint,
        price numeric(10, 2),
        weight double precision,
        CONSTRAINT boxes_items_check CHECK (items / 2 = 3),
        CONSTRAINT boxes_big_check CHECK (big / 2::bigint < 2::bigint),
        CONSTRAINT boxes_small_check CHECK (small / items >= 1),
        CONSTRAINT boxes_price_check CHECK (price / 2 > 1),
        CONSTRAINT boxes_share_check CHECK (items / price > 1),
        CONSTRAINT boxes_weight_check CHECK (weight / 2 > 0.5)
      )`);
      await run(`CREATE INDEX boxes_half_idx ON boxes ((items / 2))`);

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });

      for (const line of [
        // Integers divide as integers: quotient(), not divide().
        "items: boxes.items.quotient(2).is(3),",
        "big: boxes.big.quotient(2n).below(2n),",
        "small: boxes.small.quotient(boxes.items).atLeast(1),",
        "half: index(boxes.items.quotient(2)),",
        // numeric and double precision divide exactly.
        'price: boxes.price.divide("2").above("1"),',
        'share: boxes.items.divide(boxes.price).above("1"),',
        "weight: boxes.weight.divide(2).above(0.5),",
      ]) {
        expect(pulled.source).toContain(line);
      }

      expect(pulled.warnings).toEqual([]);
      expect(await typeErrors({ "boxes.ts": pulled.source })).toBe("");

      const path = join(directory, "boxes.ts");
      await writeFile(path, pulled.source);
      const { appSchema } = await import(pathToFileURL(path).href);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: appSchema.$snapshot(),
        }),
      ).toEqual([]);

      await rebuilt(namespace, appSchema, async (second) => {
        for (const [row, expected] of [
          // 7 / 2 is 3 between integers and 3.5 as an exact division.
          ["(1, 7, 3, 7, 3, 3)", "accepted"],
          ["(2, 6, 3, 11, 3, 3)", "accepted"],
          // 5 / 2 is 2, which is not below 2; 2.5 is not either.
          ["(3, 6, 5, 6, 3, 3)", "violates check constraint"],
          // 9 / 6 is 1 and 5 / 6 is 0.
          ["(4, 6, 3, 9, 4, 3)", "accepted"],
          ["(5, 6, 3, 5, 4, 3)", "violates check constraint"],
          // 3 / 2 is 1.5 for a numeric, 2 / 2 is not above 1.
          ["(6, 6, 3, 6, 2, 3)", "violates check constraint"],
          ["(7, 6, 3, 6, 3, 1)", "violates check constraint"],
        ] as const) {
          const insert = `INSERT INTO boxes (id, items, big, small, price, weight) VALUES ${row}`;

          expect([row, await outcome(run, insert)]).toEqual([row, expected]);
          expect([row, await outcome(second, insert)]).toEqual([row, expected]);
        }
      });
    }));

  test("conditions over json and jsonb columns stay SQL, and the rebuilt checks hold for the same rows", () =>
    sandbox(async ({ driver, directory, namespace, run }) => {
      await run(`CREATE TABLE events (
        id integer PRIMARY KEY,
        payload jsonb,
        extra jsonb,
        body json,
        kept jsonb NOT NULL DEFAULT '{}',
        tags jsonb[],
        note text,
        CONSTRAINT events_payload_check CHECK (payload IS NOT NULL),
        CONSTRAINT events_extra_check CHECK (extra IS NULL OR note IS NOT NULL),
        CONSTRAINT events_body_check CHECK (body IS DISTINCT FROM NULL),
        CONSTRAINT events_kept_check CHECK (kept IS NOT NULL),
        CONSTRAINT events_differ_check CHECK (payload <> kept),
        CONSTRAINT events_same_check CHECK (NOT (extra IS DISTINCT FROM extra)),
        CONSTRAINT events_among_check CHECK (payload NOT IN (extra, kept)),
        CONSTRAINT events_equal_check CHECK (kept = kept),
        CONSTRAINT events_tags_check CHECK (tags IS NOT NULL),
        CONSTRAINT events_note_check CHECK (note <> '')
      )`);
      await run(
        "CREATE INDEX events_with_payload_idx ON events (id) WHERE payload IS NOT NULL",
      );

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });

      for (const line of [
        // is(null) and isNot(null) read JSON null as NULL: another condition.
        "payload: sql<boolean>`(${events.payload} IS NOT NULL)`,",
        "extra: sql<boolean>`((${events.extra} IS NULL) OR (${events.note} IS NOT NULL))`,",
        "body: sql<boolean>`(${events.body} IS NOT NULL)`,",
        "kept: sql<boolean>`(${events.kept} IS NOT NULL)`,",
        "differ: sql<boolean>`(${events.payload} <> ${events.kept})`,",
        "same: sql<boolean>`(NOT (${events.extra} IS DISTINCT FROM ${events.extra}))`,",
        "among: sql<boolean>`((${events.payload} <> ${events.extra}) AND (${events.payload} <> ${events.kept}))`,",
        "equal: sql<boolean>`(${events.kept} = ${events.kept})`,",
        "withPayload: index(events.id).where(sql<boolean>`${events.payload} IS NOT NULL`),",
        // An array of jsonb is no JSON value, and other types are as before.
        "tags: events.tags.isNot(null),",
        'note: events.note.isNot(""),',
      ]) {
        expect(pulled.source).toContain(line);
      }

      const path = join(directory, "events.ts");
      await writeFile(path, pulled.source);
      const { appSchema } = await import(pathToFileURL(path).href);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: appSchema.$snapshot(),
        }),
      ).toEqual([]);

      await rebuilt(namespace, appSchema, async (second) => {
        for (const [row, expected] of [
          ["(1, '{}', NULL, '{}', '[]', '{}', NULL)", "accepted"],
          // A stored JSON null is a value: the original takes it where it
          // asks for one, and refuses it where it asks for NULL.
          ["(2, 'null', NULL, 'null', '[]', '{}', NULL)", "accepted"],
          [
            "(3, '{}', 'null', '{}', '[]', '{}', NULL)",
            "violates check constraint",
          ],
          ["(4, '{}', 'null', '{}', '[]', '{}', 'x')", "accepted"],
          [
            "(5, NULL, NULL, '{}', '[]', '{}', NULL)",
            "violates check constraint",
          ],
          [
            "(6, '{}', NULL, '{}', '{}', '{}', NULL)",
            "violates check constraint",
          ],
        ] as const) {
          const insert = `INSERT INTO events (id, payload, extra, body, kept, tags, note) VALUES ${row}`;

          expect([row, await outcome(run, insert)]).toEqual([row, expected]);
          expect([row, await outcome(second, insert)]).toEqual([row, expected]);
        }
      });

      // A domain over jsonb is read as JSON too, through its `base`.
      await run("CREATE DOMAIN document AS jsonb");
      await run(
        "CREATE TABLE papers (id integer PRIMARY KEY, doc document, CONSTRAINT papers_doc_check CHECK (doc IS NOT NULL))",
      );

      const again = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });

      expect(again.source).toContain(
        "doc: sql<boolean>`(${papers.doc} IS NOT NULL)`,",
      );

      await writeFile(join(directory, "papers.ts"), again.source);
      const papers = await import(
        pathToFileURL(join(directory, "papers.ts")).href
      );
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: papers.appSchema.$snapshot(),
        }),
      ).toEqual([]);
    }));

  test("ignoreTables leaves tables out of pull; foreign keys to them stay columns", () =>
    sandbox(async ({ directory, address, driver, run }) => {
      await run(`CREATE TYPE legacy_state AS ENUM ('on', 'off')`);
      await run(
        `CREATE TABLE spatial_ref_sys (srid integer PRIMARY KEY, state legacy_state)`,
      );
      await run(
        `CREATE TRIGGER noop BEFORE UPDATE ON spatial_ref_sys FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()`,
      );
      await run(
        `CREATE TABLE places (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, srid integer NOT NULL REFERENCES spatial_ref_sys(srid))`,
      );
      await run(`CREATE TABLE _prisma_migrations (id varchar(36) PRIMARY KEY)`);

      const result = await pullSchema({
        execute: driver.execute,
        module: runtime,
        ignoreTables: ["spatial_ref_sys"],
      });

      expect(result.tables).toEqual(["places"]);
      expect(result.enumerations).toEqual([]);
      expect(result.source).not.toContain("spatialRefSys");
      expect(result.source).toContain("srid: int,");
      expect(
        result.warnings.map((warning) => [warning.code, warning.message]),
      ).toEqual([
        [
          "migration-table",
          '"_prisma_migrations" is Prisma\'s migration history and is not declared; drop it once Symmetria manages the migrations',
        ],
        [
          "foreign-key",
          `foreign key "places_srid_fkey" is kept as a plain column: the referenced table "spatial_ref_sys" is ignored (ignoreTables); ${UNMANAGED_NOTE}`,
        ],
      ]);

      // The CLI takes the same list from the config and --ignore-table, and
      // still reports Prisma's history table.
      await writeFile(
        join(directory, "symmetria.config.ts"),
        `export default { ignoreTables: ["spatial_ref_sys"] };\n`,
      );
      const pulled = await cli(
        directory,
        "pull",
        "--database-url",
        address,
        "--json",
      );
      expect(pulled.exitCode).toBe(0);
      const report = JSON.parse(pulled.stdout);
      expect({ ...report, warnings: ownSchema(report.warnings) }).toMatchObject(
        {
          tables: ["places"],
          warnings: [{ code: "migration-table" }, { code: "foreign-key" }],
        },
      );
      const flagged = await cli(
        directory,
        "pull",
        "flagged.ts",
        "--database-url",
        address,
        "--ignore-table",
        "places",
        "--json",
      );
      expect(JSON.parse(flagged.stdout)).toMatchObject({ tables: [] });
    }));

  test("a schema's own database pulls back to no migration", () =>
    sandbox(async ({ driver, directory, run }) => {
      const declared = schema(
        {
          items: table({
            id: int.auto,
            name: text,
            amount: numeric(6),
            tags: text.array.default(["a b", "c"]),
            wait: interval.default("90 minutes"),
          })
            .indexes((t) => ({
              // A capital in the name only casing: "preserve" gives.
              byName: index(t.name.ascending),
              byAmount: index(t.amount).with({ fillfactor: "50" }),
            }))
            .checks((t) => ({ positive: t.amount.above("0") })),
        },
        { casing: "preserve" },
      );

      for (const statement of createSchemaSQL(declared.$snapshot())) {
        await run(statement.sql);
      }

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });
      const path = join(directory, "own.ts");

      await writeFile(path, pulled.source);

      const { appSchema } = await import(pathToFileURL(path).href);

      // Extensions are the database's: other suites install vector.
      const { extensions: _extensions, ...tables } = appSchema.$snapshot();

      expect(pulled.warnings).toEqual([]);
      expect(pulled.source).toContain(`casing: "preserve"`);
      expect(diffSchemas(declared.$snapshot(), tables).up).toEqual([]);
    }));

  /** Builds the database from `declared`, pulls it and loads the module. */
  const roundTrip = async (
    context: {
      driver: Driver;
      directory: string;
      run: (sql: string) => Promise<unknown>;
    },
    declared: {
      $snapshot: () => ReturnType<ReturnType<typeof schema>["$snapshot"]>;
    },
    name: string,
  ) => {
    for (const statement of createSchemaSQL(declared.$snapshot())) {
      await context.run(statement.sql);
    }

    const pulled = await pullSchema({
      execute: context.driver.execute,
      module: runtime,
      searchModule: resolve("packages/runtime/src/entries/search.ts"),
    });
    const path = join(context.directory, `${name}.ts`);

    await writeFile(path, pulled.source);

    const { appSchema } = await import(pathToFileURL(path).href);
    const { extensions: _extensions, ...tables } = appSchema.$snapshot();

    return { pulled, tables, snapshot: appSchema.$snapshot() };
  };

  test("a reference a declared index leads with and a junction's index on both keys pull back as declared", () =>
    sandbox(async (context) => {
      const users = table({ id: int.auto, email: text.unique, posts: many });
      const labels = table({ id: int.auto, name: text, posts: many });
      const declared = schema({
        users,
        labels,
        posts: table({
          id: int.auto,
          author: one(users.posts),
          title: text,
          published: bool.default(false),
          labels: many(labels.posts),
        }).indexes(({ authorId, published, id }) => ({
          latest: index(authorId, published, id.descending),
        })),
        // A partial index that leads with a junction's second key does not
        // serve every lookup by it: the junction keeps its own index.
        watchers: ({ users, labels }) =>
          junction({
            user: users.onDelete.cascade,
            label: labels.onDelete.cascade,
          }).indexes((watchers) => ({
            early: index(watchers.labelId).where(watchers.userId.below(100)),
          })),
        // A unique second key has its constraint's index, and no other.
        teams: { id: int.auto },
        owners: ({ teams, labels }) =>
          junction({
            label: labels.onDelete.cascade,
            team: teams.unique.onDelete.cascade,
          }),
      });
      const { pulled, tables } = await roundTrip(context, declared, "indexes");

      expect(pulled.warnings).toEqual([]);
      // No `.noIndex` and no index of its own: the declared one serves it.
      expect(pulled.source).toContain("author: one(users),");
      expect(pulled.source).toContain(
        "latest: index(posts.authorId, posts.published, posts.id.descending),",
      );
      // The junction's index is the one the schema gives it.
      expect(pulled.source).not.toContain("labelsId");
      expect(
        tables.tables
          .flatMap((entry: { indexes?: { sqlName: string }[] }) =>
            (entry.indexes ?? []).map((definition) => definition.sqlName),
          )
          .sort(),
      ).toEqual([
        "posts_labels_labels_id_posts_id_idx",
        "posts_latest_idx",
        "watchers_early_idx",
        "watchers_label_id_user_id_idx",
      ]);
      expect(pulled.source).toContain(
        "early: index(watchers.labelId).where(watchers.userId.below(100)),",
      );
      expect(pulled.source).not.toContain("labelIdUserId");
      expect(diffSchemas(declared.$snapshot(), tables).up).toEqual([]);
      expect(
        await detectDrift({
          execute: context.driver.execute,
          snapshot: tables,
          schemaName: context.namespace,
        }),
      ).toEqual([]);
    }));

  test("a database with the reference and junction indexes of an earlier release pulls to a schema that declares them: no drift, no migration", () =>
    sandbox(async ({ driver, directory, namespace, run }) => {
      // As releases before the index rules built it: an index of its own for
      // a reference that "posts_latest_idx" leads with, and a junction index
      // on the second key alone.
      for (const statement of [
        `CREATE TABLE users (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text NOT NULL)`,
        `CREATE TABLE labels (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL)`,
        `CREATE TABLE posts (
          id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          author_id integer NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
          title text NOT NULL,
          published boolean NOT NULL DEFAULT false
        )`,
        `CREATE INDEX posts_author_id_idx ON posts (author_id)`,
        `CREATE INDEX posts_latest_idx ON posts (author_id, published, id DESC)`,
        `CREATE TABLE posts_labels (
          posts_id integer NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
          labels_id integer NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
          PRIMARY KEY (posts_id, labels_id)
        )`,
        `CREATE INDEX posts_labels_labels_id_idx ON posts_labels (labels_id)`,
      ]) {
        await run(statement);
      }

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });
      const path = join(directory, "earlier.ts");

      await writeFile(path, pulled.source);

      const { appSchema } = await import(pathToFileURL(path).href);
      const { extensions: _extensions, ...tables } = appSchema.$snapshot();
      const indexes = () =>
        run(
          `SELECT indexname FROM pg_indexes WHERE schemaname = '${namespace}' AND indexname NOT LIKE '%_pkey' ORDER BY indexname`,
        ).then((result) =>
          normalizeResult(result as never).rows.map((row) => row.indexname),
        );

      expect(pulled.warnings).toEqual([]);
      expect(pulled.source).toContain("author: one(users),");
      expect(pulled.source).toContain(
        'authorId: index(posts.authorId), // pull: declared because "posts_latest_idx" starts with the same column: without this line that index alone serves lookups by it',
      );
      expect(pulled.source).toContain(
        'labelsId: index(postsLabels.labelsId), // pull: the one-column index of an earlier release: without this line the junction gets "posts_labels_labels_id_posts_id_idx" on both keys',
      );
      // The schema declares exactly the indexes the database has.
      expect(
        tables.tables
          .flatMap((entry: { indexes?: { sqlName: string }[] }) =>
            (entry.indexes ?? []).map((definition) => definition.sqlName),
          )
          .sort(),
      ).toEqual(await indexes());
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: tables,
          schemaName: namespace,
        }),
      ).toEqual([]);

      // Recorded as the baseline, the next generate has nothing to write.
      await generateMigration({
        directory,
        name: "baseline",
        snapshot: tables,
      });
      expect(
        await migrator({
          driver,
          directory,
          metadataSchema: namespace,
        }).adopt(),
      ).toHaveLength(1);
      expect(
        await generateMigration({ directory, name: "again", snapshot: tables }),
      ).toBeNull();

      // Without the two declared lines the schema is today's, and the
      // migration replaces the indexes.
      const source = pulled.source
        .split("\n")
        .filter((line) => !line.includes("// pull: "))
        .join("\n");
      const trimmed = join(directory, "current.ts");

      await writeFile(trimmed, source);

      // Extensions are the database's, as above.
      const { extensions: _installed, ...current } = (
        await import(pathToFileURL(trimmed).href)
      ).appSchema.$snapshot();
      const upgrade = (await generateMigration({
        directory,
        name: "indexes",
        snapshot: current,
      }))!;

      expect(
        upgrade.up
          .split("\n")
          .filter((line: string) => /^(?:CREATE|DROP) /.test(line)),
      ).toEqual([
        'DROP INDEX "posts_author_id_idx";',
        'CREATE INDEX "posts_labels_labels_id_posts_id_idx" ON "posts_labels" USING btree ("labels_id", "posts_id");',
        'DROP INDEX "posts_labels_labels_id_idx";',
      ]);
      await migrator({
        driver,
        directory,
        metadataSchema: namespace,
      }).migrate();
      expect(await indexes()).toEqual([
        "posts_labels_labels_id_posts_id_idx",
        "posts_latest_idx",
      ]);
    }));

  test("a full-text search pulls back as its .search() declaration", () =>
    sandbox(async (context) => {
      const declared = schema({
        notes: table({
          id: int.auto,
          title: varchar(80),
          body: text.nullable,
        }).search((note) => ({
          about: {
            words: fullText(
              { A: note.title, B: note.body },
              { language: "english" },
            ),
          },
          quick: { words: fullText(note.title) },
        })),
      });
      const { pulled, tables, snapshot } = await roundTrip(
        context,
        declared,
        "search",
      );

      expect(pulled.source).toContain(
        `about: { words: fullText({ A: notes.title, B: notes.body }, { language: "english" }) },`,
      );
      expect(pulled.source).toContain(
        "quick: { words: fullText(notes.title) },",
      );
      expect(pulled.warnings).toEqual([]);
      expect(diffSchemas(declared.$snapshot(), tables).up).toEqual([]);
      expect(
        await detectDrift({ execute: context.driver.execute, snapshot }),
      ).toEqual([]);
    }));

  test("a full-text search over uuid, numeric, inet, time, char and domain columns pulls back as its declaration", () =>
    sandbox(async (context) => {
      for (const statement of [
        "CREATE DOMAIN nickname AS varchar(20)",
        "CREATE DOMAIN address AS inet",
        "CREATE DOMAIN tag AS char(4)",
      ]) {
        await context.run(statement);
      }

      const strings = {
        encode: (value: string): unknown => value,
        decode: (value: unknown): string => value as string,
      };
      const declared = schema({
        notes: table({
          id: int.auto,
          title: text,
          label: varchar(40).nullable,
          code: uuid.nullable,
          price: numeric(10, 2).nullable,
          address: inet.nullable,
          at: time.nullable,
          fixed: customType<string>("char(5)", strings).nullable,
          mac: customType<string>("macaddr", strings).nullable,
          nick: customType<string>("nickname", { base: "varchar(20)" })
            .nullable,
          host: customType<string>("address", { base: "inet" }).nullable,
          tag: customType<string>("tag", strings).nullable,
          lexemes: tsvector.nullable,
        }).search((note) => ({
          // One search per type, so each stored document is read by itself.
          byLabel: { words: fullText(note.label) },
          byCode: { words: fullText(note.code) },
          byPrice: { words: fullText(note.price) },
          byAddress: { words: fullText(note.address) },
          byAt: { words: fullText(note.at) },
          byFixed: { words: fullText(note.fixed) },
          byMac: { words: fullText(note.mac) },
          byNick: { words: fullText(note.nick) },
          byHost: { words: fullText(note.host) },
          byTag: { words: fullText(note.tag) },
          about: {
            words: fullText(
              {
                A: [note.title, note.lexemes],
                B: [note.code, note.address],
                D: [note.price, note.nick],
              },
              { language: "english" },
            ),
          },
        })),
      });
      const { pulled, tables, snapshot } = await roundTrip(
        context,
        declared,
        "typed-search",
      );

      for (const line of [
        "byLabel: { words: fullText(notes.label) },",
        "byCode: { words: fullText(notes.code) },",
        "byPrice: { words: fullText(notes.price) },",
        "byAddress: { words: fullText(notes.address) },",
        "byAt: { words: fullText(notes.at) },",
        "byFixed: { words: fullText(notes.fixed) },",
        "byMac: { words: fullText(notes.mac) },",
        "byNick: { words: fullText(notes.nick) },",
        "byHost: { words: fullText(notes.host) },",
        "byTag: { words: fullText(notes.tag) },",
        'about: { words: fullText({ A: [notes.title, notes.lexemes], B: [notes.code, notes.address], D: [notes.price, notes.nick] }, { language: "english" }) },',
      ]) {
        expect(pulled.source).toContain(line);
      }

      // Only the columns without a builder are listed, no generated column.
      expect(pulled.warnings.map((warning) => warning.column)).toEqual([
        "fixed",
        "mac",
        "nick",
        "host",
        "tag",
      ]);
      expect(diffSchemas(declared.$snapshot(), tables).up).toEqual([]);
      expect(diffSchemas(tables, declared.$snapshot()).up).toEqual([]);
      expect(
        await detectDrift({ execute: context.driver.execute, snapshot }),
      ).toEqual([]);
      expect(await typeErrors({ "typed-search.ts": pulled.source })).toBe("");
    }));

  test("a full-text search over numbers, booleans, bytes and JSON pulls back as its declaration", () =>
    sandbox(async (context) => {
      await context.run("CREATE DOMAIN document AS jsonb");

      const values = {
        encode: (value: unknown): unknown => value,
        decode: (value: unknown): unknown => value,
      };
      const declared = schema({
        figures: table({
          id: int.auto,
          title: text,
          count: int,
          big: bigint.nullable,
          ratio: doublePrecision.nullable,
          flag: bool.nullable,
          bytes: customType<unknown>("bytea", values).nullable,
          data: jsonb<unknown>().nullable,
          kept: jsonb<unknown>(),
          raw: customType<unknown>("json", values).nullable,
          doc: customType<unknown>("document", { base: "jsonb" }).nullable,
        }).search((figure) => {
          // fullText() reads these types too; its parameter is typed for text.
          const part = (column: unknown) => column as typeof figure.title;

          return {
            byCount: { words: fullText(part(figure.count)) },
            byBig: { words: fullText(part(figure.big)) },
            byRatio: { words: fullText(part(figure.ratio)) },
            byFlag: { words: fullText(part(figure.flag)) },
            byBytes: { words: fullText(part(figure.bytes)) },
            byData: { words: fullText(part(figure.data)) },
            byKept: { words: fullText(part(figure.kept)) },
            byRaw: { words: fullText(part(figure.raw)) },
            byDoc: { words: fullText(part(figure.doc)) },
            about: {
              words: fullText({
                A: figure.title,
                C: [part(figure.data), part(figure.count)],
              }),
            },
          };
        }),
      });
      const { pulled, tables, snapshot } = await roundTrip(
        context,
        declared,
        "value-search",
      );

      for (const line of [
        "byCount: { words: fullText(figures.count) },",
        "byBig: { words: fullText(figures.big) },",
        "byRatio: { words: fullText(figures.ratio) },",
        "byFlag: { words: fullText(figures.flag) },",
        "byBytes: { words: fullText(figures.bytes) },",
        "byData: { words: fullText(figures.data) },",
        "byKept: { words: fullText(figures.kept) },",
        "byRaw: { words: fullText(figures.raw) },",
        "byDoc: { words: fullText(figures.doc) },",
        "about: { words: fullText({ A: figures.title, C: [figures.data, figures.count] }) },",
      ]) {
        expect(pulled.source).toContain(line);
      }

      expect(pulled.warnings.map((warning) => warning.column)).toEqual([
        "raw",
        "doc",
      ]);
      expect(diffSchemas(declared.$snapshot(), tables).up).toEqual([]);
      expect(diffSchemas(tables, declared.$snapshot()).up).toEqual([]);
      expect(
        await detectDrift({ execute: context.driver.execute, snapshot }),
      ).toEqual([]);
    }));

  test("String methods on a char(n) column pull back to no migration, with the cast to text PostgreSQL adds", () =>
    sandbox(async (context) => {
      const declared = schema({
        codes: table({
          id: int.auto,
          code: customType<string>("char(3)", { base: "text" }),
        })
          .indexes((t) => ({ upper: index(t.code.toUpperCase()) }))
          .checks((t) => ({
            shouted: t.code.toUpperCase().is(t.code),
            trimmed: t.code.trim().isNot(""),
          })),
      });
      const { pulled, tables, snapshot } = await roundTrip(
        context,
        declared,
        "fixed",
      );

      // What the database stores names the cast, and pull writes that.
      expect(pulled.source).toContain("::text");
      // The schema that was migrated and the one pulled back are the same:
      // neither way is there anything to generate.
      expect(diffSchemas(declared.$snapshot(), tables).up).toEqual([]);
      expect(diffSchemas(tables, declared.$snapshot()).up).toEqual([]);
      expect(
        await detectDrift({ execute: context.driver.execute, snapshot }),
      ).toEqual([]);
    }));

  test("tables, columns, a reference and an index named beyond ASCII pull back as declared", () =>
    sandbox(async (context) => {
      // Before, only ASCII names became keys: these tables came back as
      // `unnamed`, and the foreign key and the index as unmanaged objects,
      // which a database built from the pulled schema lacked.
      const заказы = table({ id: int.auto, номер: text.unique, позиции: many });
      const declared = schema({
        заказы,
        позиции: table({
          id: int.auto,
          заказ: one(заказы.позиции).cascade,
          товар: text,
          café_name: text.nullable,
        }).indexes(({ товар }) => ({ поТовару: index(товар) })),
        注文: table({ id: int.auto, 名前: text, straße: text.nullable }),
      });
      const { pulled, tables, snapshot } = await roundTrip(
        context,
        declared,
        "scripts",
      );

      expect(pulled.warnings).toEqual([]);
      expect(pulled.source).toContain("заказ: one(заказы).cascade");
      expect(pulled.source).toContain("потовару: index(позиции.товар)");
      expect(pulled.source).not.toContain(".named(");
      expect(pulled.source).not.toContain("unmanaged");
      expect(diffSchemas(declared.$snapshot(), tables).up).toEqual([]);
      expect(diffSchemas(tables, declared.$snapshot()).up).toEqual([]);
      expect(
        await detectDrift({ execute: context.driver.execute, snapshot }),
      ).toEqual([]);
      expect(await typeErrors({ "scripts.ts": pulled.source })).toBe("");
    }));

  test("names in capitals, with spaces or with signs beyond ASCII get a key of their own letters and keep the name", () =>
    sandbox(async (context) => {
      for (const statement of [
        `CREATE TABLE "Заказы" (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, "Номер Заказа" text NOT NULL, "İstanbul" text, "हिन्दी" text, "😀" text, "x²" text)`,
        `CREATE TABLE "мои заказы" (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, "заказ_id" integer NOT NULL REFERENCES "Заказы"(id))`,
        `CREATE INDEX "мои заказы_заказ_id_idx" ON "мои заказы" ("заказ_id")`,
      ]) {
        await context.run(statement);
      }

      const pulled = await pullSchema({
        execute: context.driver.execute,
        module: runtime,
      });
      const path = join(context.directory, "capitals.ts");

      await writeFile(path, pulled.source);

      const { appSchema } = await import(pathToFileURL(path).href);

      expect(pulled.warnings).toEqual([]);

      for (const line of [
        `номерЗаказа: text.named("Номер Заказа"),`,
        `i̇stanbul: text.named("İstanbul").nullable,`,
        "हिन्दी: text.nullable,",
        `unnamed: text.named("😀").nullable,`,
        `x: text.named("x²").nullable,`,
        "заказ: one(заказы).onDelete.noAction,",
        `.named("мои заказы")`,
      ]) {
        expect(pulled.source).toContain(line);
      }

      expect(
        await detectDrift({
          execute: context.driver.execute,
          snapshot: appSchema.$snapshot(),
        }),
      ).toEqual([]);
      expect(await typeErrors({ "capitals.ts": pulled.source })).toBe("");
    }));

  test("a letter no identifier may hold, and two foreign keys that read as one relation, pull to a module that loads", () =>
    sandbox(async (context) => {
      for (const statement of [
        `CREATE TABLE "заказы" (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, "aⸯb" text)`,
        `CREATE TABLE "позиции" (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, "Заказ_id" integer REFERENCES "заказы"(id), "заказ_id" integer NOT NULL REFERENCES "заказы"(id))`,
        `CREATE INDEX "позиции_заказ_id_idx" ON "позиции" ("заказ_id")`,
        `CREATE TABLE orders (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY)`,
        `CREATE TABLE items (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, "Order_id" integer REFERENCES orders(id), order_id integer NOT NULL REFERENCES orders(id))`,
        `CREATE INDEX items_order_id_idx ON items (order_id)`,
      ]) {
        await context.run(statement);
      }

      const pulled = await pullSchema({
        execute: context.driver.execute,
        module: runtime,
      });
      const path = join(context.directory, "letters.ts");

      await writeFile(path, pulled.source);

      // U+2E2F is a letter by its class and no part of an identifier: as a
      // key it gave `aⸯb: text`, which no parser reads. `Order_id` and
      // `order_id` both read as the relation `order`, which the module
      // declared twice; one has it, and the other stays a plain column.
      const { appSchema, unmanaged } = await import(pathToFileURL(path).href);

      for (const line of [
        `aB: text.named("aⸯb").nullable,`,
        `заказ: maybe(заказы.column("Заказ_id")).noIndex.onDelete.noAction,`,
        "заказ_id: int.index,",
        `order: maybe(orders.column("Order_id")).noIndex.onDelete.noAction,`,
        `orderId2: int.named("order_id").index,`,
      ]) {
        expect(pulled.source).toContain(line);
      }

      expect(pulled.warnings.map((warning) => warning.message)).toEqual([
        expect.stringContaining(
          'foreign key "items_order_id_fkey" is kept as a plain column: a column already uses the key "orderId"',
        ),
        expect.stringContaining(
          'foreign key "позиции_заказ_id_fkey" is kept as a plain column: a column already uses the key "заказId"',
        ),
      ]);
      expect(
        await detectDrift({
          execute: context.driver.execute,
          snapshot: appSchema.$snapshot(),
          unmanaged,
        }),
      ).toEqual([]);
      expect(await typeErrors({ "letters.ts": pulled.source })).toBe("");
    }));

  test("tables, columns and CHECK literals PostgreSQL spells its own way pull back to no migration", () =>
    sandbox(async (context) => {
      const declared = schema({
        cars: table({
          id: int.auto,
          maker: text.nullable.named("constructor"),
          label: text.nullable.named("__proto__"),
          tm: time,
          iv: interval,
          key: uuid,
          ip: inet,
        })
          .checks((t) => ({
            late: t.tm.below("23:00"),
            long: t.iv.below("24 hours"),
            ancient: t.iv.above("-1000 years"),
            key: t.key.isNot("A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11"),
            host: t.ip.isNot("10.0.0.1/32"),
          }))
          .indexes((t) => ({ week: index(t.id).where(t.iv.below("7 days")) })),
        labels: table({ id: int.auto, label: text }).named("toString"),
      });
      const { pulled, tables, snapshot } = await roundTrip(
        context,
        declared,
        "spelled",
      );

      expect(diffSchemas(declared.$snapshot(), tables).up).toEqual([]);
      // Pull writes the literals PostgreSQL stored, which it reads again.
      expect(pulled.source).toContain('above("-1000 years")');
      expect(pulled.source).toContain('below("7 days")');
      expect(pulled.source).toContain('below("24:00:00")');
      expect(
        await detectDrift({ execute: context.driver.execute, snapshot }),
      ).toEqual([]);
    }));

  test("names and texts with line breaks, and negative numbers in expressions, pull back to no migration", () =>
    sandbox(async (context) => {
      const offset = -5;
      const declared = schema({
        odd: table({
          id: int.auto,
          n: int.named("n\rx"),
          note: text.default("a\rb\u2028c\nd").named("note\u2028x"),
          mood: oneOf("kept", "two\nlines").nullable,
        })
          .named("odd\ntable\u2029")
          .checks((t) => ({
            label: t.note.isNot("x\ry\u2028"),
            shifted: sql<boolean>`${t.n}-${offset} > 0`,
            negative: t.n.between(-100, -1),
          }))
          .indexes((t) => ({ low: index(t.n).where(t.n.below(-1)) })),
      });
      const { pulled, tables, snapshot } = await roundTrip(
        context,
        declared,
        "lines",
      );

      // Line breaks reach the module only as escapes.
      expect(pulled.source).not.toMatch(/[\r\u2028\u2029]/);
      expect(pulled.source).toContain('.named("odd\\ntable\\u2029")');
      expect(diffSchemas(declared.$snapshot(), tables).up).toEqual([]);
      expect(
        await detectDrift({ execute: context.driver.execute, snapshot }),
      ).toEqual([]);
    }));

  test("domain columns pull back over their base type: no migration, values of the declared type at every depth", () =>
    sandbox(async (context) => {
      for (const statement of [
        "CREATE DOMAIN amount AS numeric(30,10)",
        "CREATE DOMAIN big_id AS bigint",
        "CREATE DOMAIN moment AS timestamptz",
        "CREATE DOMAIN flag AS boolean",
        "CREATE DOMAIN positive AS amount CHECK (VALUE > 0)",
      ]) {
        await context.run(statement);
      }

      const owners = table({ id: int.auto, ledger: many });
      const ledger = table({
        id: int.auto,
        owner: one(owners.ledger),
        amount: customType<Decimal>("amount", { base: "numeric(30,10)" }),
        big: customType<bigint>("big_id", { base: "bigint" }),
        at: customType<Date>("moment", { base: "timestamp with time zone" }),
        flag: customType<boolean>("flag", { base: "boolean" }),
        positive: customType<Decimal>("positive", { base: "numeric(30,10)" }),
      });
      const declared = schema({ owners, ledger });
      const { pulled, tables, snapshot } = await roundTrip(
        context,
        declared,
        "domains",
      );

      expect(pulled.source).toContain(
        'big: customType<bigint>("big_id", { base: "bigint" }), // pull: domain over bigint',
      );
      expect(pulled.source).toContain(
        'positive: customType<Decimal>("positive", { base: "numeric(30,10)" }), // pull: domain over numeric(30,10)',
      );
      expect(diffSchemas(declared.$snapshot(), tables).up).toEqual([]);
      expect(
        await detectDrift({ execute: context.driver.execute, snapshot }),
      ).toEqual([]);

      await context.run(
        "INSERT INTO owners DEFAULT VALUES; INSERT INTO ledger (owner_id, amount, big, at, flag, positive) VALUES (1, 1234567890.0123456789, 9007199254740993, '2026-01-02T03:04:05Z', true, 5.5)",
      );
      const { appSchema } = await import(
        pathToFileURL(join(context.directory, "domains.ts")).href
      );
      const database = createDatabase({
        schema: appSchema,
        driver: context.driver,
      }) as unknown as ReturnType<typeof createDatabase<typeof declared>>;
      const expected = {
        amount: "1234567890.0123456789",
        big: 9007199254740993n,
        at: new Date("2026-01-02T03:04:05Z"),
        flag: true,
        positive: "5.5000000000",
      } as const;

      // Top level, nested (read from JSON) and in $batch.
      expect(
        await database.ledger((entry) => ({
          amount: entry.amount,
          big: entry.big,
          at: entry.at,
          flag: entry.flag,
          positive: entry.positive,
        })),
      ).toEqual([expected]);
      expect(
        await database.owners((owner) => ({
          ledger: owner.ledger((entry) => ({
            amount: entry.amount,
            big: entry.big,
            at: entry.at,
            flag: entry.flag,
            positive: entry.positive,
          })),
        })),
      ).toEqual([{ ledger: [expected] }]);
      expect(
        await database.$batch((batch) => [
          batch
            .ledger((entry) => ({
              amount: entry.amount,
              big: entry.big,
              at: entry.at,
              flag: entry.flag,
              positive: entry.positive,
            }))
            .first(),
        ]),
      ).toEqual([expected]);
    }));

  test("a search-shaped tsvector that is NOT NULL or used by another index stays a column with its warning", () =>
    sandbox(async ({ driver, run }) => {
      // `.search()` creates the column nullable and only its own GIN index on it.
      await run(
        `CREATE TABLE posts (id int PRIMARY KEY, title text NOT NULL, doc_words tsvector NOT NULL GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce(title, '')), 'A')) STORED)`,
      );
      await run(
        "CREATE INDEX posts_doc_words_idx ON posts USING gin (doc_words)",
      );
      await run(
        `CREATE TABLE notes (id int PRIMARY KEY, title text NOT NULL, about_words tsvector GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce(title, '')), 'A')) STORED)`,
      );
      await run(
        "CREATE INDEX notes_about_words_idx ON notes USING gin (about_words)",
      );
      await run("CREATE INDEX notes_extra ON notes USING gist (about_words)");

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });

      expect(pulled.source).not.toContain("fullText");
      expect(pulled.source).toContain("notes_extra");
      expect(
        pulled.warnings
          .filter((warning) => warning.code === "generated-column")
          .map((warning) => warning.table)
          .sort(),
      ).toEqual(["notes", "posts"]);
      // The plain column that stands for the document would replace it.
      expect(
        pulled.warnings.find((warning) => warning.table === "notes")?.message,
      ).toBe(
        '"notes.about_words" is a generated column, which the schema cannot declare: it is declared as a plain column, and its expression stays in the database as it is, listed in the module\'s `unmanaged` export, which the migration config takes. Migrations do not create the expression: a database built from them gets a plain column that nothing fills (no stored documents), unless a migration with custom SQL adds it. The database computes the column, so never write it',
      );
      expect(pulled.source).toContain(
        "aboutWords: tsvector.nullable, // pull: generated column: the database computes it, so never write it; its expression is not declared and is listed in `unmanaged`",
      );
    }));

  test("a stored document in another spelling than fullText() writes stays a column: a search would drift at once", () =>
    sandbox(async ({ driver, directory, run }) => {
      const part = (value: string, weight: string) =>
        `setweight(to_tsvector('simple', ${value}), '${weight}')`;
      // The same words, stored as other expressions than fullText() writes
      // for these columns; `drift` compares the expression PostgreSQL prints.
      const documents = {
        cast_words: part("coalesce((title)::varchar, '')", "A"),
        text_words: part("coalesce((code)::text, '')", "A"),
        right_words: `${part("coalesce(title, '')", "A")} || (${part("coalesce(body, '')", "B")} || ${part("coalesce(code, '')", "C")})`,
        // As fullText() writes it.
        about_words: `${part("coalesce(title, '')", "A")} || ${part("coalesce(body, '')", "B")} || ${part("coalesce(code, '')", "C")}`,
      };

      await run(
        `CREATE TABLE notes (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, title text, body text, code varchar(20), ${Object.entries(
          documents,
        )
          .map(
            ([name, expression]) =>
              `${name} tsvector GENERATED ALWAYS AS (${expression}) STORED`,
          )
          .join(", ")})`,
      );

      for (const name of Object.keys(documents)) {
        await run(
          `CREATE INDEX notes_${name}_idx ON notes USING gin (${name})`,
        );
      }

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
        searchModule: resolve("packages/runtime/src/entries/search.ts"),
      });

      expect(pulled.source).toContain(
        "about: { words: fullText({ A: notes.title, B: notes.body, C: notes.code }) },",
      );
      expect(pulled.source.match(/fullText\(/g)).toHaveLength(1);
      expect(
        pulled.warnings
          .filter((warning) => warning.code === "generated-column")
          .map((warning) => warning.column),
      ).toEqual(["cast_words", "text_words", "right_words"]);

      // What is declared as a search is the stored expression itself: the
      // only drift is the three columns the warnings announced.
      const path = join(directory, "spellings.ts");
      await writeFile(path, pulled.source);
      const { appSchema } = await import(pathToFileURL(path).href);
      expect(
        (
          await detectDrift({
            execute: driver.execute,
            snapshot: appSchema.$snapshot(),
          })
        )
          .map((finding) => `${finding.kind} ${finding.column}`)
          .sort(),
      ).toEqual([
        "default-mismatch cast_words",
        "default-mismatch right_words",
        "default-mismatch text_words",
      ]);
    }));

  test("UNLOGGED tables and identity sequence options are reported", () =>
    sandbox(async ({ driver, run }) => {
      await run(
        "CREATE TABLE numbered (id int GENERATED ALWAYS AS IDENTITY (START WITH 1000 INCREMENT BY 10) PRIMARY KEY)",
      );
      await run("CREATE UNLOGGED TABLE scratch (id int PRIMARY KEY)");
      await run(
        "CREATE TABLE plain (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY)",
      );

      const { warnings } = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });

      expect(
        warnings.map(({ code, table, column }) => ({ code, table, column })),
      ).toEqual([
        { code: "sequence", table: "numbered", column: "id" },
        { code: "unlogged", table: "scratch", column: undefined },
      ]);
      expect(
        warnings.find((warning) => warning.code === "sequence")!.message,
      ).toContain("(START 1000 INCREMENT 10)");
    }));

  test("a PascalCase database pulls to a module that type-checks, loads and has no drift", () =>
    sandbox(async ({ driver, directory, run }) => {
      for (const statement of [
        `CREATE TYPE "OrderStatus" AS ENUM ('New', 'Paid')`,
        `CREATE TABLE "Customers" (
          "Id" integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
          "Name" text NOT NULL,
          "Email" text NOT NULL UNIQUE,
          "NickName" varchar(40) COLLATE "C",
          "CreatedAt" timestamptz NOT NULL DEFAULT now(),
          "UpdatedAt" timestamp(3) DEFAULT now(),
          "Token" uuid NOT NULL DEFAULT gen_random_uuid(),
          "OptionalToken" uuid DEFAULT gen_random_uuid() UNIQUE,
          "Tags" text[] NOT NULL DEFAULT '{}',
          "Score" integer NOT NULL DEFAULT 0,
          "Balance" numeric(12,2) NOT NULL DEFAULT 0,
          "Status" "OrderStatus" NOT NULL DEFAULT 'New',
          "Settings" jsonb NOT NULL DEFAULT '{}',
          "Big" bigint GENERATED ALWAYS AS IDENTITY,
          "Small" smallint GENERATED BY DEFAULT AS IDENTITY UNIQUE,
          "Code" text NOT NULL
        )`,
        `CREATE INDEX "Customers_Code_idx" ON "Customers" ("Code")`,
        `CREATE TABLE "Orders" (
          "Id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          "CustomerId" integer NOT NULL REFERENCES "Customers"("Id") ON DELETE CASCADE,
          "ApproverId" integer REFERENCES "Customers"("Id") ON DELETE SET NULL,
          "BuyerEmail" text REFERENCES "Customers"("Email") ON UPDATE CASCADE,
          "PlacedAt" timestamp(3) NOT NULL DEFAULT now(),
          "Ref" uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
          "Status" "OrderStatus" NOT NULL
        )`,
        `CREATE INDEX "Orders_CustomerId_idx" ON "Orders" ("CustomerId")`,
        `CREATE TABLE "Events" (
          "EventKey" uuid DEFAULT gen_random_uuid() PRIMARY KEY,
          "At" timestamptz DEFAULT now() NOT NULL
        )`,
        `CREATE TABLE "Lines" (
          "OrderId" bigint NOT NULL REFERENCES "Orders"("Id") ON DELETE CASCADE,
          "LineNo" integer NOT NULL,
          "Made" timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY ("OrderId", "LineNo")
        )`,
      ]) {
        await run(statement);
      }

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });

      // A shortcut of the builder comes before .named(), which returns a
      // column typed without it.
      for (const line of [
        'id: int.auto.byDefault.named("Id"),',
        'createdAt: timestamptz.now.named("CreatedAt"),',
        'updatedAt: timestamp(3).now.named("UpdatedAt").nullable,',
        'token: uuid.v4.named("Token"),',
        'optionalToken: uuid.v4.named("OptionalToken").nullable.unique,',
        'big: bigint.auto.named("Big"),',
        'small: smallint.auto.byDefault.named("Small").unique,',
        'eventKey: uuid.v4.named("EventKey").primaryKey,',
        'placedAt: timestamp(3).now.named("PlacedAt"),',
        'nickName: varchar(40).collate("C").named("NickName").nullable,',
        'status: oneOf("New", "Paid").typeName("OrderStatus").named("Status").default("New"),',
        'customer: one(customers.column("CustomerId")).cascade,',
        'buyerEmail: maybe(customers.by("email").column("BuyerEmail").inverse("ordersByBuyerEmail")).noIndex.onDelete.noAction.onUpdate.cascade,',
      ]) {
        expect(pulled.source).toContain(line);
      }

      expect(pulled.warnings).toEqual([]);
      expect(await typeErrors({ "pascal.ts": pulled.source })).toBe("");

      const path = join(directory, "pascal.ts");
      await writeFile(path, pulled.source);
      const { appSchema } = await import(pathToFileURL(path).href);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: appSchema.$snapshot(),
        }),
      ).toEqual([]);
    }));

  test(
    "a database with a generated column, a composite foreign key, an exclusion constraint and an index the schema cannot name is adopted through the pulled `unmanaged` list",
    () =>
      sandbox(async ({ driver, directory, namespace, run }) => {
        for (const statement of [
          `CREATE TABLE items (order_id bigint NOT NULL, line_no smallint NOT NULL, PRIMARY KEY (order_id, line_no))`,
          `CREATE TABLE events (
          id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          order_id bigint NOT NULL,
          line_no smallint NOT NULL,
          title text NOT NULL,
          shout text GENERATED ALWAYS AS (upper(title)) STORED,
          search tsvector GENERATED ALWAYS AS (to_tsvector('english', title)) STORED,
          FOREIGN KEY (order_id, line_no) REFERENCES items (order_id, line_no) ON DELETE CASCADE,
          CONSTRAINT events_title_excl EXCLUDE (title WITH =)
        )`,
          `CREATE INDEX events_search_idx ON events USING gin (search)`,
          `CREATE INDEX "Events Odd" ON events (title)`,
          `COMMENT ON TABLE events IS 'What happened to a line'`,
          `COMMENT ON COLUMN events.title IS 'Shown to the customer'`,
          `INSERT INTO items VALUES (1, 1)`,
          `INSERT INTO events (order_id, line_no, title) VALUES (1, 1, 'Shipped')`,
        ]) {
          await run(statement);
        }

        const pulled = await pullSchema({
          execute: driver.execute,
          module: runtime,
        });
        const unmanaged = [
          {
            table: "events",
            constraint: "events_order_id_line_no_fkey",
            definition:
              "FOREIGN KEY (order_id, line_no) REFERENCES items(order_id, line_no) ON DELETE CASCADE",
          },
          { table: "events", column: "shout", generated: "upper(title)" },
          {
            table: "events",
            column: "search",
            generated: "to_tsvector('english'::regconfig, title)",
          },
          {
            table: "events",
            constraint: "events_title_excl",
            definition: "EXCLUDE USING btree (title WITH =)",
          },
          {
            table: "events",
            index: "Events Odd",
            definition:
              'CREATE INDEX "Events Odd" ON events USING btree (title)',
          },
        ];

        expect(pulled.unmanaged).toEqual(unmanaged);
        expect(
          pulled.warnings.map((warning) => [
            warning.code,
            warning.unmanaged === undefined ? "" : "unmanaged",
          ]),
        ).toEqual([
          ["foreign-key", "unmanaged"],
          ["generated-column", "unmanaged"],
          ["generated-column", "unmanaged"],
          ["exclusion", "unmanaged"],
          ["index", "unmanaged"],
          ["comment", ""],
        ]);
        expect(pulled.warnings.at(-1)!.message).toBe(
          '2 comments (1 on a table, 1 on a column) are not carried over: the schema has no place for COMMENT ON text, so the generated module does not hold them and a database built from this schema lacks them; the database keeps its comments ("events", "events.title")',
        );

        const path = join(directory, "schema.ts");
        await writeFile(path, pulled.source);
        const loaded = await import(pathToFileURL(path).href);
        const snapshot = loaded.appSchema.$snapshot();

        // The module exports the list, and the list is what drift reports.
        expect(loaded.unmanaged).toEqual(unmanaged);
        expect(
          (await detectDrift({ execute: driver.execute, snapshot })).map(
            (finding) =>
              [finding.kind, finding.column ?? finding.actual].join(" "),
          ),
        ).toEqual([
          "default-mismatch shout",
          "default-mismatch search",
          "extra-constraint events_order_id_line_no_fkey",
          "extra-constraint events_title_excl",
          "extra-index Events Odd",
        ]);
        expect(
          await detectDrift({
            execute: driver.execute,
            snapshot,
            unmanaged: loaded.unmanaged,
          }),
        ).toEqual([]);

        // Adoption: refused without the list, as before; recorded with it.
        const initial = (await generateMigration({
          directory,
          name: "initial",
          snapshot,
        }))!;
        const runner = (options: { unmanaged?: typeof unmanaged } = {}) =>
          migrator({
            driver,
            directory,
            metadataSchema: namespace,
            verificationDatabaseUrl: url!,
            ...options,
          });

        await expect(runner().adopt()).rejects.toThrow(
          /schema does not match the adoption\/recovery target\ndefault-mismatch/,
        );
        expect(await runner({ unmanaged }).adopt()).toEqual([initial.id]);
        expect((await runner().status()).map((entry) => entry.status)).toEqual([
          "applied",
        ]);

        // The migrations do not create the objects: a later migration that
        // adds them with custom SQL verifies with the list, where the latest
        // snapshot alone would call its generated column a difference.
        const custom = (await generateMigration({
          directory,
          name: "shout",
          empty: true,
        }))!;

        await writeFile(
          join(directory, custom.id, "up.sql"),
          "ALTER TABLE events DROP COLUMN shout;\nALTER TABLE events ADD COLUMN shout text GENERATED ALWAYS AS (upper(title)) STORED;\n",
        );
        await writeFile(
          join(directory, custom.id, "down.sql"),
          "ALTER TABLE events DROP COLUMN shout;\nALTER TABLE events ADD COLUMN shout text;\n",
        );
        await expect(
          verifyMigrations({
            directory,
            url: url!,
            schemaName: namespace,
            metadataSchema: namespace,
          }),
        ).rejects.toThrow(
          'default-mismatch      "events"."shout" (expected nothing, found GENERATED ALWAYS AS (upper(title)) STORED)',
        );
        expect(
          await verifyMigrations({
            directory,
            url: url!,
            schemaName: namespace,
            metadataSchema: namespace,
            unmanaged,
          }),
        ).toMatchObject({ verified: true });

        // An older boundary (the database is one schema change behind) is
        // checked against a replay of the migrations, which builds none of
        // these objects: the list covers that too, and the rows are untouched
        // throughout.
        await generateMigration({
          directory,
          name: "note",
          snapshot: {
            ...snapshot,
            tables: snapshot.tables.map(
              (entry: { sqlName: string; columns: object[] }) =>
                entry.sqlName === "items"
                  ? {
                      ...entry,
                      columns: [
                        ...entry.columns,
                        {
                          name: "note",
                          sqlName: "note",
                          sqlType: "text",
                          notNull: false,
                          unique: false,
                          primaryKey: false,
                        },
                      ],
                    }
                  : entry,
            ),
          },
        });
        await expect(runner().adopt({ to: initial.id })).rejects.toThrow(
          /database catalog does not match the verified migration boundary\n {2}unexpected /,
        );
        expect(await runner({ unmanaged }).adopt({ to: initial.id })).toEqual([
          initial.id,
        ]);
        expect(
          normalizeResult(
            await driver.execute({
              sql: "SELECT title, shout FROM events",
              parameters: [],
            }),
          ).rows,
        ).toEqual([{ title: "Shipped", shout: "SHIPPED" }]);
      }),
    30000,
  );

  test("two foreign keys on one column: one is declared, the other is listed with its definition", () =>
    sandbox(async ({ driver, directory, run }) => {
      for (const statement of [
        `CREATE TABLE accounts (id integer PRIMARY KEY)`,
        `CREATE TABLE people (id integer PRIMARY KEY)`,
        `CREATE TABLE memberships (id integer PRIMARY KEY, owner_id integer NOT NULL,
          CONSTRAINT memberships_account_fk FOREIGN KEY (owner_id) REFERENCES accounts(id) ON DELETE CASCADE,
          CONSTRAINT memberships_person_fk FOREIGN KEY (owner_id) REFERENCES people(id))`,
        `CREATE TABLE notes (id integer PRIMARY KEY, account_id integer REFERENCES accounts(id) ON DELETE CASCADE,
          CONSTRAINT fk_notes_account FOREIGN KEY (account_id) REFERENCES accounts(id))`,
      ]) {
        await run(statement);
      }

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });

      expect(pulled.source).toContain(
        'owner: one(accounts).noIndex.cascade, // pull: foreign key "memberships_person_fk" is not declared: FOREIGN KEY (owner_id) REFERENCES people(id); constraint "memberships_account_fk" is named "memberships_owner_id_fkey"',
      );
      expect(pulled.source).toContain(
        'account: maybe(accounts).noIndex.cascade, // pull: foreign key "fk_notes_account" is not declared: FOREIGN KEY (account_id) REFERENCES accounts(id)',
      );
      expect(
        pulled.warnings.map((warning) => [
          warning.code,
          warning.object,
          warning.message,
        ]),
      ).toEqual([
        [
          "foreign-key",
          "memberships_person_fk",
          `foreign key "memberships_person_fk" is not declared: "memberships.owner_id" has more than one foreign key and the schema declares one per column, here "memberships_account_fk" (the first by name); migrations neither create nor drop "memberships_person_fk", and a database built from this schema lacks it (FOREIGN KEY (owner_id) REFERENCES people(id)); ${UNMANAGED_LISTED}`,
        ],
        [
          "foreign-key",
          "fk_notes_account",
          `foreign key "fk_notes_account" is not declared: "notes.account_id" has more than one foreign key and the schema declares one per column, here "notes_account_id_fkey" (the one with the name the schema gives the key); migrations neither create nor drop "fk_notes_account", and a database built from this schema lacks it (FOREIGN KEY (account_id) REFERENCES accounts(id)); ${UNMANAGED_LISTED}`,
        ],
        [
          "constraint-name",
          "memberships_account_fk",
          'foreign key "memberships_account_fk" will be expected as "memberships_owner_id_fkey"',
        ],
      ]);

      // Drift names what the entries announced, and nothing else.
      const path = join(directory, "keys.ts");
      await writeFile(path, pulled.source);
      const { appSchema } = await import(pathToFileURL(path).href);
      expect(
        (
          await detectDrift({
            execute: driver.execute,
            snapshot: appSchema.$snapshot(),
          })
        )
          .map((finding) =>
            [finding.kind, finding.table, finding.expected ?? finding.actual]
              .join(" ")
              .trim(),
          )
          .sort(),
      ).toEqual([
        "extra-constraint memberships memberships_account_fk",
        "extra-constraint memberships memberships_person_fk",
        "extra-constraint notes fk_notes_account",
        "missing-constraint memberships memberships_owner_id_fkey",
      ]);
    }));

  test("defaults written as a literal of another type keep the value PostgreSQL stores", () =>
    sandbox(async ({ driver, directory, namespace, run }) => {
      await run(`CREATE TABLE codes (
        id integer PRIMARY KEY,
        padded text NOT NULL DEFAULT 'ab '::bpchar,
        short varchar(10) DEFAULT 'ab '::bpchar,
        cut text DEFAULT 'abcdef'::varchar(3),
        kept text DEFAULT 'ab '::varchar(10),
        fixed char(4) DEFAULT 'ab',
        widened double precision DEFAULT '-0.1'::real,
        price numeric DEFAULT '-1.005'::numeric(10,2),
        filled numeric DEFAULT '7'::numeric(10,2)
      )`);

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });

      for (const line of [
        // PostgreSQL drops a bpchar's trailing spaces and cuts at varchar(3).
        'padded: text.default("ab"),',
        'short: varchar(10).default("ab").nullable,',
        'cut: text.default("abc").nullable,',
        'kept: text.default("ab ").nullable,',
        "fixed: customType<string>(\"character(4)\", passthrough<string>()).default(sql`'ab'::bpchar`).nullable, // pull: no builder for character(4)",
        // A real is not the number its text reads as, and numeric(10,2) rounds.
        "widened: doublePrecision.default(sql`'-0.1'::real`).nullable,",
        "price: numeric.default(sql`'-1.005'::numeric(10,2)`).nullable,",
        // ... and fills a number up to two decimals: a fresh row holds 7.00.
        'filled: numeric.default("7.00").nullable,',
      ]) {
        expect(pulled.source).toContain(line);
      }

      const path = join(directory, "codes.ts");
      await writeFile(path, pulled.source);
      const { appSchema } = await import(pathToFileURL(path).href);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: appSchema.$snapshot(),
        }),
      ).toEqual([]);

      // A row of defaults is the same row in a database built from the module.
      const defaults = async (execute: (sql: string) => Promise<unknown>) => {
        await execute("INSERT INTO codes (id) VALUES (1)");

        return normalizeResult(
          (await execute(
            `SELECT '[' || padded || ']' AS padded, '[' || short || ']' AS short, cut, '[' || kept || ']' AS kept, '[' || fixed::text || ']' AS fixed, widened::text, price::text, filled::text FROM codes`,
          )) as Parameters<typeof normalizeResult>[0],
        ).rows[0];
      };
      const original = await defaults(run);

      expect(original).toEqual({
        padded: "[ab]",
        short: "[ab]",
        cut: "abc",
        kept: "[ab ]",
        fixed: "[ab]",
        widened: "-0.10000000149011612",
        price: "-1.01",
        filled: "7.00",
      });
      await rebuilt(namespace, appSchema, async (second) => {
        expect(await defaults(second)).toEqual(original);
      });
    }));

  test("a numeric with a scale above its precision or below zero (PostgreSQL 15+) loads, type-checks and has no drift", () =>
    sandbox(async ({ driver, directory, namespace, run }) => {
      const version = Number(
        normalizeResult(
          await driver.execute({
            sql: "SHOW server_version_num",
            parameters: [],
          }),
        ).rows[0]!.server_version_num,
      );

      // Older servers take a scale from zero to the precision only.
      if (version < 150000) {
        return;
      }

      await run(`CREATE TABLE rates (
        id integer PRIMARY KEY,
        fee numeric(10,4) NOT NULL DEFAULT 1,
        tiny numeric(3,5) NOT NULL DEFAULT 0.00123,
        rounded numeric(5,-2) DEFAULT 12345,
        CONSTRAINT rates_tiny_check CHECK (tiny < 0.01),
        CONSTRAINT rates_twice_check CHECK (tiny * 2 < 0.5),
        CONSTRAINT rates_above_check CHECK (fee > tiny),
        CONSTRAINT rates_below_check CHECK (tiny < fee),
        CONSTRAINT rates_between_check CHECK (fee BETWEEN tiny AND 100),
        CONSTRAINT rates_in_check CHECK (rounded IN (12300, 200))
      )`);
      await run(`CREATE INDEX rates_over_idx ON rates (fee) WHERE fee >= tiny`);

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });

      for (const line of [
        // numeric(3, 5) is refused by the builder: the module would not load.
        'tiny: customType<Decimal>("numeric(3,5)", { base: "numeric" }).default(sql`0.00123`), // pull: no builder for numeric(3,5)',
        'rounded: customType<Decimal>("numeric(5,-2)", { base: "numeric" }).default(sql`12345`).nullable, // pull: no builder for numeric(5,-2)',
        // Declared with numeric's values, it compares and computes with
        // numeric() columns on either side.
        'tiny: rates.tiny.below("0.01"),',
        'twice: rates.tiny.multiply("2").below("0.5"),',
        "above: rates.fee.above(rates.tiny),",
        "below: rates.tiny.below(rates.fee),",
        'between: rates.fee.between(rates.tiny, "100"),',
        'in: rates.rounded.in(["12300", "200"]),',
        "over: index(rates.fee).where(rates.fee.atLeast(rates.tiny)),",
      ]) {
        expect(pulled.source).toContain(line);
      }

      expect(await typeErrors({ "rates.ts": pulled.source })).toBe("");

      const path = join(directory, "rates.ts");
      await writeFile(path, pulled.source);
      const { appSchema } = await import(pathToFileURL(path).href);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: appSchema.$snapshot(),
        }),
      ).toEqual([]);

      const stored = async (execute: (sql: string) => Promise<unknown>) => {
        await execute("INSERT INTO rates (id) VALUES (1)");

        return normalizeResult(
          (await execute(
            "SELECT tiny::text, rounded::text FROM rates",
          )) as Parameters<typeof normalizeResult>[0],
        ).rows[0];
      };
      const original = await stored(run);

      expect(original).toEqual({ tiny: "0.00123", rounded: "12300" });
      await rebuilt(namespace, appSchema, async (second) => {
        expect(await stored(second)).toEqual(original);
      });

      // Through the module the values are exact decimal text, written and read.
      const database = createDatabase({ schema: appSchema, driver });
      await database.rates.insert({
        id: 2,
        fee: "1.5",
        tiny: "0.00999",
        rounded: "12345",
      });
      expect(
        await database.rates(
          (rates: Record<string, unknown>) => ({
            fee: rates.fee,
            tiny: rates.tiny,
            rounded: rates.rounded,
          }),
          {
            where: (rates: { tiny: { is: (value: string) => unknown } }) =>
              rates.tiny.is("0.00999"),
          },
        ),
      ).toEqual([{ fee: "1.5000", tiny: "0.00999", rounded: "12300" }]);
    }));

  test("a number outside a smallint value's range keeps the condition as SQL, and the module loads", () =>
    sandbox(async ({ driver, directory, namespace, run }) => {
      await run(`CREATE TABLE stock (
        id integer PRIMARY KEY,
        boxes smallint NOT NULL,
        per_box smallint NOT NULL,
        total integer NOT NULL,
        CONSTRAINT stock_ratio_check CHECK (boxes / per_box <= 40000),
        CONSTRAINT stock_ratio_small_check CHECK (boxes / per_box <= 100),
        CONSTRAINT stock_boxes_check CHECK (boxes <= 40000),
        CONSTRAINT stock_floor_check CHECK (boxes >= -32768 AND boxes <= 32767),
        CONSTRAINT stock_sum_check CHECK (boxes + per_box <= 40000),
        CONSTRAINT stock_listed_check CHECK (boxes NOT IN (7, 40000)),
        CONSTRAINT stock_range_check CHECK (boxes BETWEEN 0 AND 40000),
        CONSTRAINT stock_reversed_check CHECK (40000 >= boxes * per_box),
        CONSTRAINT stock_step_check CHECK (boxes + 1 <= 40000),
        CONSTRAINT stock_half_check CHECK (boxes / 2 <= 40000),
        CONSTRAINT stock_total_check CHECK (boxes + total <= 2147483647)
      )`);
      await run(
        `CREATE INDEX stock_ratio_idx ON stock (id) WHERE boxes / per_box < 100000`,
      );

      const pulled = await pullSchema({
        execute: driver.execute,
        module: runtime,
      });

      for (const line of [
        // PostgreSQL compares a smallint with any integer; the DSL refuses
        // a number outside the smallint range when the module loads.
        "ratio: sql<boolean>`((${stock.boxes} / ${stock.perBox}) <= 40000)`,",
        "boxes: sql<boolean>`(${stock.boxes} <= 40000)`,",
        "sum: sql<boolean>`((${stock.boxes} + ${stock.perBox}) <= 40000)`,",
        "listed: sql<boolean>`(${stock.boxes} <> ALL (ARRAY[7, 40000]))`,",
        "range: sql<boolean>`((${stock.boxes} >= 0) AND (${stock.boxes} <= 40000))`,",
        "reversed: sql<boolean>`(40000 >= (${stock.boxes} * ${stock.perBox}))`,",
        "ratio: index(stock.id).where(sql<boolean>`(${stock.boxes} / ${stock.perBox}) < 100000`),",
        // Inside the range, and where a literal or an integer column makes
        // the left side an integer, the condition is a predicate.
        "ratioSmall: stock.boxes.quotient(stock.perBox).atMost(100),",
        "floor: stock.boxes.between(-32768, 32767),",
        "step: stock.boxes.plus(1).atMost(40000),",
        "half: stock.boxes.quotient(2).atMost(40000),",
        "total: stock.boxes.plus(stock.total).atMost(2147483647),",
      ]) {
        expect(pulled.source).toContain(line);
      }

      expect(pulled.warnings).toEqual([]);
      expect(await typeErrors({ "stock.ts": pulled.source })).toBe("");

      const path = join(directory, "stock.ts");
      await writeFile(path, pulled.source);
      const { appSchema } = await import(pathToFileURL(path).href);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: appSchema.$snapshot(),
        }),
      ).toEqual([]);

      await rebuilt(namespace, appSchema, async (second) => {
        for (const [row, expected] of [
          ["(1, 100, 2, 5)", "accepted"],
          // 300 / 2 is 150, above the 100 of the small ratio check.
          ["(2, 300, 2, 5)", "violates check constraint"],
          ["(3, 7, 1, 5)", "violates check constraint"],
        ] as const) {
          const insert = `INSERT INTO stock (id, boxes, per_box, total) VALUES ${row}`;

          expect([row, await outcome(run, insert)]).toEqual([row, expected]);
          expect([row, await outcome(second, insert)]).toEqual([row, expected]);
        }
      });
    }));

  test("rules, foreign tables, storage and operator class parameters and a deferrable UNIQUE are reported", () =>
    sandbox(async ({ driver, namespace, run }) => {
      // Servers and their wrappers belong to the database, not to a schema.
      const wrapper = `${namespace}_wrapper`;
      const server = `${namespace}_server`;

      try {
        for (const statement of [
          `CREATE TABLE docs (id integer PRIMARY KEY, title text, body tsvector, a integer, b integer,
            CONSTRAINT docs_a_b_key UNIQUE (a, b) DEFERRABLE INITIALLY DEFERRED) WITH (fillfactor = 70, autovacuum_enabled = false)`,
          `CREATE INDEX docs_body_idx ON docs USING gist (body tsvector_ops (siglen = 500))`,
          `CREATE RULE docs_keep AS ON DELETE TO docs DO INSTEAD NOTHING`,
          `CREATE FOREIGN DATA WRAPPER "${wrapper}"`,
          `CREATE SERVER "${server}" FOREIGN DATA WRAPPER "${wrapper}"`,
          `CREATE FOREIGN TABLE remote_docs (id integer, title text) SERVER "${server}"`,
        ]) {
          await run(statement);
        }

        const pulled = await pullSchema({
          execute: driver.execute,
          module: runtime,
        });

        expect(
          pulled.warnings.map((warning) => [warning.code, warning.message]),
        ).toEqual([
          [
            "foreign-table",
            `foreign table "remote_docs" of server "${server}" is not declared; queries cannot reach it through the schema and migrations neither create nor drop it`,
          ],
          [
            "rule",
            'rule "docs_keep" on "docs" is not declared; the schema does not manage rules, so migrations neither create nor drop it and a database built from this schema lacks it (CREATE RULE docs_keep AS ON DELETE TO docs DO INSTEAD NOTHING;)',
          ],
          [
            "storage-parameters",
            '"docs" has storage parameters the schema cannot declare (fillfactor=70, autovacuum_enabled=false); a database built from this schema creates the table with the defaults',
          ],
          [
            "unique-constraint",
            `multi-column unique constraint "docs_a_b_key" (a, b) is DEFERRABLE INITIALLY DEFERRED, which the schema cannot declare. It is declared as a unique index of the same name, and an index refuses a duplicate at once, where this constraint waits for the end of the transaction: a database built from this schema fails writes that hold a duplicate only for a moment, such as two rows swapping their values. The constraint itself stays undeclared; ${UNMANAGED_LISTED}`,
          ],
          [
            "index",
            `index "docs_body_idx" is declared without its operator class parameters, which the schema cannot declare: body (siglen=500); a database built from this schema creates the index with the operator class's defaults (CREATE INDEX docs_body_idx ON ${namespace}.docs USING gist (body tsvector_ops (siglen='500')))`,
          ],
        ]);
        // Replacing the constraint by an index would make the check immediate.
        expect(pulled.warnings.filter((warning) => warning.fix)).toEqual([]);

        for (const line of [
          `// pull: table "remote_docs" skipped: a foreign table of server "${server}"; the schema declares ordinary tables`,
          '// pull: rule "docs_keep" is not declared',
          "// pull: storage parameters are not declared: fillfactor=70, autovacuum_enabled=false",
          'body: index(docs.body).using("gist"), // pull: operator class parameters are not declared: body (siglen=500)',
          "docs_a_b_key: index(docs.a, docs.b).unique, // pull: the constraint is DEFERRABLE INITIALLY DEFERRED; the index checks at once; name kept exactly",
        ]) {
          expect(pulled.source).toContain(line);
        }
      } finally {
        await run(`DROP FOREIGN DATA WRAPPER IF EXISTS "${wrapper}" CASCADE`);
      }
    }));
});

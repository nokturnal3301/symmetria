import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createDatabase,
  schema,
  table,
  int,
  real,
  text,
  many,
  maybe,
} from "../../../packages/runtime/src";
import {
  bm25,
  embedder,
  fullText,
} from "../../../packages/runtime/src/entries/search";
import { halfvec } from "../../../packages/runtime/src/entries/vector";
import {
  createSchemaSQL,
  detectDrift,
  generateMigration,
  migrationSnapshot,
  migrator,
  pullSchema,
  squashMigrations,
  verifyMigrations,
} from "../../../packages/kit/src";
import { postgres } from "../../support/postgres";
import { hasExtension } from "../../support/extensions";
import { migrationDirectory } from "../../support/directories";

const url = process.env.SYMMETRIA_TEST_DATABASE_URL;
const available = await hasExtension(url, "vector");
const searchable = await hasExtension(url, "pg_search");

/** The vector is the text's length and its word count, and a constant. */
const toy = (name: string) =>
  embedder(
    3,
    async (texts) =>
      texts.map((value) => [value.length, value.split(/\s+/).length, 1]),
    { name },
  );
const first = toy("first-model");
const second = toy("second-model");

type Version = {
  model?: typeof first;
  sources?: "text" | "reply and text";
  half?: boolean;
};

const messages = ({
  model = first,
  sources = "text",
  half = false,
}: Version = {}) =>
  schema({
    messages: table({
      id: int.auto,
      text: text,
      replyText: text.nullable,
      note: halfvec(3).nullable,
    }).search((message) => {
      const meaning =
        sources === "text"
          ? model(message.text)
          : model(message.replyText, message.text);

      return {
        about: {
          words: fullText(message.text),
          meaning: half ? meaning.half : meaning,
        },
      };
    }),
  });

const sandbox = async (
  callback: (context: {
    directory: string;
    rows: (sql: string) => Promise<Record<string, unknown>[]>;
    driver: ReturnType<typeof postgres>;
    runner: () => ReturnType<typeof migrator>;
    /** A driver with connections of its own, as an application started after a migration has. */
    connect: () => ReturnType<typeof postgres>;
  }) => Promise<void>,
  searchPath = "public",
) => {
  const namespace = `search_migrations_${randomUUID().replaceAll("-", "")}`;
  const directory = await migrationDirectory();
  const address = new URL(url!);

  address.searchParams.set(
    "options",
    `-c search_path=${namespace},${searchPath}`,
  );

  const driver = postgres({ url: address.toString(), max: 2 });
  const rows = async (sql: string) => {
    const result = await driver.execute({ sql, parameters: [] });

    return (Array.isArray(result) ? result : result.rows) as Record<
      string,
      unknown
    >[];
  };

  try {
    await rows(`CREATE SCHEMA "${namespace}"`);
    await callback({
      directory,
      rows,
      driver,
      runner: () => migrator({ driver, directory, metadataSchema: namespace }),
      connect: () => postgres({ url: address.toString(), max: 1 }),
    });
  } finally {
    await rows(`DROP SCHEMA "${namespace}" CASCADE`);
    await driver.close();
    await rm(directory, { recursive: true, force: true });
  }
};

describe.skipIf(!available)("search declarations in migrations", () => {
  test("upgrading installs and rolling back removes the guard for cascaded keys", () =>
    sandbox(async ({ directory, rows, driver, runner }) => {
      const owners = table({ id: text, notes: many.setNull });
      const notes = table({
        id: int.auto,
        owner: maybe(owners.notes).onUpdate.cascade,
        body: text,
      }).search((note) => ({
        about: { meaning: first(note.ownerId, note.body) },
        content: { meaning: first(note.body) },
      }));
      const model = schema({ owners, notes });
      const snapshot = model.$snapshot();
      const previous = migrationSnapshot(snapshot);
      for (const table of previous.tables) {
        for (const column of table.columns) {
          if (column.embedding) {
            delete column.embedding.cascade;
          }
        }
      }
      await generateMigration({
        directory,
        name: "initial",
        snapshot: previous,
      });
      await runner().migrate();
      const database = createDatabase({ schema: model, driver });
      await database.owners.insert([{ id: "alice" }, { id: "bob" }]);
      await database.notes.insert({ ownerId: "alice", body: "hi" });
      const stored = async () =>
        (
          await rows("SELECT owner_id, about::text, content::text FROM notes")
        )[0];
      const drift = () =>
        detectDrift({
          execute: driver.execute,
          ignoreTables: ["_symmetria_migrations"],
          snapshot,
        });
      expect(await drift()).toMatchObject([
        { kind: "missing-embedding-trigger", table: "notes" },
      ]);
      const upgrade = (await generateMigration({
        directory,
        name: "guard",
        snapshot,
      }))!;
      expect(await runner().migrate()).toEqual([upgrade.id]);
      expect(await drift()).toEqual([]);
      expect(await stored()).toEqual({
        owner_id: "alice",
        about: "[9,2,1]",
        content: "[2,1,1]",
      });
      await database.owners.byId("alice").update({ id: "a" });
      expect(await stored()).toEqual({
        owner_id: "a",
        about: null,
        content: "[2,1,1]",
      });
      expect(await database.notes.search.missing()).toBe(1);
      expect(await database.notes.search.reindex()).toBe(1);
      expect(await stored()).toMatchObject({ about: "[5,2,1]" });

      // Direct updates can supply the new embedding themselves.
      await database.notes.byId(1).update({ ownerId: "bob", about: [7, 2, 1] });
      expect(await stored()).toMatchObject({ about: "[7,2,1]" });
      await database.owners.byId("bob").delete();
      expect(await stored()).toEqual({
        owner_id: null,
        about: null,
        content: "[2,1,1]",
      });
      expect(await database.notes.search.reindex()).toBe(1);
      expect(await stored()).toMatchObject({ about: "[2,1,1]" });
      expect(
        await generateMigration({ directory, name: "same", snapshot }),
      ).toBeNull();
      expect(await runner().rollback()).toEqual([upgrade.id]);
      expect(await drift()).toMatchObject([
        { kind: "missing-embedding-trigger" },
      ]);
      expect(await runner().migrate()).toEqual([upgrade.id]);
    }));

  test("a cascaded float key can change even when its printed text does not", () =>
    sandbox(async ({ directory, driver, runner, rows }) => {
      const owners = table({ id: real, notes: many });
      const notes = table({
        id: int.auto,
        owner: maybe(owners.notes).onUpdate.cascade,
      }).search((note) => ({
        about: { meaning: first(note.ownerId as never) },
      }));
      await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({ owners, notes }).$snapshot(),
      });
      await runner().migrate();
      await rows("INSERT INTO owners VALUES (1.000001)");
      await rows(
        "INSERT INTO notes(owner_id, about) VALUES (1.000001, '[1,2,3]')",
      );
      await driver.transaction(async (tx) => {
        await tx.execute({
          sql: "SET LOCAL extra_float_digits = -3",
          parameters: [],
        });
        await tx.execute({
          sql: "UPDATE owners SET id = 1.000002",
          parameters: [],
        });
      });
      expect(
        await rows(
          "SELECT owner_id = 1.000002::real AS changed, about::text FROM notes",
        ),
      ).toEqual([{ changed: true, about: null }]);
    }));

  test("embeddings of other columns or another model are cleared, and reindex() computes them again", () =>
    sandbox(async ({ directory, rows, driver, runner }) => {
      await generateMigration({
        directory,
        name: "initial",
        snapshot: messages().$snapshot(),
      });
      await runner().migrate();

      const before = createDatabase({ schema: messages(), driver });

      await before.messages.insert([
        { text: "where are the keys", replyText: "in the garage" },
        { text: "soup recipe", replyText: null },
      ]);

      // The embedded columns change: the stored embeddings describe text alone.
      await expect(
        generateMigration({
          directory,
          name: "reply",
          snapshot: messages({ sources: "reply and text" }).$snapshot(),
        }),
      ).rejects.toThrow(
        'messages.about: The embeddings in "about" are cleared: it embeds reply_text, text instead of text',
      );

      const reply = (await generateMigration({
        directory,
        name: "reply",
        snapshot: messages({ sources: "reply and text" }).$snapshot(),
        allowDestructive: true,
      }))!;

      // The note tells lint of the saved file what generate knew.
      expect(reply.up).toBe(
        '-- symmetria: destructive: the embeddings in "about" are cleared: it embeds reply_text, text instead of text.\nUPDATE "messages" SET "about" = NULL WHERE "about" IS NOT NULL;\n',
      );
      await runner().migrate();

      const after = createDatabase({
        schema: messages({ sources: "reply and text" }),
        driver,
      });

      expect(await after.messages.search.missing()).toBe(2);
      expect(await after.messages.search.reindex()).toBe(2);
      expect(
        await rows("SELECT about::text AS about FROM messages ORDER BY id"),
      ).toEqual([
        {
          about: `[${"in the garage\n\nwhere are the keys".length},7,1]`,
        },
        { about: `[${"soup recipe".length},2,1]` },
      ]);
      expect(
        await detectDrift({
          execute: driver.execute,
          ignoreTables: ["_symmetria_migrations"],
          snapshot: messages({ sources: "reply and text" }).$snapshot(),
        }),
      ).toEqual([]);

      // Another model of the same size reads the same text differently.
      const model = (await generateMigration({
        directory,
        name: "model",
        snapshot: messages({
          sources: "reply and text",
          model: second,
        }).$snapshot(),
        allowDestructive: true,
      }))!;

      expect(model.up).toContain('UPDATE "messages" SET "about" = NULL');

      // Nothing changed, nothing to generate.
      expect(
        await generateMigration({
          directory,
          name: "same",
          snapshot: messages({
            sources: "reply and text",
            model: second,
          }).$snapshot(),
        }),
      ).toBeNull();
    }));

  test("half precision keeps the embeddings, halves the column and pull reads it back", () =>
    sandbox(async ({ directory, rows, driver, runner }) => {
      await generateMigration({
        directory,
        name: "initial",
        snapshot: messages().$snapshot(),
      });
      await runner().migrate();
      await createDatabase({ schema: messages(), driver }).messages.insert([
        { text: "garage keys", note: [0.5, 0.25, 0.125] },
        { text: "soup" },
      ]);

      const half = (await generateMigration({
        directory,
        name: "half",
        snapshot: messages({ half: true }).$snapshot(),
      }))!;

      expect(half.up).toContain(
        'ALTER TABLE "messages" ALTER COLUMN "about" TYPE halfvec(3) USING "about"::halfvec(3)',
      );
      await runner().migrate();
      expect(
        await rows(
          "SELECT pg_typeof(about)::text AS type, about::text AS about FROM messages ORDER BY id",
        ),
      ).toEqual([
        { type: "halfvec", about: "[11,2,1]" },
        { type: "halfvec", about: "[4,1,1]" },
      ]);
      expect(
        await rows(
          "SELECT indexdef FROM pg_indexes WHERE indexname = 'messages_about_meaning_idx'",
        ),
      ).toEqual([
        {
          indexdef: expect.stringContaining("hnsw (about halfvec_cosine_ops)"),
        },
      ]);
      expect(
        await detectDrift({
          execute: driver.execute,
          ignoreTables: ["_symmetria_migrations"],
          snapshot: messages({ half: true }).$snapshot(),
        }),
      ).toEqual([]);

      const halved = createDatabase({
        schema: messages({ half: true }),
        driver,
      });

      expect(
        await halved.messages.search((message) => ({ text: message.text }), {
          about: [11, 2, 1],
          limit: 1,
        }),
      ).toEqual([{ text: "garage keys" }]);

      const pulled = await pullSchema({
        execute: driver.execute,
        module: resolve("packages/runtime/src/index.ts"),
        vectorModule: resolve("packages/runtime/src/entries/vector.ts"),
      });

      expect(pulled.source).toContain("about: halfvec(3).nullable,");
      expect(pulled.source).toContain("note: halfvec(3).nullable,");
      expect(pulled.source).toMatch(/import \{ halfvec \} from /);

      expect(await runner().rollback()).toEqual([half.id]);
      expect(
        await rows(
          "SELECT pg_typeof(about)::text AS type, about::text AS about FROM messages ORDER BY id",
        ),
      ).toEqual([
        { type: "vector", about: "[11,2,1]" },
        { type: "vector", about: "[4,1,1]" },
      ]);
    }));

  test(
    "a snapshot saved without the embedding record: the migration that records it runs no SQL and is tracked like any other",
    () =>
      sandbox(async ({ directory, rows, driver, runner }) => {
        // What a release before the record wrote for the same declaration.
        const unrecorded = migrationSnapshot(messages().$snapshot());

        for (const column of unrecorded.tables[0]!.columns) {
          delete column.embedding;
        }

        const initial = (await generateMigration({
          directory,
          name: "initial",
          snapshot: unrecorded,
        }))!;

        await runner().migrate();
        await createDatabase({ schema: messages(), driver }).messages.insert([
          { text: "where are the keys" },
        ]);

        const record = (await generateMigration({
          directory,
          name: "record",
          snapshot: messages().$snapshot(),
        }))!;
        const statuses = async () =>
          (await runner().status()).map((entry) => [entry.id, entry.status]);
        const embedded = async () =>
          (await rows("SELECT about::text AS about FROM messages"))[0]!.about;

        expect(record.up).toBe(
          "-- symmetria: this migration records the embedding model and source columns of messages.about in the snapshot, so that a later change of them is noticed and clears the stored embeddings; it changes nothing in the database.\n",
        );
        expect(record.down).toBe(record.up);
        expect(await statuses()).toEqual([
          [initial.id, "applied"],
          [record.id, "pending"],
        ]);
        expect(await runner().migrate()).toEqual([record.id]);
        expect(await statuses()).toEqual([
          [initial.id, "applied"],
          [record.id, "applied"],
        ]);
        // The stored embedding is the one the row had.
        expect(await embedded()).toBe(`[${"where are the keys".length},4,1]`);
        expect(
          await detectDrift({
            execute: driver.execute,
            ignoreTables: ["_symmetria_migrations"],
            snapshot: messages().$snapshot(),
          }),
        ).toEqual([]);
        expect(await runner().rollback()).toEqual([record.id]);
        expect(await statuses()).toEqual([
          [initial.id, "applied"],
          [record.id, "pending"],
        ]);
        expect(await embedded()).toBe(`[${"where are the keys".length},4,1]`);
        expect(await runner().migrate()).toEqual([record.id]);
        // Verify applies, rolls back and applies again each migration of the
        // chain on a scratch database.
        expect(await verifyMigrations({ directory, url: url! })).toEqual({
          migrations: [initial.id, record.id],
          verified: true,
        });

        // With the record saved, another model clears what the first one wrote.
        await expect(
          generateMigration({
            directory,
            name: "model",
            snapshot: messages({ model: second }).$snapshot(),
          }),
        ).rejects.toThrow(
          'The embeddings in "about" are cleared: the model changes from first-model to second-model',
        );
        await generateMigration({
          directory,
          name: "model",
          snapshot: messages({ model: second }).$snapshot(),
          allowDestructive: true,
        });
        await runner().migrate();
        expect(await embedded()).toBeNull();
      }),
    30000,
  );

  for (const later of [false, true]) {
    test(`adopt after a squash takes a database that had not applied the migration that only saves the record${later ? ", also with a migration generated since" : ""}`, () =>
      sandbox(async ({ directory, driver, runner }) => {
        // What a release before the record wrote for the same declaration.
        const unrecorded = migrationSnapshot(messages().$snapshot());

        for (const column of unrecorded.tables[0]!.columns) {
          delete column.embedding;
        }

        const initial = (await generateMigration({
          directory,
          name: "initial",
          snapshot: unrecorded,
        }))!;

        // The journal holds the hash of the snapshot without the record.
        await runner().migrate();
        await generateMigration({
          directory,
          name: "record",
          snapshot: messages().$snapshot(),
        });

        const base = (await squashMigrations({ directory, name: "base" }))!;
        const half = later
          ? (await generateMigration({
              directory,
              name: "half",
              snapshot: messages({ half: true }).$snapshot(),
            }))!
          : undefined;

        await expect(runner().migrate()).rejects.toThrow(
          `applied migration "${initial.id}" is missing or out of order in the local chain`,
        );
        // The baseline's hash includes the record, the journal's does not,
        // and the database is the same with it or without.
        expect(await runner().adopt()).toEqual([base.id]);
        expect(
          (await runner().status()).map((entry) => [entry.id, entry.status]),
        ).toEqual([
          [base.id, "applied"],
          ...(half ? [[half.id, "pending"]] : []),
        ]);
        expect(await runner().migrate()).toEqual(half ? [half.id] : []);
        expect(
          await detectDrift({
            execute: driver.execute,
            ignoreTables: ["_symmetria_migrations"],
            snapshot: messages({ half: later }).$snapshot(),
          }),
        ).toEqual([]);
      }));
  }

  test("adopt still refuses a database whose schema is not a local migration's but for the record", () =>
    sandbox(async ({ directory, runner }) => {
      const unrecorded = migrationSnapshot(messages().$snapshot());

      for (const column of unrecorded.tables[0]!.columns) {
        delete column.embedding;
      }

      await generateMigration({
        directory,
        name: "initial",
        snapshot: unrecorded,
      });
      await runner().migrate();
      // The column becomes a halfvec in the migration that saves the record:
      // another type, another schema, with the record or without.
      await generateMigration({
        directory,
        name: "half",
        snapshot: messages({ half: true }).$snapshot(),
      });
      await squashMigrations({ directory, name: "base" });
      await expect(runner().adopt()).rejects.toThrow(
        "symmetria: the database schema matches no local migration; choose the baseline with --to <id> (adopt({ to }) in the API)",
      );
    }));

  // After the squash one more migration that the records cannot tell from the
  // baseline: adopt must not pick the later one, whose SQL never ran here.
  for (const [what, generate, ran] of [
    [
      "a migration that clears the embeddings for another model",
      (directory: string) =>
        generateMigration({
          directory,
          name: "model",
          snapshot: messages({ model: second }).$snapshot(),
          allowDestructive: true,
        }),
      { embedded: 0, seeded: 0 },
    ],
    [
      "a migration that clears the embeddings for other source columns",
      (directory: string) =>
        generateMigration({
          directory,
          name: "sources",
          snapshot: messages({ sources: "reply and text" }).$snapshot(),
          allowDestructive: true,
        }),
      { embedded: 0, seeded: 0 },
    ],
    [
      "a data-only migration",
      async (directory: string) => {
        const seed = (await generateMigration({
          directory,
          name: "seed",
          empty: true,
        }))!;

        await writeFile(
          join(directory, seed.id, "up.sql"),
          `INSERT INTO "messages" ("text") VALUES ('seeded');\n`,
        );

        return seed;
      },
      { embedded: 1, seeded: 1 },
    ],
  ] as const) {
    test(`adopt after a squash refuses to choose between the baseline and ${what}, and takes the baseline with --to`, () =>
      sandbox(async ({ directory, rows, driver, runner }) => {
        const unrecorded = migrationSnapshot(messages().$snapshot());

        for (const column of unrecorded.tables[0]!.columns) {
          delete column.embedding;
        }

        await generateMigration({
          directory,
          name: "initial",
          snapshot: unrecorded,
        });
        await runner().migrate();
        await createDatabase({ schema: messages(), driver }).messages.insert([
          { text: "where are the keys" },
        ]);
        await generateMigration({
          directory,
          name: "record",
          snapshot: messages().$snapshot(),
        });

        const base = (await squashMigrations({ directory, name: "base" }))!;
        const later = (await generate(directory))!;
        const counts = async () =>
          (
            await rows(
              `SELECT count(about)::int AS embedded, count(*) FILTER (WHERE "text" = 'seeded')::int AS seeded FROM messages`,
            )
          )[0];

        // With the records left out both end at the journal's schema, as two
        // migrations with one hash do: recording the later one would skip
        // its SQL.
        await expect(runner().adopt()).rejects.toThrow(
          `symmetria: the database schema matches multiple local migrations (${base.id}, ${later.id}); migrations that change only data cannot be told apart by schema, so choose the baseline with --to <id> (adopt({ to }) in the API)`,
        );
        expect(await counts()).toEqual({ embedded: 1, seeded: 0 });
        expect(await runner().adopt({ to: base.id })).toEqual([base.id]);
        expect(
          (await runner().status()).map((entry) => [entry.id, entry.status]),
        ).toEqual([
          [base.id, "applied"],
          [later.id, "pending"],
        ]);
        // The later migration runs, and does what its SQL says.
        expect(await runner().migrate()).toEqual([later.id]);
        expect(await counts()).toEqual(ran);
      }));
  }

  test("adopt after a squash answers only for a chain whose every migration ends at a snapshot the directory holds", () =>
    sandbox(async ({ directory, runner }) => {
      const unrecorded = migrationSnapshot(messages().$snapshot());

      for (const column of unrecorded.tables[0]!.columns) {
        delete column.embedding;
      }

      await generateMigration({
        directory,
        name: "initial",
        snapshot: unrecorded,
      });
      await runner().migrate();
      await generateMigration({
        directory,
        name: "record",
        snapshot: messages().$snapshot(),
      });

      const base = (await squashMigrations({ directory, name: "base" }))!;
      const seed = (await generateMigration({
        directory,
        name: "seed",
        empty: true,
      }))!;

      // A data-only migration and then a change of the schema: the snapshot
      // before the latest migration is the baseline's and the seed's.
      await generateMigration({
        directory,
        name: "half",
        snapshot: messages({ half: true }).$snapshot(),
      });
      await expect(runner().adopt()).rejects.toThrow(
        `the database schema matches multiple local migrations (${base.id}, ${seed.id})`,
      );

      // Two more, the second back to a vector column: the latest snapshot
      // is the journal's schema again but for the records, while those of
      // the baseline and the seed are no longer held, so nothing tells that
      // they match as well. Taking the latest would record the seed and the
      // migration that clears the embeddings without running them.
      await generateMigration({
        directory,
        name: "model",
        snapshot: messages({ half: true, model: second }).$snapshot(),
        allowDestructive: true,
      });
      await generateMigration({
        directory,
        name: "plain",
        snapshot: messages({ model: second }).$snapshot(),
      });
      await expect(runner().adopt()).rejects.toThrow(
        "symmetria: the database schema matches no local migration; choose the baseline with --to <id> (adopt({ to }) in the API)",
      );
    }));

  test("adopt after a squash does not take a later migration that alone ends at the journal's schema", () =>
    sandbox(async ({ directory, rows, driver, runner }) => {
      const unrecorded = migrationSnapshot(messages().$snapshot());

      for (const column of unrecorded.tables[0]!.columns) {
        delete column.embedding;
      }

      await generateMigration({
        directory,
        name: "initial",
        snapshot: unrecorded,
      });
      await runner().migrate();
      await createDatabase({ schema: messages(), driver }).messages.insert([
        { text: "where are the keys" },
      ]);

      // The directory went on without this database: the column became a
      // halfvec and the chain was squashed, then one migration made it a
      // vector again for another model. Its snapshot is the journal's schema
      // but for the records, and the baseline's is not, so it is the only
      // match: taking it would record the migration that clears the
      // embeddings of the first model without running it.
      await generateMigration({
        directory,
        name: "half",
        snapshot: messages({ half: true }).$snapshot(),
      });

      await squashMigrations({ directory, name: "base" });
      await generateMigration({
        directory,
        name: "back",
        snapshot: messages({ model: second }).$snapshot(),
        allowDestructive: true,
      });

      await expect(runner().adopt()).rejects.toThrow(
        "symmetria: the database schema matches no local migration; choose the baseline with --to <id> (adopt({ to }) in the API)",
      );
      // Nothing was recorded, and the embedding is still there.
      await expect(runner().status()).rejects.toThrow(
        'applied migration "000001_initial" is missing',
      );
      expect(
        await rows("SELECT count(about)::int AS embedded FROM messages"),
      ).toEqual([{ embedded: 1 }]);
    }));
});

describe.skipIf(!searchable)("bm25 searches in migrations", () => {
  const documents = (key: "id" | "key", title: "title" | "heading") =>
    schema({
      documents: table({
        [key]: key === "id" ? int.auto : int.auto.primaryKey,
        [title]: text,
        body: text.nullable,
      } as {
        id: typeof int.auto;
        title: typeof text;
        body: typeof text.nullable;
      }).search((document) => ({
        about: {
          words: bm25([
            (document as unknown as Record<string, typeof document.title>)[
              title
            ]!,
            document.body,
          ]),
        },
      })),
    });

  test("a BM25 search with vectors verifies outside public on a fresh database", () =>
    sandbox(async ({ directory }) => {
      const indexed = table({ id: int.auto, body: text }).search(
        ({ body }) => ({
          about: { words: bm25(body), meaning: first(body) },
        }),
      );
      await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({ indexed }).$snapshot(),
      });
      expect(
        (
          await verifyMigrations({
            directory,
            url: url!,
            schemaName: "app",
            metadataSchema: "app",
          })
        ).verified,
      ).toBe(true);
    }));

  test("the schema's SQL applies where neither pg_search nor vector is created yet", async () => {
    // pg_search requires vector, and a search by words alone names only
    // pg_search. template0 has no extension created, whatever the image put
    // into template1.
    const name = `search_bare_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const target = new URL(url!);
    const admin = postgres({ url: url!, max: 1 });

    target.pathname = `/${name}`;
    await admin.execute({
      sql: `CREATE DATABASE "${name}" TEMPLATE template0`,
      parameters: [],
    });
    const bare = postgres({ url: target.toString(), max: 1 });

    try {
      await bare.execute({ sql: "CREATE SCHEMA app", parameters: [] });
      await bare.execute({ sql: "SET search_path = app", parameters: [] });
      for (const { sql } of createSchemaSQL(
        documents("id", "title").$snapshot(),
      )) {
        await bare.execute({ sql, parameters: [] });
      }

      const result = await bare.execute({
        sql: "SELECT extname FROM pg_extension WHERE extname IN ('pg_search', 'vector') ORDER BY 1",
        parameters: [],
      });

      expect(Array.isArray(result) ? result : result.rows).toEqual([
        { extname: "pg_search" },
        { extname: "vector" },
      ]);
      // Stand in for an extension that supplies a table of its own, like
      // PostGIS's spatial_ref_sys. This database is private to this test.
      await bare.execute({
        sql: "CREATE TABLE supplied (id integer PRIMARY KEY)",
        parameters: [],
      });
      await bare.execute({
        sql: "ALTER EXTENSION vector ADD TABLE supplied",
        parameters: [],
      });
      const pulled = await pullSchema({ execute: bare.execute });
      expect(pulled.tables).toEqual(["documents"]);
      // The index depends on pg_search; the table itself needs no vector.
      expect(pulled.extensions).toEqual(["pg_search"]);
      expect(
        (
          await pullSchema({
            execute: bare.execute,
            ignoreTables: ["documents"],
          })
        ).extensions,
      ).toEqual([]);
      expect(
        await detectDrift({
          execute: bare.execute,
          snapshot: documents("id", "title").$snapshot(),
        }),
      ).toEqual([]);
    } finally {
      await bare.close();
      await admin.execute({
        sql: `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
        parameters: [],
      });
      await admin.close();
    }
  });

  for (const [what, key, title, renamed] of [
    ["a column the search reads", "id", "heading", { title: "heading" }],
    ["the key column", "key", "title", { id: "key" }],
  ] as const) {
    test(
      `a rename of ${what} builds the bm25 index again, and the table stays usable`,
      () =>
        sandbox(async ({ directory, driver, runner, connect }) => {
          const before = documents("id", "title");
          const after = documents(key, title);

          await generateMigration({
            directory,
            name: "initial",
            snapshot: before.$snapshot(),
          });
          await runner().migrate();
          await createDatabase({ schema: before, driver }).documents.insert([
            { title: "Garage keys", body: "The keys are in the blue box." },
            { title: "Soup", body: "beet soup recipe" },
          ]);

          // pg_search keeps the names of the columns in its index: without the
          // rebuild every search fails, after a renamed key every statement
          // that touches the table.
          const rename = (await generateMigration({
            directory,
            name: "rename",
            snapshot: after.$snapshot(),
            renames: { columns: { documents: renamed } },
          }))!;

          expect(
            rename.up.split(";\n\n").map((line) => line.split(" ")[0]),
          ).toEqual(["DROP", "ALTER", "CREATE"]);
          await runner().migrate();

          // An application started after the migration: new connections.
          const fresh = connect();

          try {
            const database = createDatabase({ schema: after, driver: fresh });
            const titles = (
              database.documents as unknown as {
                search: (
                  shape: (document: Record<string, unknown>) => object,
                  options: object,
                ) => Promise<Record<string, unknown>[]>;
              }
            ).search((document) => ({ title: document[title] }), {
              about: "keys",
            });

            expect(await titles).toEqual([{ title: "Garage keys" }]);
            expect(
              await fresh.execute({
                sql: `UPDATE documents SET body = 'changed' WHERE "${key}" = 2`,
                parameters: [],
              }),
            ).toMatchObject({ affectedRows: 1 });
            expect(
              await detectDrift({
                execute: fresh.execute,
                ignoreTables: ["_symmetria_migrations"],
                snapshot: after.$snapshot(),
              }),
            ).toEqual([]);
          } finally {
            await fresh.close();
          }

          // The way back builds it again under the earlier names.
          expect(await runner().rollback()).toEqual([rename.id]);

          const restored = connect();

          try {
            expect(
              await createDatabase({
                schema: before,
                driver: restored,
              }).documents.search((document) => ({ title: document.title }), {
                about: "soup",
              }),
            ).toEqual([{ title: "Soup" }]);
          } finally {
            await restored.close();
          }
        }, "public,paradedb"),
      30000,
    );
  }
});

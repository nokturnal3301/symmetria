import { expect, test } from "bun:test";
import {
  schema,
  table,
  int,
  text,
  varchar,
} from "../../../packages/runtime/src";
import {
  bm25,
  embedder,
  fullText,
} from "../../../packages/runtime/src/entries/search";
import {
  createSchemaSQL,
  diffSchemas,
  discardMigration,
  generateMigration,
  lintMigration,
  lintMigrationSQL,
  loadMigrationState,
  migrationSnapshot,
  parseMigrationSnapshot,
  squashMigrations,
} from "../../../packages/kit/src";
import { withMigrationDirectory } from "../../support/directories";

const model = embedder(4, async (texts) => texts.map(() => [0, 0, 0, 1]), {
  name: "four",
});
const plain = () => table({ id: int.auto, title: text, body: text });

test("a searched table migrates as a vector column, its indexes and the extensions", () => {
  const documents = plain().search((document) => ({
    about: {
      words: bm25({ A: document.title, B: document.body }),
      meaning: model(document.title, document.body),
    },
  }));

  expect(
    createSchemaSQL(schema({ documents }).$snapshot()).map(({ sql }) => sql),
  ).toEqual([
    // pg_search references public.vector even on a non-public search_path.
    'CREATE EXTENSION IF NOT EXISTS "vector" SCHEMA "public" CASCADE',
    'CREATE EXTENSION IF NOT EXISTS "pg_search" CASCADE',
    [
      'CREATE TABLE "documents" (',
      '  "id" integer GENERATED ALWAYS AS IDENTITY NOT NULL,',
      '  "title" text NOT NULL,',
      '  "body" text NOT NULL,',
      '  "about" vector(4),',
      '  CONSTRAINT "documents_pkey" PRIMARY KEY ("id")',
      ")",
    ].join("\n"),
    'CREATE INDEX "documents_about_meaning_idx" ON "documents" USING hnsw ("about" vector_cosine_ops)',
    'CREATE INDEX "documents_about_words_idx" ON "documents" USING bm25 ("id", "title", "body")',
  ]);
});

test("adding a search to an existing table adds the column and indexes, and removing it drops them", () => {
  const before = schema({ documents: plain() }).$snapshot();
  const after = schema({
    documents: plain().search((document) => ({
      about: {
        words: fullText(document.body),
        meaning: model(document.body),
      },
    })),
  }).$snapshot();
  const added = diffSchemas(before, after);

  expect(added.up).toEqual([
    'CREATE EXTENSION IF NOT EXISTS "vector" CASCADE',
    'ALTER TABLE "documents" ADD COLUMN "about" vector(4)',
    `ALTER TABLE "documents" ADD COLUMN "about_words" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce("body", '')), 'A')) STORED`,
    'CREATE INDEX "documents_about_meaning_idx" ON "documents" USING hnsw ("about" vector_cosine_ops)',
    'CREATE INDEX "documents_about_words_idx" ON "documents" USING gin ("about_words")',
  ]);
  expect(added.down).toContain('ALTER TABLE "documents" DROP COLUMN "about"');
  expect(added.down).toContain(
    'ALTER TABLE "documents" DROP COLUMN "about_words"',
  );
  // The stored document is computed for every row, and holds nothing of its own.
  expect(
    lintMigration(added).map(
      (finding) => `${finding.level}: ${finding.column}`,
    ),
  ).toContain("caution: about_words");
  expect(
    lintMigration(diffSchemas(after, before)).filter(
      (finding) => finding.column === "about_words",
    ),
  ).toEqual([]);

  // A source column that changes its type takes the document with it:
  // PostgreSQL refuses to retype a column a generated column is computed from.
  const wider = schema({
    documents: table({ id: int.auto, body: varchar(200) }).search(
      (document) => ({ about: { words: fullText(document.body) } }),
    ),
  }).$snapshot();
  const narrower = schema({
    documents: table({ id: int.auto, body: varchar(100) }).search(
      (document) => ({ about: { words: fullText(document.body) } }),
    ),
  }).$snapshot();

  expect(diffSchemas(narrower, wider).up).toEqual([
    'DROP INDEX "documents_about_words_idx"',
    'ALTER TABLE "documents" DROP COLUMN "about_words"',
    'ALTER TABLE "documents" ALTER COLUMN "body" TYPE varchar(200)',
    `ALTER TABLE "documents" ADD COLUMN "about_words" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce("body", '')), 'A')) STORED`,
    'CREATE INDEX "documents_about_words_idx" ON "documents" USING gin ("about_words")',
  ]);
  // A renamed source column leaves it alone: PostgreSQL follows the rename.
  const renamed = schema({
    documents: table({ id: int.auto, text: varchar(100) }).search(
      (document) => ({ about: { words: fullText(document.text) } }),
    ),
  }).$snapshot();

  expect(
    diffSchemas(narrower, renamed, {
      renames: { columns: { documents: { body: "text" } } },
    }).up,
  ).toEqual(['ALTER TABLE "documents" RENAME COLUMN "body" TO "text"']);
  // The same declaration again is no change.
  expect(diffSchemas(after, after).up).toEqual([]);
});

test("a source column that leaves is dropped after the document computed from it", () => {
  const both = schema({
    documents: table({ id: int.auto, title: text, body: text }).search(
      (document) => ({
        about: { words: fullText([document.title, document.body]) },
      }),
    ),
  }).$snapshot();
  const titleOnly = schema({
    documents: table({ id: int.auto, title: text }).search((document) => ({
      about: { words: fullText([document.title]) },
    })),
  }).$snapshot();
  const { up, down } = diffSchemas(both, titleOnly);

  // PostgreSQL refuses to drop a column a generated column depends on.
  expect(up.indexOf('ALTER TABLE "documents" DROP COLUMN "about_words"')).toBe(
    up.indexOf('ALTER TABLE "documents" DROP COLUMN "body"') - 1,
  );
  expect(up.filter((statement) => statement.includes("DROP COLUMN"))).toEqual([
    'ALTER TABLE "documents" DROP COLUMN "about_words"',
    'ALTER TABLE "documents" DROP COLUMN "body"',
  ]);
  expect(
    down.findIndex((statement) => statement.includes('ADD COLUMN "body"')),
  ).toBeLessThan(
    down.findIndex((statement) =>
      statement.includes('ADD COLUMN "about_words"'),
    ),
  );
});

test("a model of another length empties the embeddings instead of failing on them", () => {
  const eight = embedder(8, async (texts) => texts.map(() => Array(8).fill(0)));
  const declared = (meaning: typeof model) =>
    schema({
      documents: plain().search((document) => ({
        about: { meaning: meaning(document.body) },
      })),
    }).$snapshot();
  const plan = diffSchemas(declared(model), declared(eight));

  // The statements as they run; each carries a note for lint above it.
  const executed = (statements: readonly string[]) =>
    statements.map((sql) =>
      sql.replace(/^-- symmetria: destructive: .*\n/, ""),
    );

  expect(executed(plan.up)).toContain(
    'ALTER TABLE "documents" ALTER COLUMN "about" TYPE vector(8) USING NULL',
  );
  expect(executed(plan.down)).toContain(
    'ALTER TABLE "documents" ALTER COLUMN "about" TYPE vector(4) USING NULL',
  );
  expect(
    lintMigration(plan).map((finding) => [finding.level, finding.message]),
  ).toContainEqual([
    "destructive",
    'Column "about" changes from vector(4) to vector(8): stored vectors of 4 numbers cannot become vectors of 8, so the column is emptied.',
  ]);
});

test("lint says a stored document is computed again exactly when the migration drops and adds it", () => {
  const notes = (title: "title" | "heading", type: typeof text = text) =>
    schema({
      notes: table({ id: int.auto, [title]: type, body: text.nullable } as {
        id: typeof int.auto;
        title: typeof text;
        body: typeof text.nullable;
      }).search((note) => ({
        about: {
          words: fullText([
            (note as unknown as Record<string, typeof note.title>)[title]!,
            note.body,
          ]),
          meaning: model(
            (note as unknown as Record<string, typeof note.title>)[title]!,
          ),
        },
      })),
    }).$snapshot();
  const REWRITE =
    'Column "about_words" is computed and stored for every existing row; PostgreSQL rewrites the table and builds every index on it again, the vector index "notes_about_meaning_idx" too, while it holds a lock that blocks reads and writes.';
  const messages = (plan: ReturnType<typeof diffSchemas>, renames = {}) =>
    lintMigration(plan, renames).map((finding) => finding.message);

  // A renamed source column changes the text of the expression and nothing
  // in the table: the migration is the rename, and lint has nothing to say.
  const renames = { columns: { notes: { title: "heading" } } };
  const renamed = diffSchemas(notes("title"), notes("heading"), { renames });

  expect(renamed.up).toEqual([
    'ALTER TABLE "notes" RENAME COLUMN "title" TO "heading"',
  ]);
  expect(messages(renamed, renames)).toEqual([]);

  // A source column that changes its type, also one that only gets wider,
  // takes the document with it: lint says what the dropped and added column
  // costs.
  const retyped = diffSchemas(
    notes("title", varchar(100) as unknown as typeof text),
    notes("title"),
  );

  expect(retyped.up).toContain('ALTER TABLE "notes" DROP COLUMN "about_words"');
  expect(messages(retyped)).toEqual([
    'Column "title" widens from varchar(100) to text: every value fits, and PostgreSQL changes the declaration in place, without rewriting the table.',
    REWRITE,
  ]);
  // The same declaration again reports nothing; another expression is
  // computed again.
  expect(messages(diffSchemas(notes("title"), notes("title")))).toEqual([]);
  expect(
    messages(
      diffSchemas(
        notes("title"),
        schema({
          notes: table({
            id: int.auto,
            title: text,
            body: text.nullable,
          }).search((note) => ({
            about: {
              words: fullText([note.title]),
              meaning: model(note.title),
            },
          })),
        }).$snapshot(),
      ),
    ),
  ).toEqual([REWRITE]);
});

test("a renamed column a bm25 search reads builds its index again, and no other rename does", () => {
  const documents = (
    key: "id" | "key",
    title: "title" | "heading",
    extra: "note" | "remark",
    words: typeof bm25 | typeof fullText = bm25,
  ) =>
    schema({
      documents: table({
        [key]: key === "id" ? int.auto : int.auto.primaryKey,
        [title]: text,
        body: text.nullable,
        [extra]: text.nullable,
      } as {
        id: typeof int.auto;
        title: typeof text;
        body: typeof text.nullable;
        note: typeof text.nullable;
      }).search((document) => ({
        about: {
          words: words([
            (document as unknown as Record<string, typeof document.title>)[
              title
            ]!,
            document.body,
          ]),
        },
      })),
    }).$snapshot();
  const plan = (after: ReturnType<typeof documents>, columns: object) => {
    const renames = { columns: { documents: columns } } as {
      columns: Record<string, Record<string, string>>;
    };
    const result = diffSchemas(documents("id", "title", "note"), after, {
      renames,
    });

    return { ...result, findings: lintMigration(result, renames) };
  };

  // pg_search keeps the names of the columns in its index: under the old
  // name every search fails, after a renamed key every read of the table.
  const heading = plan(documents("id", "heading", "note"), {
    title: "heading",
  });

  expect(heading.up).toEqual([
    'DROP INDEX "documents_about_words_idx"',
    'ALTER TABLE "documents" RENAME COLUMN "title" TO "heading"',
    'CREATE INDEX "documents_about_words_idx" ON "documents" USING bm25 ("id", "heading", "body")',
  ]);
  expect(heading.down).toEqual([
    'DROP INDEX "documents_about_words_idx"',
    'ALTER TABLE "documents" RENAME COLUMN "heading" TO "title"',
    'CREATE INDEX "documents_about_words_idx" ON "documents" USING bm25 ("id", "title", "body")',
  ]);
  // Rated as any index the migration builds.
  expect(
    heading.findings.map((finding) => [finding.level, finding.message]),
  ).toEqual([
    [
      "caution",
      'Index "documents_about_words_idx" is created inside the migration transaction and blocks writes while it builds.',
    ],
  ]);
  expect(
    lintMigrationSQL(`${heading.up.join(";\n")};`).map((finding) => [
      finding.statement,
      finding.level,
    ]),
  ).toEqual([
    [1, "caution"],
    [3, "caution"],
  ]);

  const key = plan(documents("key", "title", "note"), { id: "key" });

  expect(key.up).toEqual([
    'DROP INDEX "documents_about_words_idx"',
    'ALTER TABLE "documents" RENAME COLUMN "id" TO "key"',
    'CREATE INDEX "documents_about_words_idx" ON "documents" USING bm25 ("key", "title", "body")',
  ]);

  // A column the search does not read, and a search by fullText(), whose
  // index PostgreSQL follows through the rename: the rename alone.
  const remark = plan(documents("id", "title", "remark"), { note: "remark" });

  expect(remark.up).toEqual([
    'ALTER TABLE "documents" RENAME COLUMN "note" TO "remark"',
  ]);
  expect(remark.findings).toEqual([]);

  const renames = { columns: { documents: { title: "heading" } } };

  expect(
    diffSchemas(
      documents("id", "title", "note", fullText),
      documents("id", "heading", "note", fullText),
      { renames },
    ).up,
  ).toEqual(['ALTER TABLE "documents" RENAME COLUMN "title" TO "heading"']);
});

test("a snapshot saved without the embedding record gets a migration that only records it", () =>
  withMigrationDirectory(async (directory) => {
    const declared = (meaning: typeof model) =>
      schema({
        documents: plain().search((document) => ({
          about: { meaning: meaning(document.body) },
        })),
      }).$snapshot();
    // What a release before the record wrote for the same declaration.
    const unrecorded = migrationSnapshot(declared(model));

    for (const column of unrecorded.tables[0]!.columns) {
      delete column.embedding;
    }

    await generateMigration({
      directory,
      name: "initial",
      snapshot: unrecorded,
    });

    const recorded = (await generateMigration({
      directory,
      name: "record",
      snapshot: declared(model),
    }))!;
    const NOTE =
      "-- symmetria: this migration records the embedding model and source columns of documents.about in the snapshot, so that a later change of them is noticed and clears the stored embeddings; it changes nothing in the database.\n";

    // No statement in either direction, and the snapshot holds the record.
    expect([recorded.id, recorded.up, recorded.down]).toEqual([
      "000002_record",
      NOTE,
      NOTE,
    ]);
    expect(recorded.manifest.before).not.toBe(recorded.manifest.after);
    expect(lintMigrationSQL(recorded.up)).toEqual([]);

    const state = await loadMigrationState(directory);

    expect(
      state.snapshot.tables[0]!.columns.find(
        (column) => column.name === "about",
      )?.embedding,
    ).toEqual({ model: "four", sources: ["body"] });
    // It is written once.
    expect(
      await generateMigration({
        directory,
        name: "again",
        snapshot: declared(model),
      }),
    ).toBeNull();

    // From here a change of the model is noticed and cleared.
    const other = embedder(4, async (texts) => texts.map(() => [1, 0, 0, 0]), {
      name: "other",
    });

    await expect(
      generateMigration({
        directory,
        name: "model",
        snapshot: declared(other),
      }),
    ).rejects.toThrow(
      'The embeddings in "about" are cleared: the model changes from four to other',
    );

    // Discard takes the record back, and generate writes it again.
    expect(await discardMigration({ directory })).toEqual({
      id: "000002_record",
      source: "journal",
    });
    expect(
      (await loadMigrationState(directory)).snapshot.tables[0]!.columns.some(
        (column) => column.embedding,
      ),
    ).toBe(false);
    expect(
      (await generateMigration({
        directory,
        name: "record",
        snapshot: declared(model),
      }))!.up,
    ).toBe(NOTE);

    // Squash keeps the record: it is in the snapshot, not in the SQL.
    const squashed = (await squashMigrations({ directory, name: "baseline" }))!;

    expect(squashed.up).not.toContain("records the embedding");
    expect(
      squashed.snapshot.tables[0]!.columns.find(
        (column) => column.name === "about",
      )?.embedding,
    ).toEqual({ model: "four", sources: ["body"] });

    // Other changes save the record with their own migration, as before.
    expect(
      diffSchemas(
        unrecorded,
        schema({
          documents: table({
            id: int.auto,
            title: text,
            body: text,
            note: text.nullable,
          }).search((document) => ({
            about: { meaning: model(document.body) },
          })),
        }).$snapshot(),
      ).up,
    ).toEqual(['ALTER TABLE "documents" ADD COLUMN "note" text']);
    // A record that is not one is refused as an invalid snapshot.
    expect(() =>
      parseMigrationSnapshot(
        JSON.parse(
          JSON.stringify(migrationSnapshot(declared(model))).replace(
            /"embedding":\{[^}]*\}/,
            '"embedding":null',
          ),
        ),
      ),
    ).toThrow("symmetria: invalid migration snapshot");
  }));

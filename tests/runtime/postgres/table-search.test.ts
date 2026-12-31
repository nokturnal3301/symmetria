import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  schema,
  table,
  one,
  many,
  int,
  text,
  uuid,
  date,
  numeric,
  inet,
  customType,
  jsonb,
  oneOf,
  sql,
  type Predicate,
} from "../../../packages/runtime/src";
import {
  bm25,
  embedder,
  fullText,
} from "../../../packages/runtime/src/entries/search";
import { voyage } from "../../../packages/runtime/src/entries/voyage";
import { testDatabase } from "../../../packages/kit/src/testing";
import { postgres } from "../../support/postgres";
import { hasExtension } from "../../support/extensions";

/**
 * Stands in for an embedding model: every topic has a direction, and a text
 * points towards the topics whose words it contains, in any language.
 */
const TOPICS = [
  ["garage", "гараж", "гаража", "keys", "ключи", "car", "машина", "автомобиль"],
  ["soup", "борщ", "борща", "recipe", "рецепт", "beet", "свёкла"],
  ["database", "postgres", "index", "vacuum"],
];
const direction = (value: string): number[] => {
  const words = value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const vector = TOPICS.map(
    (topic) => words.filter((word) => topic.includes(word)).length,
  );
  const length = Math.hypot(...vector);

  return length ? vector.map((component) => component / length) : [1, 1, 1];
};
const asked: { kind: string; count: number }[] = [];
const topics = embedder(
  3,
  async (texts, kind) => {
    asked.push({ kind, count: texts.length });

    return texts.map(direction);
  },
  { name: "topics" },
);

/** The hidden embedding is a column by name, though not part of the typed row. */
const unembedded = (chunk: object) =>
  (chunk as { about: { is: (value: null) => Predicate } }).about.is(null);

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;
const withVector = await hasExtension(databaseUrl, "vector");
const withBm25 = withVector && (await hasExtension(databaseUrl, "pg_search"));

const model = (words: typeof fullText | typeof bm25) => {
  const notes = table({ id: int.auto, title: text, chunks: many.cascade });
  const chunks = table({
    id: int.auto,
    note: one(notes.chunks),
    owner: text,
    title: text,
    content: text,
  }).search((chunk) => ({
    about: {
      words: words({ A: chunk.title, B: chunk.content }),
      meaning: topics(chunk.title, chunk.content),
    },
  }));

  return schema({ notes, chunks });
};

const suite = (name: string, words: typeof fullText | typeof bm25) => () => {
  const searched = model(words);
  let isolated: Awaited<ReturnType<typeof testDatabase<typeof searched>>>;
  let database: typeof isolated.database;

  // Both suites share the model; each counts from where it started.
  let started = 0;

  beforeAll(async () => {
    started = asked.length;
    isolated = await testDatabase({
      url: databaseUrl!,
      schema: searched,
      prefix: `symmetria_search_${name}`,
      max: 2,
      searchPath: ["public", "paradedb"],
    });
    database = isolated.database;

    const note = await database.notes.insert({ title: "Home" }).returning("id");

    await database.chunks.insert([
      {
        noteId: note.id,
        owner: "ada",
        title: "Гараж",
        content: "Ключи от гаража лежат в синей коробке.",
      },
      {
        noteId: note.id,
        owner: "ada",
        title: "Обед",
        content: "Рецепт борща: свёкла и два часа времени.",
      },
      {
        noteId: note.id,
        owner: "ada",
        title: "Работа",
        content: "Postgres vacuum and index notes.",
      },
      {
        noteId: note.id,
        owner: "ada",
        title: "Стоянка",
        content: "Автомобиль стоит во дворе, машина заперта.",
      },
      {
        noteId: note.id,
        owner: "grace",
        title: "Гараж",
        content: "Ключи от гаража у соседа.",
      },
    ]);
  });

  afterAll(async () => {
    await isolated?.close();
  });

  test("rows are written with their embeddings, asked for once", async () => {
    expect(asked.slice(started, started + 1)).toEqual([
      { kind: "document", count: 5 },
    ]);
    expect(
      await database.chunks({ where: (chunk) => unembedded(chunk) }).count(),
    ).toBe(0);
    expect(Object.keys((await database.chunks({ limit: 1 }))[0]!)).toEqual([
      "id",
      "noteId",
      "owner",
      "title",
      "content",
    ]);
  });

  test("words and meaning are merged, best first, inside the filter", async () => {
    const rows = await database.chunks.search(
      (chunk) => ({ title: chunk.title, note: chunk.note.title }),
      { where: { owner: "ada" }, about: "Где ключи от гаража?", limit: 3 },
    );

    // The garage note matches both ways; the parking note only by meaning
    // (no word of the question is in it), and grace's note is filtered out.
    expect(rows.slice(0, 2)).toEqual([
      { title: "Гараж", note: "Home" },
      { title: "Стоянка", note: "Home" },
    ]);
    expect(rows.partial).toBeUndefined();
  });

  test("each way of searching also works by itself", async () => {
    const byWords = await database.chunks.search(
      (chunk) => ({ title: chunk.title }),
      {
        about: { text: "борща" },
        where: { owner: "ada" },
        candidates: 10,
        limit: 1,
      },
    );

    expect(byWords).toEqual([{ title: "Обед" }]);

    const byMeaning = await database.chunks.search(
      (chunk) => ({ title: chunk.title }),
      { about: direction("postgres"), where: { owner: "ada" }, limit: 1 },
    );

    expect(byMeaning).toEqual([{ title: "Работа" }]);
    expect(
      (await database.chunks.search({ about: "гаража", limit: 10 })).map(
        (row) => row.owner,
      ),
    ).toContain("grace");
  });

  test("the row tool of a shape is the searched table's columns, as in a query", async () => {
    const card = database.chunks.shape((chunk, { row }) => ({
      ...row,
      note: chunk.note.title,
    }));
    const [work] = await database.chunks(card, { where: { title: "Работа" } });

    expect(Object.keys(work!)).toEqual([
      "id",
      "noteId",
      "owner",
      "title",
      "content",
      "note",
    ]);
    // One ranked list, then two merged: neither's own columns reach the row.
    expect(
      await database.chunks.search(card, {
        about: direction("postgres"),
        limit: 1,
      }),
    ).toEqual([work!]);
    expect(
      await database.chunks.search(
        (chunk, { row }) => ({ ...row, note: chunk.note.title }),
        { about: "postgres vacuum", where: { owner: "ada" }, limit: 1 },
      ),
    ).toEqual([work!]);
  });

  test("an UPDATE of the text clears the embedding and reindex() restores it", async () => {
    const before = asked.length;
    const [soup] = await database.chunks({ where: { title: "Обед" } });

    await database.chunks
      .byId(soup!.id)
      .update({ content: "Ключи от машины в гараже." });
    expect(
      await database.chunks({ where: (chunk) => unembedded(chunk) }).count(),
    ).toBe(1);

    // Until it is embedded again the row is still found by its words.
    const found = await database.chunks.search((chunk) => ({ id: chunk.id }), {
      about: { text: "машины" },
      where: { owner: "ada" },
    });

    expect(found.map((row) => row.id)).toContain(soup!.id);
    expect(await database.chunks.search.reindex()).toBe(1);
    expect(await database.chunks.search.reindex()).toBe(0);
    expect(
      asked.slice(before).filter((entry) => entry.kind === "document"),
    ).toEqual([{ kind: "document", count: 1 }]);

    const nearest = await database.chunks.search(
      (chunk) => ({ id: chunk.id }),
      {
        about: direction("garage car"),
        where: { owner: "ada" },
        limit: 3,
      },
    );

    expect(nearest.map((row) => row.id)).toContain(soup!.id);
  });

  test("a scope and a transaction bound the search like any query", async () => {
    const scoped = database.$scope({
      chunks: (chunk) => chunk.owner.is("grace"),
    });

    expect(
      (await scoped.chunks.search({ about: "ключи гаража" })).map(
        (row) => row.owner,
      ),
    ).toEqual(["grace"]);

    await expect(
      database.$transaction(async (transaction) => {
        await transaction.chunks.delete({ where: { owner: "grace" } });

        const rows = await transaction.chunks.search({
          about: "ключи гаража",
          limit: 10,
        });

        expect(rows.map((row) => row.owner)).not.toContain("grace");

        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await database.chunks({ where: { owner: "grace" } }).count()).toBe(
      1,
    );
  });

  test("children created by a nested insert are embedded too", async () => {
    const before = asked.length;

    await database.notes.insert({
      title: "Nested",
      chunks: {
        create: [
          { owner: "nested", title: "Суп", content: "Борщ и свёкла." },
          { owner: "nested", title: "База", content: "Postgres index." },
        ],
      },
    });
    expect(
      await database
        .chunks({
          where: (chunk) => [chunk.owner.is("nested"), unembedded(chunk)],
        })
        .count(),
    ).toBe(0);
    expect(asked.length).toBeGreaterThan(before);
  });
};

describe.skipIf(!withVector)(
  "search by full text and meaning on PostgreSQL",
  suite("fulltext", fullText),
);
describe.skipIf(!withBm25)(
  "search by BM25 and meaning on PostgreSQL with pg_search",
  suite("bm25", bm25),
);

/** A model that answers with the length of each text, and records what it was asked. */
const lengthsAsked: string[] = [];
const lengthBatches: number[] = [];
const lengths = embedder(
  2,
  async (texts) => {
    lengthsAsked.push(...texts);
    lengthBatches.push(texts.length);

    return texts.map((value) => [value.length, 1]);
  },
  { name: "lengths" },
);
const written = schema({
  docs: table({
    id: int.auto,
    slug: text.unique,
    title: text,
    content: text.nullable,
  }).search((doc) => ({
    about: { meaning: lengths(doc.title, doc.content) },
  })),
});

describe.skipIf(!withVector)("embedded writes on PostgreSQL", () => {
  let isolated: Awaited<ReturnType<typeof testDatabase<typeof written>>>;
  let database: typeof isolated.database;

  const stored = async (slug: string) =>
    (
      (await isolated.driver.execute({
        sql: "SELECT title, content, about::text AS about FROM docs WHERE slug = $1",
        parameters: [slug],
      })) as { rows: unknown[] }
    ).rows[0] as {
      title: string;
      content: string | null;
      about: string | null;
    };

  beforeAll(async () => {
    isolated = await testDatabase({
      url: databaseUrl!,
      schema: written,
      prefix: "symmetria_search_writes",
      max: 2,
      searchPath: ["public"],
    });
    database = isolated.database;
  });

  afterAll(async () => {
    await isolated?.close();
  });

  test("an upsert stores the embedding of the text the row ends up with", async () => {
    await database.docs.insert([
      { slug: "a", title: "first", content: "keys" },
      { slug: "b", title: "first", content: null },
      { slug: "c", title: "first", content: null },
    ]);

    // An update list of the text columns, without the embedding.
    await database.docs.upsert(
      { slug: "b", title: "second text", content: null },
      { by: "slug", update: ["title", "content"] },
    );
    await database.docs
      .insert({ slug: "c", title: "second text", content: null })
      .onConflict("slug")
      .doUpdate("title", "content");
    expect(await stored("b")).toMatchObject({ about: "[11,1]" });
    expect(await stored("c")).toMatchObject({ about: "[11,1]" });

    // The update replaces the title and keeps content, which the model did
    // not see: the embedding is left for reindex() instead of guessed.
    await database.docs.upsert({ slug: "a", title: "soup" }, { by: "slug" });
    expect(await stored("a")).toEqual({
      title: "soup",
      content: "keys",
      about: null,
    });
    expect(await database.docs.search.missing()).toBe(1);

    // One row without text does not make the others look different.
    await database.docs.upsert(
      [
        { slug: "d", title: "has text", content: null },
        { slug: "e", title: "", content: null },
      ],
      { by: "slug" },
    );
    expect(await stored("d")).toMatchObject({ about: "[8,1]" });
    expect(await stored("e")).toMatchObject({ about: null });
  });

  test("a complete conflict update keeps a supplied embedding without asking the model", async () => {
    await database.docs.insert({ slug: "given", title: "old", content: null });
    lengthsAsked.length = 0;
    const row = { slug: "given", title: "new", content: "body", about: [9, 1] };
    await database.docs.upsert(row, {
      by: "slug",
      update: ["title", "content"],
    });
    expect(await stored("given")).toMatchObject({ about: "[9,1]" });
    await database.docs
      .insert({ ...row, title: "more", about: [10, 1] })
      .onConflict("slug")
      .doUpdate("title", "content");
    expect(await stored("given")).toMatchObject({ about: "[10,1]" });
    await database.docs
      .insert({ ...row, title: "copied", about: [11, 1] })
      .onConflict("slug")
      .doUpdate((_current, incoming) => ({
        title: incoming.title,
        content: incoming.content,
      }));
    expect(await stored("given")).toMatchObject({
      title: "copied",
      about: "[11,1]",
    });
    await database.docs
      .insert({ ...row, title: "partial", content: "ignored" })
      .onConflict("slug")
      .doUpdate((current, incoming) => ({
        title: incoming.title,
        content: current.content,
      }));
    expect(await stored("given")).toEqual({
      title: "partial",
      content: "body",
      about: null,
    });
    await database.docs.upsert(
      { ...row, content: "ignored" },
      { by: "slug", update: ["title"] },
    );
    expect(await stored("given")).toMatchObject({
      content: "body",
      about: null,
    });
    expect(lengthsAsked).toEqual([]);
  });

  test("conditional conflict updates and returning are captured once, before the model answers", async () => {
    await database.docs.insert({ slug: "snapshot", title: "old" });
    for (const transaction of [false, true]) {
      const run = async (docs: typeof database.docs) => {
        let title = "other";
        let content = "saved";
        const calls: string[] = [];
        const conflict = docs
          .insert({ slug: "snapshot", title: "new" })
          .onConflict("slug");
        const skip = conflict
          .doUpdate((_row, incoming) => ({ title: incoming.title }), {
            where: (row) => row.title.is(title),
          })
          .returning("title");
        title = "old";
        const write = conflict
          .doUpdate(
            () => {
              calls.push("values");
              return { content };
            },
            {
              where: (row) => {
                calls.push("where");
                return row.title.is(title);
              },
            },
          )
          .returning((row) => {
            calls.push("returning");
            return {
              content: row.content,
              snapshot: sql<string>`${content}::text`,
            };
          });
        expect(await skip).toBeNull();
        title = "other";
        content = "late";
        for (let i = 0; i < 2; i++) {
          expect(await write).toEqual({ content: "saved", snapshot: "saved" });
        }
        expect(calls.sort()).toEqual(["returning", "values", "where"]);
      };
      if (transaction) {
        await database.$transaction((tx) => run(tx.docs));
      } else {
        await run(database.docs);
      }
    }
    expect(await stored("snapshot")).toEqual({
      title: "old",
      content: "saved",
      about: null,
    });
    await database.docs.delete({ where: { slug: "snapshot" } });
  });

  test("zero vectors get no cosine rank, but a word match still counts", async () => {
    const zero = embedder(2, async () => [[0, 0]]);
    const pages = table({ id: int.auto, body: text }).search((page) => ({
      topic: { words: fullText(page.body), meaning: zero(page.body) },
      related: { meaning: zero(page.body).half },
    }));
    const fixture = await testDatabase({
      url: databaseUrl!,
      schema: schema({ pages }),
      driver: postgres,
      searchPath: ["public"],
      max: 1,
    });
    try {
      const { pages } = fixture.database;
      await pages.insert([
        { body: "garage", topic: [0, 0], related: [1e-9, 0] },
        { body: "other", topic: [1, 0], related: [1, 0] },
      ]);
      for (const input of [{ topic: [1, 0] }, { related: [1, 0] }]) {
        const all = await pages.search(input);
        const filtered = await pages.search({
          ...input,
          where: (page) => page.id.above(0),
        });
        expect(all.map((row) => row.id)).toEqual([2]);
        expect(filtered).toEqual(all);
      }
      const words = await pages.search({ topic: "garage" });
      expect(words.partial?.search).toBe("topic");
      expect(words.map((row) => row.id)).toEqual([1]);
      expect(
        (await pages.search({ topic: { text: "garage", vector: [1, 0] } })).map(
          (row) => row.id,
        ),
      ).toEqual([1, 2]);
    } finally {
      await fixture.close();
    }
  });

  test("a partial upsert keeps independent embeddings and embeds the insert branch", async () => {
    const pages = table({
      id: int.auto,
      slug: text.unique,
      title: text.nullable,
      body: text.nullable,
    }).search((page) => ({
      headline: { meaning: lengths(page.title) },
      content: { meaning: lengths(page.body) },
      combined: { meaning: lengths(page.title, page.body) },
      handle: { meaning: lengths(page.slug) },
    }));
    const fixture = await testDatabase({
      url: databaseUrl!,
      schema: schema({ pages }),
      driver: postgres,
      searchPath: ["public"],
      max: 1,
    });
    try {
      const { database: db } = fixture;
      const vectors = async () => {
        const result = await fixture.driver.execute({
          sql: `SELECT slug, headline::text, content::text, combined::text, handle::text FROM pages ORDER BY slug`,
          parameters: [],
        });
        return Array.isArray(result) ? result : result.rows;
      };
      await db.pages.insert({
        slug: "a",
        title: "old",
        body: "kept",
        handle: [8, 9],
      });
      await db.$transaction(async (tx) => {
        await tx.pages.upsert(
          [
            { slug: "a", title: "new", headline: [7, 8] },
            { slug: "b", title: "fresh" },
          ],
          { by: "slug" },
        );
      });
      const expected = [
        {
          slug: "a",
          headline: "[7,8]",
          content: "[4,1]",
          combined: null,
          handle: "[8,9]",
        },
        {
          slug: "b",
          headline: "[5,1]",
          content: null,
          combined: "[5,1]",
          handle: "[1,1]",
        },
      ];
      expect(await vectors()).toEqual(expected);
      await db.pages.upsert(
        { slug: "a", title: "ignored" },
        { by: "slug", update: [] },
      );
      await db.pages.upsert({ slug: "a" }, { by: "slug" });
      expect(await vectors()).toEqual(expected);
      await db.pages.upsert({ slug: "a", title: "longer" }, { by: "slug" });
      expect((await vectors())[0]).toEqual({
        ...expected[0],
        headline: "[6,1]",
      });
      await db.pages
        .insert({ slug: "c", body: "hello" })
        .onConflict("slug")
        .doNothing();
      expect((await vectors())[2]).toMatchObject({ combined: "[5,1]" });
      expect(await db.pages.search.reindex()).toBe(1);
      expect((await vectors())[0]).toMatchObject({ combined: "[12,1]" });
    } finally {
      await fixture.close();
    }
  });

  test("a row with an SQL expression in its text is written without an embedding", async () => {
    lengthsAsked.length = 0;
    await database.docs.insert({
      slug: "s",
      title: "garage",
      content: sql<string>`'keys are in the ' || 'blue box'`,
    });

    expect(lengthsAsked).toEqual([]);
    expect(await stored("s")).toEqual({
      title: "garage",
      content: "keys are in the blue box",
      about: null,
    });
  });

  test("two searches, SQL and reindex use the same JSON input even with getters and read transforms", async () => {
    const label = jsonb({
      "~standard": {
        vendor: "test",
        version: 1 as const,
        validate: (value: unknown) =>
          typeof value === "string"
            ? { value: value.split(" ")[0]! }
            : { issues: [{ message: "expected a label" }] },
      },
    });
    const cards = table({
      id: int,
      title: text,
      meta: jsonb<{ value: string }>(),
      label,
      tags: label.array,
    }).search((row) => ({
      heading: { meaning: lengths(row.title, row.label) },
      detail: { meaning: lengths(row.title, row.meta, row.tags) },
    }));
    const fixture = await testDatabase({
      url: databaseUrl!,
      schema: schema({ cards }),
      driver: postgres,
      searchPath: ["public"],
    });
    try {
      const { cards } = fixture.database;
      let titles = 0;
      let fields = 0;
      const row = {
        id: 1,
        get title() {
          return `version ${++titles}`;
        },
        meta: {
          get value() {
            return `meta ${++fields}`;
          },
        },
        label: "blue car",
        tags: ["red chair", "green apple"],
      };
      lengthsAsked.length = 0;
      await cards.upsert(row, { by: "id" });
      expect([titles, fields]).toEqual([1, 1]);
      const expected = [
        "version 1\n\nblue car",
        'version 1\n\n{"value":"meta 1"}\n\n["red chair","green apple"]',
      ];
      expect(lengthsAsked).toEqual(expected);
      expect(await cards.get(1)).toEqual({
        id: 1,
        title: "version 1",
        meta: { value: "meta 1" },
        label: "blue",
        tags: ["red", "green"],
      });
      await fixture.driver.execute({
        sql: "UPDATE cards SET heading = NULL, detail = NULL",
        parameters: [],
      });
      lengthsAsked.length = 0;
      let filters = 0;
      expect(
        await cards.search.reindex({
          where: {
            get id() {
              return ++filters;
            },
          },
        }),
      ).toBe(2);
      expect(filters).toBe(1);
      expect(lengthsAsked).toEqual(expected);
    } finally {
      await fixture.close();
    }
  });

  test("ordinary and nested writes embed exactly the JSON and array values sent to PostgreSQL", async () => {
    const groups = table({ id: int, entries: many });
    const entries = table({
      id: int,
      group: one(groups.entries),
      meta: jsonb<unknown>(),
      details: jsonb<unknown>().array,
      tags: text.array,
    }).search((r) => ({
      first: { meaning: lengths(r.meta, r.tags) },
      second: { meaning: lengths(r.details, r.meta) },
    }));
    const fixture = await testDatabase({
      url: databaseUrl!,
      schema: schema({ groups, entries }),
      driver: postgres,
      searchPath: ["public"],
    });
    try {
      const { groups, entries } = fixture.database;
      await groups.insert({ id: 1 });
      for (const id of [1, 2]) {
        let version = 0;
        let tag = 0;
        const input = {
          id,
          meta: { toJSON: () => `version ${++version}` },
          details: [
            Buffer.from([7, 8]),
            { toJSON: (key: string) => key || "root" },
          ],
          tags: Object.defineProperty([""], 0, { get: () => `tag ${++tag}` }),
        };
        lengthsAsked.length = 0;
        if (id === 1) {
          await entries.insert({ ...input, groupId: 1 });
        } else {
          await entries.insert({ ...input, group: { connect: 1 } });
        }
        expect(await entries.get(id)).toEqual({
          id,
          groupId: 1,
          meta: "version 1",
          tags: ["tag 1"],
          details: [{ type: "Buffer", data: [7, 8] }, "root"],
        });
        const expected = [
          'version 1\n\n["tag 1"]',
          '[{"data":[7,8],"type":"Buffer"},"root"]\n\nversion 1',
        ];
        expect(lengthsAsked).toEqual(expected);
        await fixture.driver.execute({
          sql: 'UPDATE entries SET "first" = NULL, "second" = NULL WHERE id = $1',
          parameters: [id],
        });
        lengthsAsked.length = 0;
        expect(await entries.search.reindex()).toBe(2);
        expect(lengthsAsked).toEqual(expected);
      }
      lengthsAsked.length = 0;
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      for (const meta of [circular, { toJSON: () => NaN }]) {
        const row = { id: 3, meta, details: [], tags: ["tag"] };
        const flat = entries.insert({ ...row, groupId: 1 });
        const nested = entries.insert({ ...row, group: { connect: 1 } });
        await expect(flat.execute()).rejects.toThrow(/cyclic|NaN/);
        await expect(nested.execute()).rejects.toThrow(/cyclic|NaN/);
      }
      expect(lengthsAsked).toEqual([]);
      expect(await entries.find(3)).toBeNull();
    } finally {
      await fixture.close();
    }
  });

  test("nested inserts keep the model text of encoded values, and conflict updates capture them once", async () => {
    class Label {
      #value: string;
      constructor(value: string) {
        this.#value = value;
      }
      change() {
        this.#value = "edited";
      }
      toString() {
        return this.#value;
      }
    }
    const label = customType<Label>("text", {
      encode: (value) => `stored:${value.toString()}`,
      decode: (value) => new Label(String(value).slice(7)),
    });
    const pages = table({
      id: int.auto,
      slug: text.unique,
      title: label,
      notes: many,
    }).search((r) => ({ about: { meaning: lengths(r.title as never) } }));
    const notes = table({
      id: int.auto,
      page: one(pages.notes),
      title: label,
      meta: jsonb<{ tags: string[] }>(),
    }).search((r) => ({
      about: { meaning: lengths(r.title as never, r.meta as never) },
    }));
    const fixture = await testDatabase({
      url: databaseUrl!,
      schema: schema({ pages, notes }),
      driver: postgres,
      searchPath: ["public"],
    });
    try {
      const { pages, notes } = fixture.database;
      lengthsAsked.length = 0;
      const title = new Label("child");
      const meta = { tags: ["a"] };
      const insert = pages.insert({
        slug: "one",
        title: new Label("parent"),
        notes: { create: [{ title, meta }] },
      });
      title.change();
      meta.tags.push("b");
      await insert;
      expect(lengthsAsked).toEqual(["parent", 'child\n\n{"tags":["a"]}']);
      expect(await notes.search.missing()).toBe(0);
      const update = new Label("updated");
      const write = pages
        .insert({ slug: "one", title: new Label("incoming") })
        .onConflict("slug")
        .doUpdate({ title: update });
      update.change();
      await write;
      expect((await pages.by.slug("one").one()).title.toString()).toBe(
        "updated",
      );
      expect(await pages.search.reindex()).toBe(1);
      expect(lengthsAsked.at(-1)).toBe("updated");
    } finally {
      await fixture.close();
    }
  });

  test("a key that a nested operation fills is part of the text embedded", async () => {
    const categories = table({ id: text, label: text, tickets: many });
    const tickets = table({
      id: int.auto,
      category: one(categories.tickets),
      subject: text,
    }).search((ticket) => ({
      about: { meaning: lengths(ticket.categoryId, ticket.subject) },
    }));
    // A numeric key is written back as PostgreSQL stores it, as an expression.
    const prices = table({ id: numeric(6, 2), items: many });
    const items = table({
      id: int.auto,
      price: one(prices.items),
      name: text,
    }).search((item) => ({
      about: { meaning: lengths(item.priceId, item.name) },
    }));
    const nested = await testDatabase({
      url: databaseUrl!,
      schema: schema({ categories, tickets, prices, items }),
      prefix: "symmetria_search_nested",
      max: 2,
      searchPath: ["public"],
    });
    const { database } = nested;
    /** Each row's text and the embedding kept for it; the model answers a text's length. */
    const kept = async (sql: string) =>
      (
        (await nested.driver.execute({ sql, parameters: [] })) as {
          rows: unknown[];
        }
      ).rows.map((row) => {
        const { text: value, about } = row as {
          text: string;
          about: string | null;
        };

        return [value, about];
      });
    const whole = (...texts: string[]) =>
      texts.map((value) => [value, `[${value.length},1]`]);
    const ticketsKept = () =>
      kept(
        `SELECT category_id || E'\\n\\n' || subject AS text, about::text AS about FROM tickets ORDER BY id`,
      );

    try {
      lengthsAsked.length = 0;
      await database.categories.insert({ id: "billing", label: "Billing" });
      await database.tickets.insert({
        category: { connect: "billing" },
        subject: "refund",
      });
      await database.tickets.insert({
        category: { create: { id: "shipping", label: "Shipping" } },
        subject: "parcel",
      });
      await database.tickets.insert({
        category: { connectOrCreate: { id: "returns", label: "Returns" } },
        subject: "label",
      });
      expect(lengthsAsked).toEqual([
        "billing\n\nrefund",
        "shipping\n\nparcel",
        "returns\n\nlabel",
      ]);

      // Several rows: those that only connect are one INSERT and one request.
      lengthsAsked.length = 0;
      lengthBatches.length = 0;
      await database.tickets.insert([
        { category: { connect: "billing" }, subject: "one" },
        { categoryId: "shipping", subject: "two" },
        { category: { connect: "returns" }, subject: "three" },
      ]);
      expect(lengthBatches).toEqual([3]);
      expect(lengthsAsked).toEqual([
        "billing\n\none",
        "shipping\n\ntwo",
        "returns\n\nthree",
      ]);
      await database.$transaction(async (transaction) => {
        await transaction.tickets.insert([
          { category: { connect: "billing" }, subject: "four" },
          {
            category: { create: { id: "fraud", label: "Fraud" } },
            subject: "five",
          },
        ]);
      });
      // Rows created under their parent always had its key.
      await database.categories.insert({
        id: "kids",
        label: "Kids",
        tickets: { create: [{ subject: "six" }] },
      });
      expect(await ticketsKept()).toEqual(
        whole(
          "billing\n\nrefund",
          "shipping\n\nparcel",
          "returns\n\nlabel",
          "billing\n\none",
          "shipping\n\ntwo",
          "returns\n\nthree",
          "billing\n\nfour",
          "fraud\n\nfive",
          "kids\n\nsix",
        ),
      );
      expect(await database.tickets.search.missing()).toBe(0);

      // A row that brings its embedding keeps it.
      lengthsAsked.length = 0;
      await database.tickets.insert({
        category: { connect: "billing" },
        subject: "own",
        about: [7, 7],
      });
      expect(lengthsAsked).toEqual([]);
      expect((await ticketsKept()).at(-1)).toEqual(["billing\n\nown", "[7,7]"]);

      // A key sent as an expression is not known as text: no embedding,
      // rather than one of the name alone, and reindex() reads the row.
      const itemsKept = () =>
        kept(
          `SELECT price_id::text || E'\\n\\n' || name AS text, about::text AS about FROM items ORDER BY id`,
        );

      await database.prices.insert({ id: "1.50" });
      await database.items.insert({ price: { connect: "1.50" }, name: "tea" });
      await database.items.insert({
        price: { create: { id: "2.50" } },
        name: "cake",
      });
      expect(await itemsKept()).toEqual([
        ["1.50\n\ntea", null],
        ["2.50\n\ncake", null],
      ]);
      expect(lengthsAsked).toEqual([]);
      expect(await database.items.search.missing()).toBe(2);
      expect(await database.items.search.reindex()).toBe(2);
      expect(await itemsKept()).toEqual(whole("1.50\n\ntea", "2.50\n\ncake"));
    } finally {
      await nested.close();
    }
  });
});

const worded = schema({
  pages: table({ id: int.auto, body: text }).search((page) => ({
    find: { words: fullText(page.body) },
  })),
});

describe.skipIf(!databaseUrl)("search by words in any script", () => {
  test("words with combining marks, e-mail addresses, paths and signs are found, cased as PostgreSQL cases them", async () => {
    const isolated = await testDatabase({
      url: databaseUrl!,
      schema: worded,
      prefix: "symmetria_search_words",
      max: 1,
    });

    try {
      for (const [body, word] of [
        ["यह हिन्दी भाषा है", "हिन्दी"],
        ["กุญแจ รถ อยู่ ที่ไหน", "กุญแจ"],
        ["le café est fermé".normalize("NFD"), "café".normalize("NFD")],
        ["write to ada@example.com today", "ada@example.com"],
        // PostgreSQL lowercases the question as it lowercased the document.
        ["Flights to İstanbul", "İstanbul"],
        ["ΟΔΟΣ ΑΘΗΝΑΣ", "ΟΔΟΣ"],
        // The parser keeps a path's slash, a number's sign, a URL's query.
        ["Edit /etc/hosts and restart", "/etc/hosts"],
        ["set it to -5 degrees", "-5"],
        ["then run ./run.sh again", "./run.sh"],
        // As a text's very first characters, `~`, `./` and `../` begin a
        // path; anywhere after, the parser drops them.
        ["~/.zshrc tips", "~/.zshrc"],
        ["edit ~/.zshrc tips", "~/.zshrc"],
        ["./run.sh fails on macOS", "./run.sh"],
        ["../README.md moved", "../README.md"],
        ["~alice home directory", "~alice"],
        ["user ~alice home directory", "~alice"],
        ["open https://x.org/a/b?c=1 now", "https://x.org/a/b?c=1"],
        // Every word is also asked bare, as 3.5.0 asked it: what that found
        // is still found.
        ["we talk about postgres here", "/postgres"],
        ["version v1.2 shipped", "v1.2-"],
      ] as const) {
        const { id } = await isolated.database.pages
          .insert({ body })
          .returning("id");

        expect(
          await isolated.database.pages.search((page) => ({ id: page.id }), {
            find: word,
          }),
        ).toContainEqual({ id });
      }

      // Punctuation that PostgreSQL's parser drops asks for nothing more:
      // the same rows come, ranked the same.
      const found = (question: string) =>
        isolated.database.pages.search((page) => ({ id: page.id }), {
          find: question,
        });

      expect(await found(`"Edit" (the) /etc/hosts, to -5? v1.2!`)).toEqual(
        await found("Edit the /etc/hosts to -5 v1.2"),
      );
    } finally {
      await isolated.close();
    }
  });

  test("a database in the C locale, which lowercases A to Z only, finds a word in either letter case", async () => {
    // LC_CTYPE 'C' is a common choice for speed. PostgreSQL then lowercases
    // A to Z only, and its parser reads a no-break space, a dash and an
    // emoji as letters.
    const name = `search_c_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const target = new URL(databaseUrl!);
    const admin = postgres({ url: databaseUrl!, max: 1 });

    target.pathname = `/${name}`;
    await admin.execute({
      sql: `CREATE DATABASE "${name}" TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`,
      parameters: [],
    });

    try {
      const isolated = await testDatabase({
        url: target.toString(),
        schema: worded,
        prefix: "symmetria_search_c",
        max: 1,
      });

      try {
        const found = async (question: string) =>
          (
            await isolated.database.pages.search((page) => ({ id: page.id }), {
              find: question,
              limit: 50,
            })
          )
            .map((row) => row.id)
            .sort((left, right) => left - right);
        const ids: Record<string, number> = {};

        for (const body of [
          "backup — restore",
          "notes — only",
          "restore the backup",
          "launch 🚀 today",
          "Über uns",
          "über",
          "Москва",
          "москва",
          "ΟΔΟΣ",
          "οδος",
          "plain words",
        ]) {
          ids[body] = (
            await isolated.database.pages.insert({ body }).returning("id")
          ).id;
        }

        // A dash or an emoji is a word there, and a question does not ask
        // for it: asked for, a dash found every text that holds one, ahead
        // of the rows with the question's words.
        expect(await found("backup — restore")).toEqual([
          ids["backup — restore"]!,
          ids["restore the backup"]!,
        ]);
        expect(await found("🚀 — •")).toEqual([]);

        // Two spellings of a word are two words where PostgreSQL does not
        // lowercase them: each finds its own row, and both find both.
        expect(await found("über")).toEqual([ids["über"]!]);
        expect(await found("Über uns über")).toEqual([
          ids["Über uns"]!,
          ids["über"]!,
        ]);
        expect(await found("Москва москва")).toEqual([
          ids["Москва"]!,
          ids["москва"]!,
        ]);
        expect(await found("ΟΔΟΣ οδος")).toEqual([ids["ΟΔΟΣ"]!, ids["οδος"]!]);
        expect(await found("PLAIN")).toEqual([ids["plain words"]!]);
      } finally {
        await isolated.close();
      }
    } finally {
      await admin.execute({
        sql: `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
        parameters: [],
      });
      await admin.close();
    }
  });

  test("a question with characters the database's encoding lacks beside its words is asked as before", async () => {
    // LATIN1 has no em dash, bullet or emoji. A question is cut down to its
    // words, so one that has them is sent; asked for those characters too,
    // it failed with "has no equivalent in encoding LATIN1".
    const name = `search_l1_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const target = new URL(databaseUrl!);
    const admin = postgres({ url: databaseUrl!, max: 1 });

    target.pathname = `/${name}`;
    await admin.execute({
      sql: `CREATE DATABASE "${name}" TEMPLATE template0 ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C'`,
      parameters: [],
    });

    try {
      const isolated = await testDatabase({
        url: target.toString(),
        schema: worded,
        prefix: "symmetria_search_l1",
        max: 1,
      });

      try {
        const { id } = await isolated.database.pages
          .insert({ body: "restore the backup at the ÉCOLE" })
          .returning("id");

        for (const question of [
          "backup — restore",
          "• backup",
          "backup 🚀",
          "prix\u2009total backup",
          "école ÉCOLE",
        ]) {
          expect([
            question,
            await isolated.database.pages.search((page) => ({ id: page.id }), {
              find: question,
            }),
          ]).toEqual([question, [{ id }]]);
        }
      } finally {
        await isolated.close();
      }
    } finally {
      await admin.execute({
        sql: `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
        parameters: [],
      });
      await admin.close();
    }
  });

  test("word variants are found and a no-break space follows the database's word boundaries", async () => {
    const isolated = await testDatabase({
      url: databaseUrl!,
      schema: worded,
      prefix: "symmetria_search_cases",
      max: 1,
    });

    try {
      const found = async (question: string) =>
        (
          await isolated.database.pages.search((page) => ({ id: page.id }), {
            find: question,
            limit: 50,
          })
        )
          .map((row) => row.id)
          .sort((left, right) => left - right);
      const ids: number[] = [];

      for (const body of ["ΟΔΟΣ", "οδος", "prix\u00a0total", "launch 🚀"]) {
        ids.push(
          (await isolated.database.pages.insert({ body }).returning("id")).id,
        );
      }

      // JavaScript lowercases ΟΔΟΣ with a final sigma (οδος); PostgreSQL
      // writes οδοσ. The question asks for both spellings.
      expect(await found("ΟΔΟΣ οδος")).toEqual([ids[0]!, ids[1]!]);
      expect(await found("οδος ΟΔΟΣ")).toEqual([ids[0]!, ids[1]!]);
      // In the C locale the document holds a single word, not either
      // word the question asks for. Check the server's parser directly.
      const parsed = await isolated.driver.execute({
        sql: "SELECT to_tsvector('simple', $1) @@ to_tsquery('simple', 'prix | total') AS split",
        parameters: ["prix\u00a0total"],
      });
      const [document] = Array.isArray(parsed) ? parsed : parsed.rows;
      expect(await found("prix\u00a0total")).toEqual(
        document?.split ? [ids[2]!] : [],
      );
      // Signs alone ask for nothing where PostgreSQL drops them.
      expect(await found("🚀")).toEqual([]);
    } finally {
      await isolated.close();
    }
  });

  test("a jsonb and an integer column are stored as searchDocument() reads them", async () => {
    // Before, the generated column read them as coalesce(meta, ''), which
    // PostgreSQL refused: '' is no JSON and no integer.
    const isolated = await testDatabase({
      url: databaseUrl!,
      schema: schema({
        notes: table({
          id: int.auto,
          title: text,
          meta: jsonb<{ note: string }>().nullable,
          floor: int,
        }).search((note) => ({
          find: {
            words: fullText({
              A: note.title,
              B: [note.meta as never as typeof note.title, note.floor as never],
            }),
          },
        })),
      }),
      prefix: "symmetria_search_words_json",
      max: 1,
    });

    try {
      await isolated.database.notes.insert([
        { title: "first", meta: { note: "gamma ray" }, floor: 42 },
        { title: "second", meta: null, floor: 7 },
      ]);
      const found = (question: string) =>
        isolated.database.notes.search((note) => ({ id: note.id }), {
          find: question,
        });

      expect(await found("gamma")).toEqual([{ id: 1 }]);
      // A key of the document is no word.
      expect(await found("note")).toEqual([]);
      expect(await found("7")).toEqual([{ id: 2 }]);
    } finally {
      await isolated.close();
    }
  });

  test("tables named like a search's own CTEs do not stop the search", async () => {
    const taken = () => table({ id: int.auto, label: text });
    const isolated = await testDatabase({
      url: databaseUrl!,
      schema: schema({
        pages: table({ id: int.auto, title: text, body: text }).search(
          (page) => ({
            find: { words: fullText(page.body) },
            titled: { words: fullText(page.title) },
          }),
        ),
        search_fused: taken(),
        search_find_words: taken(),
      }),
      prefix: "symmetria_search_names",
      max: 1,
    });

    try {
      await isolated.database.pages.insert([
        { title: "Garage", body: "the keys are in the blue box" },
        { title: "Lunch", body: "soup" },
      ]);
      await isolated.database.search_fused.insert({ label: "kept" });

      // One list, two lists merged, and the application's table joined in.
      expect(
        await isolated.database.pages.search(
          (page) => ({ title: page.title }),
          {
            find: "keys",
          },
        ),
      ).toEqual([{ title: "Garage" }]);
      expect(
        await isolated.database.pages.search(
          (page, { crossJoin }) => ({
            title: page.title,
            label: crossJoin(isolated.database.search_fused).label,
          }),
          { find: "keys", titled: "garage" },
        ),
      ).toEqual([{ title: "Garage", label: "kept" }]);
    } finally {
      await isolated.close();
    }
  });
});

/** A model that takes a while, as any network model does. */
const slow = embedder(
  2,
  async (texts) => {
    await new Promise((resolve) => setTimeout(resolve, 20));

    return texts.map((value) => [value.length, 1]);
  },
  { name: "slow" },
);
// A service that accepts a request and never answers.
const silent = Bun.serve({
  port: 0,
  fetch: () => new Promise<Response>(() => {}),
});
const unanswered = voyage("voyage-4", {
  apiKey: "k",
  baseUrl: `http://127.0.0.1:${silent.port}/v1`,
  size: 2,
  timeoutMs: 100,
});
const ordered = schema({
  logs: table({ id: int.auto, body: text }),
  chunks: table({
    id: int.auto,
    tenant: text,
    body: text,
    kind: oneOf("note", "faq").nullable,
    ref: uuid.nullable,
    day: date.nullable,
    price: numeric(10, 2).nullable,
    host: inet.nullable,
  }).search((chunk) => ({
    about: {
      words: fullText([chunk.body, chunk.ref, chunk.price, chunk.host]),
      meaning: slow(
        chunk.body,
        chunk.kind,
        chunk.ref,
        chunk.day,
        chunk.price,
        chunk.host,
      ),
    },
  })),
  hung: table({ id: int.auto, body: text }).search((row) => ({
    about: { meaning: unanswered(row.body) },
  })),
});

describe.skipIf(!withVector)("models in transactions on PostgreSQL", () => {
  let isolated: Awaited<ReturnType<typeof testDatabase<typeof ordered>>>;
  let database: typeof isolated.database;

  beforeAll(async () => {
    isolated = await testDatabase({
      url: databaseUrl!,
      schema: ordered,
      prefix: "symmetria_search_ordered",
      max: 2,
      searchPath: ["public"],
    });
    database = isolated.database;
  });

  afterAll(async () => {
    await isolated?.close();
    silent.stop(true);
  });

  test("a write or a search that waits for a model keeps its place in the transaction's order", async () => {
    const [counted, seen, found] = await database.$transaction(async (tx) => {
      const [, count] = await Promise.all([
        tx.chunks.insert({ tenant: "a", body: "first" }),
        tx.chunks.count(),
      ]);
      const [, rows] = await Promise.all([
        tx.chunks.insert({ tenant: "a", body: "second" }),
        tx.chunks((chunk) => ({ body: chunk.body }), {
          orderBy: (chunk) => chunk.id.ascending,
        }),
      ]);
      // Started first, the search does not see the row written after it.
      const [results] = await Promise.all([
        tx.chunks.search((chunk) => ({ body: chunk.body }), {
          about: "third",
          limit: 10,
        }),
        tx.chunks.insert({ tenant: "a", body: "third" }),
      ]);

      return [count, rows.map((row) => row.body), results.length];
    });

    expect(counted).toBe(1);
    expect(seen).toEqual(["first", "second"]);
    expect(found).toBe(2);
  });

  test("a search kept and awaited again sees new rows and the current tenant", async () => {
    let tenant = "x";
    const scoped = database.$scope({
      chunks: (chunk) => chunk.tenant.is(tenant),
    });
    const kept = scoped.chunks.search((chunk) => ({ tenant: chunk.tenant }), {
      about: "kept",
      limit: 10,
    });

    expect(await kept).toEqual([]);
    await database.chunks.insert([
      { tenant: "x", body: "kept x" },
      { tenant: "y", body: "kept y" },
    ]);
    expect(await kept).toEqual([{ tenant: "x" }]);
    tenant = "y";
    expect(await kept).toEqual([{ tenant: "y" }]);
  });

  test("a model that does not answer fails the write after its timeout and leaves the transaction usable", async () => {
    const started = Date.now();
    const outcome = await database.$transaction(async (tx) => {
      const write = await tx.hung.insert({ body: "never embedded" }).then(
        () => "written",
        (error: Error) => error.message,
      );

      await tx.logs.insert({ body: "after the timeout" });

      return write;
    });

    expect(outcome).toBe(
      "symmetria: Voyage did not answer within 100 ms when asked to embed with voyage-4 (timeoutMs sets how long to wait)",
    );
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await database.hung.count()).toBe(0);
    expect(await database.logs.count()).toBe(1);
  });

  test("sources that are not text are read as their text by words, missing() and reindex()", async () => {
    const ref = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
    const { id } = await database.chunks
      .insert({
        tenant: "t",
        body: "Opening hours",
        kind: "faq",
        ref,
        day: "2024-01-31",
        price: "12.50",
        host: "10.0.0.1",
      })
      .returning("id");
    // Only spaces, as JavaScript's \s counts them: nothing to embed, and
    // nothing missing() counts.
    await database.chunks.insert({ tenant: "t", body: "\u00a0\ufeff " });

    for (const word of [ref, "12.50", "10.0.0.1"]) {
      expect(
        await database.chunks.search((chunk) => ({ id: chunk.id }), {
          about: { text: word, vector: [1, 1] },
          limit: 50,
        }),
      ).toContainEqual({ id });
    }

    await database.chunks.update(
      { body: "Opening hours on Sunday" },
      { where: (chunk) => chunk.id.is(id) },
    );
    expect(await database.chunks.search.missing()).toBe(1);
    expect(await database.chunks.search.reindex()).toBe(1);
    expect(await database.chunks.search.missing()).toBe(0);

    const [stored] = (
      (await isolated.driver.execute({
        sql: "SELECT about::text AS about FROM chunks WHERE id = $1",
        parameters: [id],
      })) as unknown as { rows: { about: string }[] }
    ).rows;

    expect(stored!.about).toBe(
      `[${["Opening hours on Sunday", "faq", ref, "2024-01-31", "12.50", "10.0.0.1"].join("\n\n").length},1]`,
    );
  });
});

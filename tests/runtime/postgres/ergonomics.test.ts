import { describe, expect, test } from "bun:test";
import {
  schema,
  table,
  one,
  maybe,
  many,
  int,
  text,
  bool,
  bigint,
  timestamptz,
  index,
  prepare,
  or,
  not,
  and,
  oneOf,
  jsonb,
  sql,
} from "../../../packages/runtime/src";
import { testDatabase } from "../../support/postgres";

const url = process.env.SYMMETRIA_TEST_DATABASE_URL;
/** A row and the tools of a callback, as code past the types reads them. */
type Note = Record<string, any>;
type Tools = Record<string, any>;
describe.skipIf(!url)("ergonomic query and mutation APIs", () => {
  test("lookup writes, callable prepared mutations and reusable RETURNING execute with scopes and nested inserts", async () => {
    const users = table({
      id: int.auto,
      tenant: int,
      name: text,
      email: text.unique,
    });
    const model = schema({
      users,
      posts: table({
        id: int.auto,
        author: users,
        title: text,
        views: bigint,
        createdAt: timestamptz,
      }),
      memberships: table({ user: users, tenant: int, label: text })
        .primaryKey(({ userId, tenant }) => [userId, tenant])
        .indexes(({ tenant, label }) => ({
          tenantLabel: index(tenant, label).unique,
        })),
    });
    const fixture = await testDatabase({ url: url!, schema: model });
    const db = fixture.database;
    const card = model.users.shape(({ id, name }, { sql }) => ({
      id,
      label: sql.of(text)`upper(${name})`,
    }));

    try {
      const ada = await db.users
        .insert({
          tenant: 1,
          name: "Ada",
          email: "ada",
          posts: {
            create: [
              {
                title: "first",
                views: 9007199254740993n,
                createdAt: new Date("2026-01-01Z"),
              },
              { title: "last", views: 2n, createdAt: new Date("2026-02-01Z") },
            ],
          },
        })
        .returning(card);
      expect(ada.label).toBe("ADA");
      const hidden = await db.users
        .insert({ tenant: 2, name: "Hidden", email: "hidden" })
        .returning(card);
      const scoped = db.$scope({ users: ({ tenant }) => tenant.is(1) });
      const report = scoped.users(({ name, posts }) => ({
        name,
        total: posts.sum.views,
        last: posts.maximum.createdAt,
        recent: posts({ orderBy: ({ id }) => id.descending, limit: 1 }).sum
          .views,
      }));
      expect(await report({ limit: 1 })).toEqual([
        {
          name: "Ada",
          total: "9007199254740995",
          last: new Date("2026-02-01Z"),
          recent: "2",
        },
      ]);
      expect(
        await scoped.users
          .byId(hidden.id)
          .update({ name: "Wrong" })
          .returning(card),
      ).toEqual([]);
      expect(await scoped.users.by.email("hidden").delete()).toEqual({
        affectedRows: 0,
      });
      const rename = prepare({ email: text, name: text }, (p) =>
        scoped.users.by.email(p.email).update({ name: p.name }).returning(card),
      );
      expect(await rename({ email: "ada", name: "Grace" })).toEqual([
        { id: ada.id, label: "GRACE" },
      ]);
      await db.memberships.insert({
        userId: ada.id,
        tenant: 1,
        label: "member",
      });
      expect(
        await db.memberships
          .byId({ userId: ada.id, tenant: 1 })
          .update({ label: "admin" }),
      ).toEqual({ affectedRows: 1 });
      expect(
        await db.memberships.by
          .tenantLabel({ tenant: 1, label: "admin" })
          .delete(),
      ).toEqual({ affectedRows: 1 });
      await expect(
        scoped.$transaction(async (tx) => {
          await tx.users.byId(ada.id).update({ name: "Temporary" });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect((await scoped.users.byId(ada.id).one()).name).toBe("Grace");
      expect(await db.users.byId(hidden.id).delete().returning(card)).toEqual([
        { id: hidden.id, label: "HIDDEN" },
      ]);

      // A shape's `row` tool is the written row's own columns, as in a query.
      const plus = model.users.shape((user, { row, sql }) => ({
        ...row,
        label: sql.of(text)`upper(${user.name})`,
      }));
      const whole = model.users.shape((_user, { row }) => ({ ...row }));
      const eve = await db.users
        .insert({
          tenant: 3,
          name: "Eve",
          email: "eve",
          posts: {
            create: [
              { title: "only", views: 1n, createdAt: new Date("2026-03-01Z") },
            ],
          },
        })
        .returning(plus);

      expect(eve).toEqual({
        id: eve.id,
        tenant: 3,
        name: "Eve",
        email: "eve",
        label: "EVE",
      });
      expect(await db.users(plus, { where: { id: eve.id } })).toEqual([eve]);
      expect(
        await db.users
          .insert({ tenant: 3, name: "Flo", email: "flo" })
          .returning(whole),
      ).toEqual({ id: eve.id + 1, tenant: 3, name: "Flo", email: "flo" });
      expect(
        await db.users.byId(eve.id).update({ name: "Eva" }).returning(plus),
      ).toEqual([{ ...eve, name: "Eva", label: "EVA" }]);
      expect(await db.users.by.email("flo").delete().returning(whole)).toEqual([
        { id: eve.id + 1, tenant: 3, name: "Flo", email: "flo" },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("relations by name, boolean columns as conditions and the groupBy check answer as their SQL says", async () => {
    const people = table({
      id: int.auto,
      name: text,
      active: bool.default(true),
      verified: bool.nullable,
      written: many,
      edited: many,
    }).computed(({ name }) => ({ shout: name.toUpperCase() }));
    const labels = table({ id: int.auto, label: text, articles: many });
    const articles = table({
      id: int.auto,
      title: text,
      author: one(people.written),
      editor: maybe(people.edited),
      labels: many(labels.articles),
      published: bool.default(false),
      views: int.default(0),
    });
    const model = schema({ people, labels, articles });
    const fixture = await testDatabase({ url: url!, schema: model });
    const db = fixture.database;

    try {
      const ada = await db.people
        .insert({ name: "Ada", verified: true })
        .returning("id");
      const bob = await db.people
        .insert({ name: "Bob", active: false, verified: false })
        .returning("id");
      const cy = await db.people.insert({ name: "Cy" }).returning("id");
      const first = await db.articles
        .insert({
          title: "first",
          authorId: ada.id,
          editorId: bob.id,
          published: true,
          views: 5,
          labels: { create: [{ label: "news" }] },
        })
        .returning("id");

      await db.articles.insert([
        { title: "second", authorId: ada.id, views: 7 },
        { title: "third", authorId: bob.id, published: true, views: 1 },
      ]);

      const adaRow = {
        id: ada.id,
        name: "Ada",
        active: true,
        verified: true,
        shout: "ADA",
      };
      const bobRow = {
        id: bob.id,
        name: "Bob",
        active: false,
        verified: false,
        shout: "BOB",
      };

      // A to-one relation is its row or null; a to-many one is a list.
      const byName = await db.articles(
        ({ title, author, editor, labels }) => ({
          title,
          author,
          editor,
          labels,
        }),
        { orderBy: ({ id }) => id.asc },
      );

      expect(byName).toEqual([
        {
          title: "first",
          author: adaRow,
          editor: bobRow,
          labels: [{ id: expect.any(Number), label: "news" }],
        },
        { title: "second", author: adaRow, editor: null, labels: [] },
        { title: "third", author: bobRow, editor: null, labels: [] },
      ]);
      // The same rows as the shape of the row's own columns.
      expect(byName).toEqual(
        await db.articles(
          ({ title, author, editor, labels }) => ({
            title,
            author: author((_, { row }) => row),
            editor: editor((_, { row }) => row),
            labels: labels((_, { row }) => row),
          }),
          { orderBy: ({ id }) => id.asc },
        ),
      );
      // A filtered relation, a nested level, a nested object and a reusable shape.
      const card = model.people.shape(({ name, written }) => ({
        name,
        written,
      }));

      expect(
        await db.people(
          ({ name, written, edited }) => ({
            name,
            top: written({
              where: ({ published }) => published,
              orderBy: ({ views }) => views.desc,
              limit: 1,
            }),
            written: written(
              ({ title, editor, labels }) => ({ title, editor, labels }),
              { orderBy: ({ id }) => id.asc },
            ),
            work: { edited },
          }),
          { where: { id: ada.id } },
        ),
      ).toEqual([
        {
          name: "Ada",
          top: [
            {
              id: first.id,
              title: "first",
              authorId: ada.id,
              editorId: bob.id,
              published: true,
              views: 5,
            },
          ],
          written: [
            {
              title: "first",
              editor: bobRow,
              labels: [{ id: expect.any(Number), label: "news" }],
            },
            { title: "second", editor: null, labels: [] },
          ],
          work: { edited: [] },
        },
      ]);
      expect(
        await db.people(card, {
          where: { id: cy.id },
        }),
      ).toEqual([{ name: "Cy", written: [] }]);
      expect(
        (await db.people.get(bob.id, ({ name, edited }) => ({ name, edited })))
          .edited,
      ).toEqual([
        {
          id: first.id,
          title: "first",
          authorId: ada.id,
          editorId: bob.id,
          published: true,
          views: 5,
        },
      ]);

      // A boolean column is the condition "is true": NULL is in neither answer.
      const names = async (
        where: Parameters<typeof db.people>[1] & object,
      ): Promise<string[]> =>
        (
          await db.people(({ name }) => ({ name }), {
            ...where,
            orderBy: ({ id }) => id.asc,
          })
        ).map(({ name }) => name);

      expect(await names({ where: ({ active }) => active })).toEqual([
        "Ada",
        "Cy",
      ]);
      expect(
        await names({ where: ({ active }, { not }) => not(active) }),
      ).toEqual(["Bob"]);
      expect(await names({ where: ({ verified }) => verified })).toEqual([
        "Ada",
      ]);
      expect(
        await names({ where: ({ verified }, { not }) => not(verified) }),
      ).toEqual(["Bob"]);
      expect(
        await names({
          where: ({ active, verified }, { or, not }) => [
            active,
            or(verified, not(active)),
          ],
        }),
      ).toEqual(["Ada"]);
      // In a relation's quantifiers, in having and as an expression.
      expect(
        await names({
          where: ({ written }) => written.some(({ published }) => published),
        }),
      ).toEqual(["Ada", "Bob"]);
      expect(
        await names({
          where: ({ written }) => written.every(({ published }) => published),
        }),
      ).toEqual(["Bob", "Cy"]);
      expect(await names({ where: ({ written }) => written.exists() })).toEqual(
        ["Ada", "Bob"],
      );
      expect(
        await db.articles(
          ({ authorId }, { count }) => ({ authorId, n: count() }),
          {
            groupBy: ({ authorId }) => [authorId],
            having: ({ published }, { maximum }) => maximum(published),
            orderBy: ({ authorId }) => authorId.asc,
          },
        ),
      ).toEqual([
        { authorId: ada.id, n: 2 },
        { authorId: bob.id, n: 1 },
      ]);

      // A write: a real condition, and with its opposite no condition at all.
      expect(
        await db.articles
          .update(({ views }) => ({ views: views.plus(1) }))
          .where(({ published }) => [published]),
      ).toEqual({ affectedRows: 2 });
      await expect(
        db.people
          .delete({ where: ({ active }) => or(active, not(active)) })
          .execute(),
      ).rejects.toThrow("delete() where() leaves no condition");
      expect(await db.people.count()).toBe(3);

      // An aggregate beside a value of each row is refused before any SQL
      // is sent; a groupBy given by a later call makes it a query.
      const perAuthor = db.articles(({ authorId }, { count }) => ({
        authorId,
        n: count(),
      }));

      await expect(Promise.resolve(perAuthor)).rejects.toThrow(
        'symmetria: field "authorId" is a value of each row, selected beside the aggregate "n" without a groupBy; add groupBy: ({ authorId }) => [authorId], or aggregate it too (minimum(), maximum())',
      );
      expect(
        (
          await perAuthor({
            groupBy: ({ authorId }) => [authorId],
            orderBy: ({ authorId }) => authorId.ascending,
          })
        ).every(({ n }) => n >= 1),
      ).toBe(true);
      // PostgreSQL refuses the same statement, later and in its own words.
      await expect(
        fixture.driver.execute({
          sql: `SELECT "author_id", COUNT(*) FROM "articles"`,
          parameters: [],
        }),
      ).rejects.toThrow(/must appear in the GROUP BY clause/);
      // Grouped, it answers; aggregates alone are one row.
      expect(
        await db.articles(
          ({ author, views }, { count, sum }) => ({
            author: author.name,
            n: count(),
            views: sum(views),
          }),
          {
            groupBy: (_, { selected }) => [selected.author],
            orderBy: { author: "asc" },
          },
        ),
      ).toEqual([
        { author: "Ada", n: 2, views: "13" },
        { author: "Bob", n: 1, views: "2" },
      ]);
      expect(
        await db.articles.aggregate(({ views }, { count, sum }) => ({
          n: count(),
          views: sum(views),
        })),
      ).toEqual({ n: 3, views: "15" });

      // A nullable column with its opposite is a condition: the row whose
      // value is NULL is in neither half, and is left as it was.
      expect(
        await db.people
          .update(({ name }) => ({ name: name.concat("!") }))
          .where(({ verified }) => or(verified, not(verified))),
      ).toEqual({ affectedRows: 2 });
      expect(await names({})).toEqual(["Ada!", "Bob!", "Cy"]);
    } finally {
      await fixture.close();
    }
  });

  test("forms of other libraries are refused before any SQL is sent, and what they stand beside runs", async () => {
    const writers = table({
      id: int.auto,
      name: text.unique,
      active: bool.default(true),
      notes: many,
    });
    const notes = table({
      id: int.auto,
      title: text,
      author: one(writers.notes),
      views: bigint.default(0n),
      pinned: bool.default(false),
      kind: oneOf("memo", "todo").default("memo"),
      tags: text.array.default([]),
      meta: jsonb<Record<string, unknown>>().nullable,
      createdAt: timestamptz.now,
    });
    const model = schema({ writers, notes });
    const fixture = await testDatabase({ url: url!, schema: model });
    const db = fixture.database;
    const loose = (value: unknown) => value as never;
    const titles = async (where: unknown) =>
      (
        await db.notes(({ title }) => ({ title }), {
          where: loose(where),
          orderBy: { id: "asc" },
        })
      ).map(({ title }) => title);
    const statements = () =>
      fixture.driver
        .execute({
          sql: "SELECT count(*)::int AS n FROM notes",
          parameters: [],
        })
        .then((result) => (Array.isArray(result) ? result : result.rows).at(0));

    try {
      const ada = await db.writers.insert({ name: "Ada" }).returning("id");

      await db.notes.insert([
        { title: "alpha", authorId: ada.id, views: 5n, meta: { gt: 1 } },
        {
          title: "beta",
          authorId: ada.id,
          views: 20n,
          pinned: true,
          kind: "todo",
          tags: ["x"],
          meta: { contains: "x" },
        },
        {
          title: "gamma",
          authorId: ada.id,
          views: 30n,
          meta: { theme: "dark" },
        },
      ]);

      // An operator object: every column type, one error, and nothing sent.
      for (const where of [
        { title: { contains: "a" } },
        { views: { gt: 10 } },
        { id: { in: [1, 2] } },
        { pinned: { equals: true } },
        { kind: { not: "memo" } },
        { tags: { has: "x" } },
        { createdAt: { lt: new Date() } },
        { OR: [{ id: 1 }, { id: 2 }] },
      ]) {
        expect(() => db.notes({ where: loose(where) })).toThrow(
          "OR" in where
            ? 'where: "OR" is not a column'
            : "is given the operator object",
        );
      }

      // What each message says to write answers.
      expect(await titles(({ title }: Note) => title.includes("a"))).toEqual([
        "alpha",
        "beta",
        "gamma",
      ]);
      expect(await titles(({ views }: Note) => views.above(10n))).toEqual([
        "beta",
        "gamma",
      ]);
      expect(await titles(({ kind }: Note) => kind.isNot("memo"))).toEqual([
        "beta",
      ]);
      expect(await titles(({ tags }: Note) => tags.has("x"))).toEqual(["beta"]);
      expect(
        await titles(({ id, title }: Note, { or }: Tools) =>
          or(id.is(1), title.is("gamma")),
        ),
      ).toEqual(["alpha", "gamma"]);
      // A JSON column is compared with the document it is given, in a
      // callback and in the object form, whatever its keys are called: a
      // document may hold "contains" or "gt".
      expect(
        await titles(({ meta }: Note) => meta.is({ contains: "x" })),
      ).toEqual(["beta"]);
      expect(await titles({ meta: { contains: "x" } })).toEqual(["beta"]);
      expect(await titles({ meta: { gt: 1 } })).toEqual(["alpha"]);
      expect(await titles({ meta: { theme: "dark" } })).toEqual(["gamma"]);
      expect(await titles({ meta: { gt: 1, color: "red" } })).toEqual([]);

      // A plain object for a scalar column is a value error, in a filter,
      // a key and a write.
      await expect(
        Promise.resolve(
          db.notes({ where: ({ title }) => title.is(loose({})) }),
        ),
      ).rejects.toThrow(
        'symmetria: "notes.title" is text and takes a string, received an object',
      );
      await expect(
        db.writers.find(loose({ name: { equals: "Ada" } })),
      ).rejects.toThrow(
        'symmetria: unique key "name" is text and takes a string, received an object',
      );
      await expect(
        db.notes
          .insert(loose({ title: "x", authorId: ada.id, views: { a: 1 } }))
          .execute(),
      ).rejects.toThrow(
        'symmetria: "notes.views" is bigint and takes a bigint or an integer, received an object',
      );

      // An update operation, and the callback its message gives.
      await expect(
        db.notes
          .byId(1)
          .update(loose({ views: { increment: 1 } }))
          .execute(),
      ).rejects.toThrow(
        "Compute it from the row in a callback: update(({ views }) => ({ views: views.plus(1) }))",
      );
      await db.notes.byId(1).update(({ views }) => ({ views: views.plus(1) }));
      await db.notes.byId(1).update(({ tags }) => ({
        tags: sql<string[]>`array_append(${tags}, ${"y"})`,
      }));
      expect(
        await db.notes.get(1, ({ views, tags }) => ({ views, tags })),
      ).toEqual({ views: 6n, tags: ["y"] });

      // JavaScript operators on columns, and && between conditions: a read
      // would have returned every row, a write changed the wrong ones.
      const js = (handle: unknown) => handle as number;

      expect(() =>
        db.notes({ where: loose((note: Note) => js(note.views) > 10) }),
      ).toThrow('"notes.views" was used with a JavaScript operator');
      expect(() =>
        db.notes({
          where: (note) => note.id.is(1) && note.title.is("gamma"),
        }),
      ).toThrow("where: the condition id.is(…) was built in the callback");
      expect(() =>
        db.notes.delete({
          where: (note) => note.id.is(1) && note.pinned.is(false),
        }),
      ).toThrow(
        "delete() where: the condition id.is(…) was built in the callback",
      );
      expect(() =>
        db.$scope({
          notes: (note) => note.authorId.is(ada.id) && note.pinned.is(true),
        }),
      ).toThrow('$scope() of "notes": the condition authorId.is(…)');
      expect(await statements()).toEqual({ n: 3 });
      // Written as the message says, they filter by both.
      expect(
        await titles((note: Note) => [note.id.is(1), note.title.is("gamma")]),
      ).toEqual([]);
      expect(
        await db.notes.delete({
          where: (note) => [note.id.is(1), note.pinned.is(true)],
        }),
      ).toEqual({ affectedRows: 0 });
      expect(
        await db
          .$scope({
            notes: (note) =>
              and(note.authorId.is(ada.id), note.pinned.is(true)),
          })
          .notes.count(),
      ).toBe(1);

      // Call shapes and methods of other libraries.
      type Methods = Record<string, (...values: unknown[]) => unknown>;

      expect(() =>
        (db.notes as unknown as Methods).findMany!({ where: { id: 1 } }),
      ).toThrow("db.notes.findMany() is another library's API");
      expect(() => (db as unknown as Methods).select!()).toThrow(
        "db.select() does not exist",
      );
      await expect(
        (db.$transaction as unknown as (queries: unknown) => Promise<unknown>)([
          db.notes.insert({ title: "x", authorId: ada.id }),
        ]),
      ).rejects.toThrow("$transaction() takes a callback, not a list");
      expect(() =>
        (
          db.notes.insert({ title: "x", authorId: ada.id })
            .returning as unknown as (selection: unknown) => unknown
        )({ id: true }),
      ).toThrow('write returning("id")');
      expect(await statements()).toEqual({ n: 3 });
      // Inside a transaction the tables answer the same way, and the
      // transaction is left usable.
      expect(
        await db.$transaction(async (tx) => {
          expect(() => (tx.notes as unknown as Methods).create!({})).toThrow(
            "db.notes.create() is another library's API",
          );

          return tx.notes.count();
        }),
      ).toBe(3);
    } finally {
      await fixture.close();
    }
  });
});

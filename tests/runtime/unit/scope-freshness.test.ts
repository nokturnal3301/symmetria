import { AsyncLocalStorage } from "node:async_hooks";
import { expect, test } from "bun:test";
import {
  schema,
  table,
  int,
  text,
  uuid,
  date,
  oneOf,
  prepare,
  and,
  or,
  exists,
  one,
  many,
  sql,
  type CompiledQuery,
} from "../../../packages/runtime/src";
import { ReadableNames } from "../../../packages/runtime/src/query/compile/aliases";

const posts = table({ id: int.auto, tenantId: int, title: text.unique });

test("$scope() callbacks run every time a query or write is built", () => {
  let tenantId = 1;
  const database = schema({ posts }, { executor: async () => [] });
  const scoped = database.$scope({
    posts: (post) => post.tenantId.is(tenantId),
  });
  const snapshot = () => ({
    select: scoped.posts((post) => ({ id: post.id })).toSQL().parameters,
    lookup: scoped.posts.byId(7).toSQL().parameters,
    update: scoped.posts
      .update({ title: "x" })
      .where((post) => post.id.is(7))
      .toSQL().parameters,
    remove: scoped.posts
      .delete()
      .where((post) => post.id.is(7))
      .toSQL().parameters,
    upsert: scoped.posts
      .insert({ tenantId, title: "x" })
      .onConflict("title")
      .doUpdate({ title: "y" })
      .toSQL().parameters,
  });

  // Writes check their rows against the scope: the conflict guard of the
  // upsert and the RETURNING checks bind the tenant as well.
  expect(snapshot()).toEqual({
    select: [1],
    lookup: [1, 7],
    update: ["x", 1, 7, 1],
    remove: [1, 7],
    upsert: [1, "x", "y", 1, 1],
  });

  tenantId = 2;
  expect(snapshot()).toEqual({
    select: [2],
    lookup: [2, 7],
    update: ["x", 2, 7, 2],
    remove: [2, 7],
    upsert: [2, "x", "y", 2, 2],
  });
});

test("cached column handles are frozen even without SYMMETRIA_FREEZE", () => {
  // The unit suite runs with SYMMETRIA_FREEZE=1; production does not.
  const script = `
    import { schema, table, int, text } from ${JSON.stringify(`${import.meta.dir}/../../../packages/runtime/src`)};
    const database = schema({ posts: table({ id: int.auto, title: text }) }, { executor: async () => [] });
    let captured;
    database.posts((post) => { captured = post.id; return { id: post.id }; });
    let shared = false;
    database.posts((post) => { shared = post.id === captured; return { id: post.id }; });
    const tools = [];
    database.posts((post, helpers) => { tools.push(Object.getPrototypeOf(helpers)); return { id: post.id }; });
    console.log(JSON.stringify({
      shared,
      handle: Object.isFrozen(captured),
      tools: Object.isFrozen(tools[0]),
      prototype: Object.isFrozen(Object.getPrototypeOf(database.posts)),
    }));
  `;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    env: { ...process.env, SYMMETRIA_FREEZE: "" },
  });

  expect(result.stderr.toString()).toBe("");
  expect(JSON.parse(result.stdout.toString())).toEqual({
    shared: true,
    handle: true,
    tools: true,
    prototype: true,
  });
});

test("count() and exists() on a bare scoped table or alias read the current scope", async () => {
  let tenantId = 1;
  const statements: { sql: string; parameters: readonly unknown[] }[] = [];
  const database = schema(
    { posts },
    {
      executor: async (query) => {
        statements.push(query);

        return query.sql.includes("COUNT(*)") ? [{ count: "0" }] : [];
      },
    },
  );
  const scoped = database.$scope({
    posts: (post) => post.tenantId.is(tenantId),
  });
  const alias = scoped.posts.as("p");
  const run = async () => {
    statements.length = 0;
    await scoped.posts.count();
    await scoped.posts.exists();
    await alias.count();
    await alias.exists();
    await scoped.posts({ where: (post) => post.id.above(0) }).count();

    return statements.map((statement) => statement.parameters[0]);
  };

  expect(await run()).toEqual([1, 1, 1, 1, 1]);
  tenantId = 2;
  expect(await run()).toEqual([2, 2, 2, 2, 2]);
  expect(statements[2]!.sql).toContain('FROM "posts" AS "p"');
});

/** A scoped schema whose executor records statements; `tenant` and `tenants` drive the scopes. */
const recordingScope = () => {
  const authors = table({ id: int.auto, tenantId: int, name: text });
  const articles = table({
    id: int.auto,
    tenantId: int,
    title: text.unique,
    author: authors,
  });
  const statements: { sql: string; parameters: readonly unknown[] }[] = [];
  const state = { tenant: 1, tenants: [1] };
  const database = schema(
    { authors, articles },
    {
      executor: async (query) => {
        statements.push(query);

        return query.sql.includes("COUNT(*)")
          ? [{ count: "0" }]
          : query.sql.startsWith("INSERT")
            ? { rows: [], affectedRows: 1 }
            : { rows: [], affectedRows: 0 };
      },
    },
  );
  const scoped = database.$scope({
    authors: (author) => author.tenantId.is(state.tenant),
    articles: (article) => article.tenantId.in(state.tenants),
  });

  return { scoped, state, statements, last: () => statements.at(-1)! };
};

test("reused and prepared queries bind the current $scope() values at every execution", async () => {
  const { scoped, state, last } = recordingScope();
  const reused = scoped.articles((article) => ({
    title: article.title,
    author: article.author((author) => ({ name: author.name })),
    count: article.author.count(),
  }));
  const prepared = prepare({ id: int }, (parameters) =>
    scoped.articles((article) => ({ title: article.title }), {
      where: (article) => article.id.is(parameters.id),
    }),
  );
  const lookup = scoped.articles.byId(3);
  const rename = scoped.articles
    .update({ title: "x" })
    .where((article) => article.id.is(3));
  const preparedRename = prepare({ id: int }, (parameters) =>
    scoped.authors.byId(parameters.id).update({ name: "x" }),
  );
  const everything = scoped.authors.delete().all();
  const upsert = scoped.articles
    .insert({ tenantId: 1, title: "t", authorId: 1 })
    .onConflict("title")
    .doUpdate("tenantId");
  const run = async () => {
    const parameters: Record<string, readonly unknown[]> = {};
    await reused;
    parameters.reused = last().parameters;
    await reused.first();
    parameters.first = last().parameters;
    await prepared({ id: 5 });
    parameters.prepared = last().parameters;
    await prepared.count({ id: 5 });
    parameters.preparedCount = last().parameters;
    await lookup.maybeOne();
    parameters.lookup = last().parameters;
    await lookup.update({ title: "y" });
    parameters.lookupUpdate = last().parameters;
    await rename;
    parameters.rename = last().parameters;
    await preparedRename({ id: 9 });
    parameters.preparedRename = last().parameters;
    await everything;
    parameters.everything = last().parameters;
    await upsert.execute().catch(() => undefined);
    parameters.upsert = last().parameters;
    parameters.toSQL = reused.toSQL().parameters;

    return parameters;
  };

  const first = await run();
  state.tenant = 2;
  state.tenants = [2];
  const second = await run();

  // The tenant comes first (parameters of nested objects and counts follow).
  expect(first).toEqual({
    reused: [1, 1, 1],
    first: [1, 1, 1],
    prepared: [1, 5],
    preparedCount: [1, 5],
    lookup: [1, 3],
    lookupUpdate: ["y", 1, 3, 1],
    rename: ["x", 1, 3, 1],
    preparedRename: ["x", 1, 9, 1],
    everything: [1],
    upsert: [1, "t", 1, 1, 1],
    toSQL: [1, 1, 1],
  });
  expect(second).toEqual({
    reused: [2, 2, 2],
    first: [2, 2, 2],
    prepared: [2, 5],
    preparedCount: [2, 5],
    lookup: [2, 3],
    lookupUpdate: ["y", 2, 3, 2],
    rename: ["x", 2, 3, 2],
    preparedRename: ["x", 2, 9, 2],
    everything: [2],
    upsert: [1, "t", 1, 2, 2],
    toSQL: [2, 2, 2],
  });
});

test("a $scope() callback whose SQL changes recompiles that execution", async () => {
  const { scoped, state, last } = recordingScope();
  const reused = scoped.articles((article) => ({ id: article.id }));
  const prepared = prepare({ id: int }, (parameters) =>
    scoped.articles((article) => ({ id: article.id }), {
      where: (article) => article.id.is(parameters.id),
    }),
  );

  await reused;
  expect(last().sql).toEndWith('WHERE "articles"."tenant_id" IN ($1)');
  state.tenants = [4, 5, 6];
  await reused;
  expect(last()).toMatchObject({ parameters: [4, 5, 6] });
  expect(last().sql).toEndWith('WHERE "articles"."tenant_id" IN ($1, $2, $3)');
  await prepared({ id: 8 });
  expect(last().parameters).toEqual([4, 5, 6, 8]);
  state.tenants = [];
  await prepared({ id: 8 });
  expect(last()).toMatchObject({ parameters: [8] });
  expect(last().sql).toContain("WHERE FALSE");
  state.tenants = [7];
  await reused;
  expect(last()).toMatchObject({ parameters: [7] });
  expect(last().sql).toEndWith('WHERE "articles"."tenant_id" IN ($1)');
});

test("$scope() filters inside subqueries and CTEs are refreshed too", async () => {
  const { scoped, state, last } = recordingScope();
  const visible = scoped.authors((author) => ({ id: author.id }), {
    where: (author) =>
      author.id.in(
        scoped.articles((article) => ({ authorId: article.authorId })),
      ),
  });
  const ranked = scoped
    .articles((article) => ({ id: article.id, title: article.title }))
    .cte("ranked");
  const fromCte = ranked((row) => ({ title: row.title }));

  await visible;
  expect(last().parameters).toEqual([1, 1]);
  await fromCte;
  expect(last().parameters).toEqual([1]);
  state.tenant = 3;
  state.tenants = [3];
  await visible;
  expect(last().parameters).toEqual([3, 3]);
  await fromCte;
  expect(last().parameters).toEqual([3]);
});

test("a scoped query built earlier and used inside another $scope() reads the current scope", async () => {
  let userId = 1;
  const statements: { sql: string; parameters: readonly unknown[] }[] = [];
  const organizations = table({ id: int.auto, name: text });
  const memberships = table({
    id: int.auto,
    userId: int,
    organization: organizations,
  });
  const documents = table({
    id: int.auto,
    organization: organizations,
    title: text,
  });
  const database = schema(
    { organizations, memberships, documents },
    {
      executor: async (statement) => {
        statements.push(statement);

        return [];
      },
    },
  );
  const members = database.$scope({
    memberships: (membership) => membership.userId.is(userId),
  });
  // Built once while user 1 is current, then embedded in a second scope.
  const allowed = members.memberships((membership) => ({
    organizationId: membership.organizationId,
  }));
  const scoped = members.$scope({
    documents: (document) => document.organizationId.in(allowed),
  });
  const reused = scoped.documents((document) => ({ id: document.id }));
  const snapshot = () => ({
    reused: reused.toSQL().parameters,
    fresh: scoped.documents((document) => ({ id: document.id })).toSQL()
      .parameters,
    update: scoped.documents
      .update({ title: "x" })
      .where((document) => document.id.is(7))
      .toSQL().parameters,
    remove: scoped.documents
      .delete()
      .where((document) => document.id.is(7))
      .toSQL().parameters,
  });

  expect(snapshot()).toEqual({
    reused: [1],
    fresh: [1],
    update: ["x", 1, 7, 1],
    remove: [1, 7],
  });

  userId = 2;
  expect(snapshot()).toEqual({
    reused: [2],
    fresh: [2],
    update: ["x", 2, 7, 2],
    remove: [2, 7],
  });

  await reused;
  expect(statements.at(-1)!.parameters).toEqual([2]);
});

test("a read made in one async context binds that context's $scope() values wherever it is awaited", async () => {
  const tenant = new AsyncLocalStorage<number>();
  const statements: CompiledQuery[] = [];
  const database = schema(
    { posts },
    {
      executor: async (query) => {
        statements.push(query);

        return [{ count: 0, id: 1, tenantId: 1, title: "x" }];
      },
    },
  );
  const scoped = database.$scope({
    posts: (post) => post.tenantId.is(tenant.getStore() ?? 0),
  });

  // Made inside run(), awaited outside it: the read starts when awaited,
  // in the context it was made in, as it did when it started at once.
  await tenant.run(1, () => scoped.posts.count());
  await tenant.run(1, () => scoped.posts.find(1));
  await tenant.run(1, () =>
    scoped.posts.aggregate((_post, { count }) => ({ n: count() })),
  );
  const later = tenant.run(2, () => scoped.posts.exists());

  await tenant.run(3, () => later);
  expect(statements.map((statement) => statement.parameters)).toEqual([
    [1],
    [1, 1],
    [1],
    [2],
  ]);
});

test("a $scope() filter that holds for every row fails closed, at $scope() and at each execution", async () => {
  const statements: CompiledQuery[] = [];
  const database = schema(
    { posts },
    {
      executor: async (query) => {
        statements.push(query);

        return { rows: [], affectedRows: 0 };
      },
    },
  );
  const request: { tenant: number | undefined } = { tenant: undefined };
  const optional = {
    posts: (post: { tenantId: { is: (value: number) => never } }) =>
      and(request.tenant && post.tenantId.is(request.tenant)),
  };
  const refusal =
    'symmetria: the $scope() filter of "posts" holds for every row, so it restricts nothing (such as and() or a list whose conditions were all skipped, like `tenant && …` without a tenant, isNot(null) of a NOT NULL column, or a condition together with its opposite); nothing is read or written through it';

  // Its callback runs at $scope(), which refuses a result that admits every row.
  expect(() => database.$scope(optional as never)).toThrow(refusal);
  expect(() =>
    database.$scope({ posts: (post) => post.tenantId.isNot(null) }),
  ).toThrow(refusal);
  // So does that condition interpolated alone into sql<boolean>, a
  // condition together with its opposite, and a pattern every title matches.
  expect(() =>
    database.$scope({
      posts: (post) =>
        sql<boolean>`${and(request.tenant && post.tenantId.is(request.tenant))}`,
    }),
  ).toThrow(refusal);
  expect(() =>
    database.$scope({
      posts: (post) => or(post.tenantId.is(1), post.tenantId.isNot(1)),
    }),
  ).toThrow(refusal);
  expect(() =>
    database.$scope({ posts: (post) => post.title.like("%") }),
  ).toThrow(refusal);
  // In parentheses or compared with true, and like() of a value cast to text.
  expect(() =>
    database.$scope({
      posts: (post) =>
        sql<boolean>`(${and(request.tenant && post.tenantId.is(request.tenant))})`,
    }),
  ).toThrow(refusal);
  expect(() =>
    database.$scope({
      posts: (post) =>
        sql<boolean>`${and(request.tenant && post.tenantId.is(request.tenant))} = true`,
    }),
  ).toThrow(refusal);
  const codes = schema({
    codes: table({ id: int, ref: uuid, day: date, kind: oneOf("a", "b") }),
  });
  const prefix = "" as string;
  for (const scope of [
    (code: { ref: { like: (pattern: string) => never } }) =>
      code.ref.like(`${prefix}%`),
    (code: { day: { like: (pattern: string) => never } }) =>
      code.day.like(`${prefix}%`),
    (code: { kind: { like: (pattern: string) => never } }) =>
      code.kind.like(`${prefix}%`),
  ]) {
    expect(() => codes.$scope({ codes: scope as never })).toThrow(
      'the $scope() filter of "codes" holds for every row',
    );
  }
  expect(() =>
    codes.$scope({ codes: (code) => code.day.like("2024%") }),
  ).not.toThrow();
  // An emptied list is the condition it asks for: with nobody blocked, a
  // denylist admits every post.
  const blocked: number[] = [];
  expect(
    database
      .$scope({ posts: (post) => post.tenantId.notIn(blocked) })
      .posts((post) => ({ id: post.id }))
      .toSQL().sql,
  ).toBe('SELECT "posts"."id" AS "id"\nFROM "posts"\nWHERE TRUE');

  request.tenant = 1;
  const scoped = database.$scope(optional as never);
  const read = scoped.posts((post) => ({ id: post.id }));
  const prepared = prepare({ id: int }, (parameters) =>
    scoped.posts((post) => ({ id: post.id }), {
      where: (post) => post.id.is(parameters.id),
    }),
  );
  const writes = () => [
    scoped.posts.update({ title: "x" }).all(),
    scoped.posts.delete().all(),
    scoped.posts.insert({ tenantId: 2, title: "x" }),
    scoped.posts.byId(1).update({ title: "x" }),
  ];

  await read;
  await prepared({ id: 1 });
  expect(statements.map((statement) => statement.parameters)).toEqual([
    [1],
    [1, 1],
  ]);

  // The same callbacks bind no tenant now: reads and writes are refused.
  request.tenant = undefined;
  statements.length = 0;
  await expect(read.execute()).rejects.toThrow(refusal);
  await expect(prepared({ id: 1 })).rejects.toThrow(refusal);
  await expect(scoped.posts.count()).rejects.toThrow(refusal);
  expect(() => read.toSQL()).toThrow(refusal);
  for (const write of writes()) {
    await expect(write.execute()).rejects.toThrow(refusal);
  }
  expect(statements).toEqual([]);

  // A narrower scope that adds nothing still leaves the scope it narrows.
  const tenant = database.$scope({ posts: (post) => post.tenantId.is(1) });
  expect(
    tenant
      .$scope(optional as never)
      .posts((post) => ({ id: post.id }))
      .toSQL(),
  ).toEqual({
    sql: 'SELECT "posts"."id" AS "id"\nFROM "posts"\nWHERE ("posts"."tenant_id" = $1 AND TRUE)',
    parameters: [1],
  });
});

test("relation aggregates grouped for every parent bind the current $scope() of the relation", async () => {
  const authors = table({ id: int.auto, name: text });
  const articles = table({
    id: int.auto,
    tenantId: int,
    title: text.unique,
    author: authors,
  });
  const statements: { sql: string; parameters: readonly unknown[] }[] = [];
  const state = { tenants: [1] };
  const scoped = schema(
    { authors, articles },
    {
      executor: async (query) => {
        statements.push(query);

        return [];
      },
    },
  ).$scope({ articles: (article) => article.tenantId.in(state.tenants) });
  const last = () => statements.at(-1)!;
  // Every author is returned, so the articles are grouped in one subquery:
  // the scope all their aggregates share is its WHERE, and the filter of
  // one of them selects its rows there.
  const totals = scoped.authors((author) => ({
    id: author.id,
    articles: author.articles.count(),
    drafts: author.articles({ where: { title: "Draft" } }).count(),
  }));
  const prepared = prepare({ title: text }, (parameters) =>
    scoped.authors((author) => ({
      id: author.id,
      articles: author.articles.count(),
      titled: author
        .articles({ where: (article) => article.title.is(parameters.title) })
        .count(),
    })),
  );
  const grouped = (tenants: string) =>
    `LEFT JOIN (SELECT "articles"."author_id" AS "__symmetria_key", COUNT(*) AS "count", COUNT((CASE ("articles"."title" = $1) WHEN TRUE THEN 1 END)) AS "count_1"\nFROM "articles"\nWHERE ${tenants}\nGROUP BY "articles"."author_id") AS "__symmetria_grouped_0" ON "__symmetria_grouped_0"."__symmetria_key" = "authors"."id"`;

  await totals;
  expect(last().sql).toEndWith(grouped('"articles"."tenant_id" IN ($2)'));
  expect(last().parameters).toEqual(["Draft", 1]);
  // The same SQL with the tenant current at the call.
  state.tenants = [7];
  await totals;
  expect(last().parameters).toEqual(["Draft", 7]);
  await prepared({ title: "T" });
  expect(last().parameters).toEqual(["T", 7]);
  // A longer list is other SQL: the statement is compiled again, with the
  // current values in the subquery it groups.
  state.tenants = [4, 5];
  await totals;
  expect(last().sql).toEndWith(grouped('"articles"."tenant_id" IN ($2, $3)'));
  expect(last().parameters).toEqual(["Draft", 4, 5]);
  await prepared({ title: "T" });
  expect(last().parameters).toEqual(["T", 4, 5]);
  state.tenants = [];
  await totals;
  expect(last().sql).toEndWith(grouped("FALSE"));
  expect(last().parameters).toEqual(["Draft"]);
  state.tenants = [9];
  await prepared({ title: "T" });
  expect(last().sql).toEndWith(grouped('"articles"."tenant_id" IN ($2)'));
  expect(last().parameters).toEqual(["T", 9]);
});

test("a $scope() filter that reads a relation in a subquery is bound in place, not compiled again", async () => {
  // The filter is "posts of authors who are members of a group of the
  // current tenant". A write renders it twice, in WHERE and in the check of
  // RETURNING, and each execution runs the callback again: its sources are
  // other objects then, and take the names the compiled statement gave.
  const users = table({
    id: int.auto,
    name: text,
    posts: many,
    memberships: many,
  });
  const groups = table({ id: int.auto, tenant: int, members: many });
  const memberships = table({
    id: int.auto,
    user: one(users.memberships),
    group: one(groups.members),
  });
  const posts = table({
    id: int.auto,
    title: text.unique,
    views: int.default(0),
    author: one(users.posts),
  });
  const statements: CompiledQuery[] = [];
  const model = schema(
    { users, groups, memberships, posts },
    {
      executor: async (query) => {
        statements.push(query);

        return { rows: [], affectedRows: 0 };
      },
    },
  );
  let tenant = 1;
  const scoped = model.$scope({
    posts: (post) =>
      exists(
        model.memberships((membership) => ({ id: membership.id }), {
          where: (membership) => [
            membership.group.tenant.is(tenant),
            membership.userId.is(post.authorId),
          ],
        }),
      ),
  });
  // Every compilation of a statement with such sources starts here.
  const compile = ReadableNames.of;
  let compilations = 0;

  ReadableNames.of = (...values) => {
    compilations += 1;

    return compile(...values);
  };

  try {
    for (const prepared of [
      prepare({ id: int }, (parameters) =>
        scoped.posts.update((post) => ({ views: post.views.plus(1) }), {
          where: { id: parameters.id },
        }),
      ),
      prepare({ id: int }, (parameters) =>
        scoped.posts.upsert(
          { title: "t", authorId: parameters.id },
          { by: "title" },
        ),
      ),
      prepare({ id: int }, (parameters) =>
        scoped.posts.delete({ where: { id: parameters.id } }),
      ),
      prepare({ id: int }, (parameters) =>
        scoped.users(
          (user) => ({
            id: user.id,
            written: user.posts.count(),
            latest: user.posts((post) => ({ id: post.id }), {
              orderBy: { id: "desc" },
              limit: 3,
            }),
          }),
          { where: { id: parameters.id } },
        ),
      ),
    ]) {
      tenant = 11;
      await prepared({ id: 101 });

      const { sql: text_, parameters } = statements.at(-1)!;
      const compiled = compilations;

      expect(compiled).toBeGreaterThan(0);
      expect(parameters).toContain(11);
      // Both places of a write name the group's JOIN alike.
      expect(text_).toContain('INNER JOIN "groups" AS "group" ON');
      expect(text_).not.toContain("__symmetria_path");

      // The same text at every execution, with the tenant of that moment.
      for (tenant = 21; tenant < 25; tenant += 1) {
        await prepared({ id: tenant * 10 });
        expect(statements.at(-1)!.sql).toBe(text_);
        expect(statements.at(-1)!.parameters).toEqual(
          parameters.map((value) =>
            value === 11 ? tenant : value === 101 ? tenant * 10 : value,
          ),
        );
      }

      expect(compilations).toBe(compiled);
    }
  } finally {
    ReadableNames.of = compile;
  }
});

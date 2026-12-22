/**
 * What a project exports from its database modules. The packed-package test
 * compiles this file with `declaration: true` against the installed package:
 * every type it infers must be one TypeScript can write into a `.d.ts`, which
 * needs each name it mentions to be exported from "symmetria".
 */
import {
  bigint,
  bool,
  createDatabase,
  date,
  index,
  int,
  jsonb,
  link,
  many,
  maybe,
  not,
  now,
  numeric,
  one,
  oneOf,
  prepare,
  schema,
  self,
  sql,
  table,
  text,
  timestamptz,
  uuid,
  varchar,
  type Infer,
  type InferInsert,
  type InferOptions,
  type InferShape,
  type InferSource,
  type Transaction,
} from "symmetria";
import type { Driver } from "symmetria/driver";
import { fullText } from "symmetria/search";

export const teams = table({
  id: int.auto,
  name: text.unique,
  members: many,
});

export const users = table({
  id: int.auto,
  team: maybe(teams.members).setNull,
  email: text.unique,
  name: text,
  role: oneOf("admin", "author", "reader").default("reader"),
  settings: jsonb<{ theme?: string; digest: boolean }>().nullable,
  createdAt: timestamptz.now,
  posts: many,
  edited: many,
  profile: one,
  following: many,
  followers: many,
}).checks((user) => ({ named: user.name.isNot("") }));

export const profiles = table({
  id: int.auto,
  user: one(users.profile).cascade,
  bio: text.nullable,
});

export const tags = table({
  id: int.auto,
  label: varchar(40).unique,
  posts: many,
});

export const posts = table({
  id: uuid.v4,
  author: one(users.posts),
  editor: maybe(users.edited),
  title: text,
  slug: text,
  price: numeric(10, 2).nullable,
  views: bigint.default(0n),
  published: bool.default(false),
  dueOn: date.nullable,
  tags: many(tags.posts).with({ addedAt: timestamptz.now }),
  comments: many.cascade,
})
  .indexes((post) => ({
    authorSlug: index(post.authorId, post.slug).unique,
    recent: index(post.published, post.views.descending),
  }))
  .computed((post) => ({ reach: post.views.multiply(2n) }));

export const comments = table({
  id: int.auto,
  post: one(posts.comments),
  parent: maybe(self.replies),
  body: text,
  replies: many,
});

/** A table with a composite primary key and its own SQL name. */
export const counters = table({
  scope: text,
  name: text,
  value: bigint.default(0n),
})
  .primaryKey((counter) => [counter.scope, counter.name])
  .named("usage_counters");

/** A junction declared by hand, with a column of its own. */
export const follows = link(users.following, users.followers, {
  since: timestamptz.now,
});

export const appSchema = schema(
  { teams, users, profiles, tags, posts, comments, counters, follows },
  {
    indexes: ({ comments }) => ({
      byPost: index(comments.postId, comments.id),
    }),
  },
);

declare const driver: Driver;
export const db = createDatabase({ schema: appSchema, driver });

/** The same schema in the keyed spelling, where tables refer to each other by key. */
export const keyed = schema({
  authors: ({ books }) =>
    table({ id: int.auto, name: text, favorite: maybe(books) }),
  books: ({ authors }) =>
    table({ id: int.auto, title: text, author: one(authors) }),
});

export type User = Infer<typeof db.users>;
export type NewPost = InferInsert<typeof db.posts>;
export type PostSource = InferSource<typeof db.posts>;
export type PostOptions = InferOptions<typeof db.posts>;

/** Reusable shapes: columns, a key column, a path, aggregates and a nested relation. */
export const userCard = db.users.shape(({ id, name, teamId, team, posts }) => ({
  id,
  name,
  teamId,
  team: team.name,
  posts: posts.count(),
  views: posts.sum.views,
}));
export const postCard = db.posts.shape(
  ({ id, title, authorId, author, tags, price, reach }) => ({
    id,
    title,
    authorId,
    reach,
    cost: price.multiply(2),
    author: author(userCard),
    tags: tags(({ label }) => ({ label }), { orderBy: { label: "asc" } }),
  }),
);
export type PostCard = InferShape<typeof postCard>;

/** Helpers over a table's columns. */
export const isPopular = (post: PostSource) => post.views.above(1000n);
export const recent: PostOptions = { orderBy: { id: "desc" }, limit: 20 };

/** Functions that return rows. */
export const loadFeed = (limit: number) =>
  db.posts(postCard, { where: (post) => isPopular(post), limit }).execute();
export const findUser = (email: string) => db.users.find({ email });
export const firstPost = async (authorId: number) =>
  await db
    .posts(({ id, title }) => ({ id, title }), {
      where: { authorId },
      orderBy: { id: "asc" },
    })
    .first();
export const createPost = (values: NewPost) =>
  db.posts.insert(values).returning("id", "title");
/** A write on a table whose columns carry query traits (a jsonb column). */
export const renameUser = (id: number, name: string) =>
  db.users.byId(id).update({ name }).returning("id", "settings");
export const publish = (transaction: Transaction<typeof db>, id: string) =>
  transaction.posts.byId(id).update({ published: true }).returning(postCard);
export const stats = () =>
  db.posts.aggregate((post, { count, sum }) => ({
    posts: count(),
    views: sum(post.views),
  }));

/** Prepared queries. */
export const postsByAuthor = prepare(
  { authorId: int, limit: int },
  ({ authorId, limit }) =>
    db.posts(postCard, { where: (post) => post.authorId.is(authorId), limit }),
);
export const userByEmail = prepare({ email: text }, ({ email }) =>
  db.users.by.email(email),
);

/** Queries that are not awaited yet. */
export const drafts = db.posts(({ id, title, author }) => ({
  id,
  title,
  by: author.name,
}));
export const everyTeam = db.teams({ orderBy: { name: "asc" } });
export const keyedBooks = keyed.books(({ title, author }) => ({
  title,
  by: author.name,
}));

/**
 * The spellings of JavaScript: a relation returned by its bare name (the
 * related row, or its rows), String methods on text, the clock, a date moved
 * by an interval, and a boolean column as a condition by itself.
 */
export const postPage = db.posts.shape(({ title, author, tags }) => ({
  title,
  author,
  tags,
}));
export type PostPage = InferShape<typeof postPage>;
export const recentDrafts = db.posts(
  ({ id, title, editor, dueOn }) => ({
    id,
    title,
    editor,
    shout: title.toUpperCase(),
    reminder: dueOn.minus("1 day"),
  }),
  {
    where: ({ title, published, author, dueOn }) => [
      title.startsWith("Draft"),
      not(published),
      author.email.toLowerCase().endsWith("@example.com"),
      author.createdAt.above(now().minus("30 days")),
      dueOn.plus("1 month").isNot(null),
    ],
    orderBy: ({ title }) => title.toLowerCase().asc,
  },
);
export const publishedPosts = db.posts({ where: ({ published }) => published });
export const newUsers = (prefix: string) =>
  db
    .users(({ id, name, createdAt }) => ({ id, name, createdAt }), {
      where: ({ name, createdAt }) => [
        name.includes(prefix, { ignoreCase: true }),
        createdAt.atLeast(now().minus("7 days")),
      ],
    })
    .execute();
export const unpublish = (transaction: Transaction<typeof db>) =>
  transaction.posts
    .update({ published: false })
    .where(({ published }) => published)
    .returning("id");
export const dropPublished = () =>
  db.posts.delete({ where: ({ published }) => published });

/** A table taken off the database by itself. */
export const postsTable = db.posts;

/**
 * A second database: a key with a brand, as `symmetria init` scaffolds one,
 * a table whose foreign key holds that branded value, a JSON column to read
 * paths of, and a declared search.
 */
export const accounts = table({
  id: uuid.v4.brand("AccountId"),
  email: text.unique,
  invoices: many,
});
export const invoices = table({
  id: int.auto,
  account: one(accounts.invoices),
  total: numeric(10, 2),
  note: jsonb<{ source?: string; lines: number }>().nullable,
  body: text,
}).search(({ body }) => ({ about: { words: fullText(body) } }));
export const ledgerSchema = schema({ accounts, invoices });
export const ledger = createDatabase({ schema: ledgerSchema, driver });
export type Account = Infer<typeof ledger.accounts>;
export type Invoice = Infer<typeof ledger.invoices>;

/** Tables by themselves: off the database, and off a scoped one. */
export const invoiceTable = ledger.invoices;
export const paidLedger = ledger.$scope({
  invoices: ({ total }) => total.is("0"),
});
export const paidInvoices = paidLedger.invoices;

/** Rows of the table whose foreign key holds the branded value. */
export const loadInvoices = () => ledger.invoices({ limit: 3 }).execute();
export const awaitInvoices = async () =>
  await ledger.invoices({ orderBy: { id: "asc" }, limit: 3 });
export const firstInvoice = () =>
  ledger.invoices({ orderBy: { id: "asc" } }).first();
export const invoiceKeys = ledger.invoices(({ id, accountId }) => ({
  id,
  accountId,
}));
export const dashboard = () =>
  ledger.$batch((batch) => ({
    accounts: batch.accounts.count(),
    latest: batch.invoices({ orderBy: { id: "desc" }, limit: 3 }),
    first: batch.invoices(({ id, accountId }) => ({ id, accountId })).first(),
  }));
export const paidKeys = paidLedger.invoices(({ id, account }) => ({
  id,
  owner: account.email,
}));

/**
 * A JSON path and a raw SQL fragment as fields: of a query, a reusable shape,
 * `returning()` and a prepared query; `sql<boolean>` as a condition.
 */
export const invoiceSources = ledger.invoices(({ id, note }) => ({
  id,
  source: note.path("source"),
  lines: note.path("lines"),
}));
export const invoiceLabels = ledger.invoices(
  ({ id, body }) => ({ id, label: sql<string>`upper(${body})` }),
  { where: ({ body }) => sql<boolean>`${body} <> ''` },
);
export const invoiceCard = ledger.invoices.shape(
  ({ id, accountId, note, body }) => ({
    id,
    accountId,
    source: note.path("source"),
    label: sql<string>`upper(${body})`,
  }),
);
export type InvoiceCard = InferShape<typeof invoiceCard>;
export const loadInvoiceCards = () => ledger.invoices(invoiceCard).execute();
export const settle = (id: number) =>
  ledger.invoices
    .byId(id)
    .update({ total: "0" })
    .returning(({ id, accountId, note }) => ({
      id,
      accountId,
      source: note.path("source"),
    }));
export const bill = (accountId: Account["id"]) =>
  ledger.invoices.insert({ accountId, total: "1", body: "new" }).returning();
export const cardsOfAccount = prepare({ id: int }, ({ id }) =>
  ledger.invoices(invoiceCard, { where: (invoice) => invoice.id.is(id) }),
);

/** A declared search: rows ranked by the words of a question. */
export const searchInvoices = (question: string) =>
  ledger.invoices.search({ about: question, limit: 5 });
export const searchCards = (question: string) =>
  ledger.invoices.search(invoiceCard, { about: question, limit: 5 });

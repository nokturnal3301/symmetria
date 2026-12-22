/**
 * A consumer of the emitted declarations of declarations.ts: what another
 * package of a monorepo sees. The packed-package test compiles it against the
 * `.d.ts` file (not the source), so the types below are what the declaration
 * output really carries.
 */
import type { Branded, Decimal, InferShape } from "symmetria";
import {
  awaitInvoices,
  bill,
  cardsOfAccount,
  createPost,
  dashboard,
  db,
  drafts,
  everyTeam,
  findUser,
  firstInvoice,
  firstPost,
  invoiceCard,
  invoiceKeys,
  invoiceLabels,
  invoiceSources,
  invoiceTable,
  keyedBooks,
  ledger,
  loadFeed,
  loadInvoiceCards,
  loadInvoices,
  newUsers,
  paidInvoices,
  paidKeys,
  postCard,
  postsByAuthor,
  postsTable,
  publishedPosts,
  recentDrafts,
  renameUser,
  searchCards,
  searchInvoices,
  settle,
  stats,
  unpublish,
  userByEmail,
  userCard,
  type Account,
  type Invoice,
  type InvoiceCard,
  type PostCard,
  type PostPage,
  type User,
} from "./declarations";

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <
    Value,
  >() => Value extends Right ? 1 : 2
    ? true
    : false;
declare const expect: <Check extends true>() => Check;

type Card = {
  id: string;
  title: string;
  authorId: number;
  reach: bigint;
  cost: `${number}` | "NaN" | "Infinity" | "-Infinity" | null;
  author: {
    id: number;
    name: string;
    teamId: number | null;
    team: string | null;
    posts: number;
    views: `${number}` | "NaN" | "Infinity" | "-Infinity" | null;
  } | null;
  tags: { label: string }[];
};

expect<Equal<PostCard, Card>>();
expect<Equal<InferShape<typeof postCard>, Card>>();
expect<Equal<Awaited<ReturnType<typeof loadFeed>>, Card[]>>();
expect<Equal<Awaited<ReturnType<typeof postsByAuthor>>, Card[]>>();
expect<
  Equal<
    Awaited<ReturnType<typeof firstPost>>,
    { id: string; title: string } | null
  >
>();
expect<
  Equal<Awaited<ReturnType<typeof createPost>>, { id: string; title: string }>
>();
expect<
  Equal<
    Awaited<ReturnType<typeof stats>>,
    { posts: number; views: Card["cost"] }
  >
>();
expect<Equal<Awaited<ReturnType<typeof findUser>>, User | null>>();
expect<Equal<Awaited<ReturnType<typeof userByEmail>>, User[]>>();
expect<
  Equal<Awaited<typeof drafts>, { id: string; title: string; by: string }[]>
>();
expect<Equal<Awaited<typeof everyTeam>, { id: number; name: string }[]>>();
expect<Equal<Awaited<typeof keyedBooks>, { title: string; by: string }[]>>();

// The database, a shape and a query from the declarations are still usable.
export const again = db.users(userCard, { where: { role: "admin" }, limit: 5 });
expect<Equal<Awaited<typeof again>, NonNullable<Card["author"]>[]>>();
export const narrowed = drafts({ where: ({ title }) => title.is("Hello") });
expect<
  Equal<Awaited<typeof narrowed>, { id: string; title: string; by: string }[]>
>();
// @ts-expect-error the declarations keep the column types
db.posts({ where: { views: "many" } });

// A relation returned by its bare name is the related row, or its rows.
expect<
  Equal<
    PostPage,
    {
      title: string;
      author: User | null;
      tags: { id: number; label: string }[];
    }
  >
>();
expect<
  Equal<
    Awaited<typeof recentDrafts>,
    {
      id: string;
      title: string;
      editor: User | null;
      shout: string;
      reminder: string | null;
    }[]
  >
>();
expect<
  Equal<
    Awaited<ReturnType<typeof newUsers>>,
    { id: number; name: string; createdAt: Date }[]
  >
>();
expect<Equal<Awaited<ReturnType<typeof unpublish>>, { id: string }[]>>();
expect<
  Equal<
    Awaited<ReturnType<typeof renameUser>>,
    { id: number; settings: User["settings"] }[]
  >
>();
expect<Equal<Awaited<typeof publishedPosts>[number]["dueOn"], string | null>>();
// A query from the declarations still takes the same spellings.
export const dueSoon = recentDrafts({
  where: ({ dueOn, published }) => [dueOn.below("2030-01-01"), published],
});
expect<Equal<Awaited<typeof dueSoon>, Awaited<typeof recentDrafts>>>();
// @ts-expect-error the declarations keep what a String method works on
db.posts({ where: ({ views }) => views.startsWith("1") });

// A table taken off the database is the table: it reads, and it keeps its
// column types.
export const viaTable = postsTable(postCard, { limit: 1 });
expect<Equal<Awaited<typeof viaTable>, Card[]>>();
export const postViaTable = postsTable.find(
  "00000000-0000-4000-8000-000000000000",
);
expect<
  Equal<
    Awaited<typeof postViaTable>,
    Awaited<typeof publishedPosts>[number] | null
  >
>();
// @ts-expect-error the table from the declarations keeps the column types
postsTable.insert({ authorId: 1, title: 2, slug: "s" });

// A branded key, and the foreign key that holds its value.
type AccountId = Branded<string, "AccountId">;
type InvoiceRow = {
  id: number;
  accountId: AccountId;
  total: Decimal;
  note: { source?: string; lines: number } | null;
  body: string;
};
type InvoiceKeys = { id: number; accountId: AccountId };
declare const accountId: AccountId;

expect<Equal<Account, { id: AccountId; email: string }>>();
expect<Equal<Invoice, InvoiceRow>>();
expect<Equal<Awaited<ReturnType<typeof loadInvoices>>, InvoiceRow[]>>();
expect<Equal<Awaited<ReturnType<typeof awaitInvoices>>, InvoiceRow[]>>();
expect<Equal<Awaited<ReturnType<typeof firstInvoice>>, InvoiceRow | null>>();
expect<Equal<Awaited<typeof invoiceKeys>, InvoiceKeys[]>>();
expect<
  Equal<
    Awaited<ReturnType<typeof dashboard>>,
    { accounts: number; latest: InvoiceRow[]; first: InvoiceKeys | null }
  >
>();
expect<Equal<Awaited<ReturnType<typeof bill>>, InvoiceRow>>();
// @ts-expect-error text that is not an account's key is no key of one
bill("00000000-0000-4000-8000-000000000000");
// @ts-expect-error nor for the table itself
ledger.invoices.insert({ accountId: "plain", total: "1", body: "new" });
void ledger.invoices.insert({ accountId, total: "1", body: "new" });

// Tables by themselves, off the database and off a scoped one.
export const invoiceViaTable = invoiceTable.get(1);
expect<Equal<Awaited<typeof invoiceViaTable>, InvoiceRow>>();
export const ownersViaTable = invoiceTable(
  ({ id, account }) => ({ id, owner: account.email }),
  { where: { accountId } },
);
expect<
  Equal<Awaited<typeof ownersViaTable>, { id: number; owner: string }[]>
>();
export const paidViaTable = paidInvoices.find(1);
expect<Equal<Awaited<typeof paidViaTable>, InvoiceRow | null>>();
expect<Equal<Awaited<typeof paidKeys>, { id: number; owner: string }[]>>();
// @ts-expect-error the table keeps what a key is
invoiceTable.get("one");

// A JSON path and a raw SQL fragment as fields.
type CardRow = {
  id: number;
  accountId: AccountId;
  source: string | null;
  label: string;
};

expect<
  Equal<
    Awaited<typeof invoiceSources>,
    { id: number; source: string | null; lines: number | null }[]
  >
>();
expect<Equal<Awaited<typeof invoiceLabels>, { id: number; label: string }[]>>();
expect<Equal<InvoiceCard, CardRow>>();
expect<Equal<InferShape<typeof invoiceCard>, CardRow>>();
expect<Equal<Awaited<ReturnType<typeof loadInvoiceCards>>, CardRow[]>>();
expect<
  Equal<
    Awaited<ReturnType<typeof settle>>,
    { id: number; accountId: AccountId; source: string | null }[]
  >
>();
expect<Equal<Awaited<ReturnType<typeof cardsOfAccount>>, CardRow[]>>();
// The fields of a query from the declarations are still columns to filter by.
export const darkSources = invoiceSources({
  where: ({ note }) => note.path("source").is("import"),
});
expect<Equal<Awaited<typeof darkSources>, Awaited<typeof invoiceSources>>>();
// @ts-expect-error the declarations keep the JSON column's keys
ledger.invoices({ where: ({ note }) => note.path("missing").is("x") });

// A declared search returns the rows, best first.
expect<Equal<Awaited<ReturnType<typeof searchInvoices>>[number], InvoiceRow>>();
expect<Equal<Awaited<ReturnType<typeof searchCards>>[number], CardRow>>();
// @ts-expect-error the declarations keep the names of the declared searches
ledger.invoices.search({ around: "words", limit: 5 });

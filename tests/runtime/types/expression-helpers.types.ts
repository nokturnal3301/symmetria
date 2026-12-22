import {
  schema,
  table,
  many,
  maybe,
  int,
  text,
  varchar,
  uuid,
  bool,
  numeric,
  oneOf,
  interval,
  tsvector,
  customType,
  jsonb,
  date,
  timestamp,
  timestamptz,
  dateTrunc,
  coalesce,
  now,
  today,
  and,
  or,
  not,
  when,
  prepare,
  sql,
  type Infer,
} from "../../../packages/runtime/src";

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;

type Settings = {
  theme: "dark" | "light";
  notifications: { email: boolean; sms?: boolean };
  tags: string[];
  note: string | null;
};

const db = schema({
  users: {
    id: int.auto,
    name: text,
    settings: jsonb<Settings>(),
    draft: jsonb<{ step: number }>().nullable,
    createdAt: timestamptz,
    seenAt: timestamp.nullable,
    born: date,
  },
});

// dateTrunc() reads a Date, nullable when its input is; a date becomes a timestamptz.
const buckets = db.users(
  (user, { dateTrunc, count }) => ({
    month: dateTrunc("month", user.createdAt, { timeZone: "Europe/Berlin" }),
    seen: dateTrunc("day", user.seenAt),
    year: dateTrunc("year", user.born),
    users: count(),
  }),
  {
    where: (user, { dateTrunc }) =>
      dateTrunc("day", user.createdAt).atLeast(new Date()),
    groupBy: (user, { dateTrunc }) => [
      dateTrunc("month", user.createdAt, { timeZone: "Europe/Berlin" }),
      dateTrunc("day", user.seenAt),
      dateTrunc("year", user.born),
    ],
    orderBy: (user) => dateTrunc("month", user.createdAt).descending,
  },
);
type Buckets = Expect<
  Equal<
    Awaited<typeof buckets>,
    { month: Date; seen: Date | null; year: Date; users: number }[]
  >
>;
const raw = db.users(() => ({
  hour: dateTrunc("hour", sql.of(timestamptz.nullable)`now()`),
}));
type Raw = Expect<Equal<Awaited<typeof raw>, { hour: Date | null }[]>>;

db.users((user) => {
  // @ts-expect-error not a PostgreSQL date_trunc unit
  dateTrunc("fortnight", user.createdAt);
  // @ts-expect-error numbers are not dates
  dateTrunc("day", user.id);
  // @ts-expect-error JSON is not a date
  dateTrunc("day", user.settings);
  // @ts-expect-error the zone is a name
  dateTrunc("day", user.createdAt, { timeZone: 2 });
  // @ts-expect-error unknown option
  dateTrunc("day", user.createdAt, { zone: "UTC" });

  return { id: user.id };
});
db.users.update({ name: "Ada" }).returning((user, { dateTrunc }) => ({
  day: dateTrunc("day", user.createdAt),
}));

// set() is typed from the column's JSON type: keys, paths and their values.
const updated = db.users
  .update(({ settings, draft, name }) => ({
    settings: settings
      .set("theme", "dark")
      .set(["notifications", "email"], true)
      .set(["notifications", "sms"], false)
      .set(["tags", 0], name)
      .set("tags", ["a", "b"])
      .set("note", null),
    draft: draft.set("step", 2),
  }))
  .where(({ id }) => id.is(1))
  .returning(({ settings, draft }) => ({ settings, draft }));
type Updated = Expect<
  Equal<
    Awaited<typeof updated>,
    { settings: Settings; draft: { step: number } | null }[]
  >
>;
const preview = db.users((user) => ({
  settings: user.settings.set("theme", "light"),
}));
type Preview = Expect<Equal<Awaited<typeof preview>, { settings: Settings }[]>>;
prepare({ id: int, note: text }, (parameters) =>
  db.users
    .update(({ settings }) => ({
      settings: settings.set("note", parameters.note),
    }))
    .where(({ id }) => id.is(parameters.id)),
);

db.users.update(({ settings, draft, name, id }) => {
  // @ts-expect-error unknown key
  settings.set("colour", "dark");
  // @ts-expect-error not a theme
  settings.set("theme", "blue");
  // @ts-expect-error the key holds a string
  settings.set("theme", 1);
  // @ts-expect-error theme is never null
  settings.set("theme", null);
  // @ts-expect-error unknown nested key
  settings.set(["notifications", "push"], true);
  // @ts-expect-error the path holds a boolean
  settings.set(["notifications", "email"], "yes");
  // @ts-expect-error a number column is not a string
  settings.set("note", id);
  // @ts-expect-error an empty path names no key
  settings.set([], "dark");
  // @ts-expect-error text has no keys
  name.set("theme", "dark");
  // @ts-expect-error numbers have no keys
  id.set("theme", "dark");

  return { draft: draft.set("step", 3) };
});

// The snippets of the reference.
const documented = schema({
  users: {
    id: int.auto,
    settings: jsonb<{
      theme: "dark" | "light";
      notifications: { email: boolean };
    }>(),
    draft: jsonb<{ step: number }>().nullable,
  },
});
documented.users
  .update(({ settings }) => ({
    settings: settings
      .set("theme", "dark")
      .set(["notifications", "email"], true),
  }))
  .where((user) => user.id.is(1));
documented.users
  .update(({ draft }) => ({
    draft: coalesce(draft, { step: 0 }).set("step", 1),
  }))
  .all();

// Text columns speak String; now() and today(); a boolean column as a condition.
const authors = table({ id: int.auto, name: text, notes: many });
const library = schema({
  authors,
  notes: table({
    id: int.auto,
    title: text,
    body: text.nullable,
    code: varchar(20).nullable,
    slug: text.brand("Slug"),
    prefixed: customType<`n_${string}`>("text", {
      encode: (value) => value,
      decode: (value) => String(value) as `n_${string}`,
    }),
    tags: text.array,
    kind: oneOf("memo", "todo").default("memo"),
    key: uuid.v4,
    price: numeric(8, 2),
    words: tsvector.nullable,
    pinned: bool.default(false),
    hidden: bool.nullable,
    author: maybe(authors.notes),
    meta: jsonb<{ source?: string; done?: boolean; size?: number }>().default(
      {},
    ),
    dueOn: date.nullable,
    createdAt: timestamptz.now,
    seenAt: timestamp.nullable,
    span: interval.nullable,
  }),
});

// The String methods return text, NULL where the text or an argument may be.
const texts = library.notes(
  ({ title, body, code, slug, prefixed, meta }) => ({
    lower: title.toLowerCase(),
    upper: body.toUpperCase(),
    trimmed: code.trim(),
    start: slug.trimStart(),
    end: prefixed.trimEnd(),
    joined: title.concat(" ", slug, " ", prefixed),
    nullable: title.concat(" [", body, "]"),
    none: title.concat(),
    replaced: title.replaceAll("a", "b"),
    replacedBy: title.replaceAll(code, "b"),
    chained: body.trim().toLowerCase().concat("!").replaceAll("!", "?"),
    json: meta.path("source").toUpperCase(),
    raw: sql<string>`'x'`.toLowerCase(),
    typed: sql.of(text.nullable)`NULL`.trim(),
  }),
  {
    where: ({ title, body, code, slug, meta }) => [
      title.startsWith("a"),
      body.endsWith(title),
      code.includes("x", { ignoreCase: true }),
      slug.startsWith(body.trim(), {}),
      meta.path("source").includes("git"),
      title.toLowerCase().is("a"),
      title.toUpperCase().in(["A", "B"]),
      body.trim().isNot(null),
    ],
    orderBy: ({ title, body }) => [
      title.toLowerCase().asc,
      body.trim().descending.nullsLast,
    ],
  },
);
type Texts = Expect<
  Equal<
    Awaited<typeof texts>,
    {
      lower: string;
      upper: string | null;
      trimmed: string | null;
      start: string;
      end: string;
      joined: string;
      nullable: string | null;
      none: string;
      replaced: string;
      replacedBy: string | null;
      chained: string | null;
      json: string | null;
      raw: string;
      typed: string | null;
    }[]
  >
>;
// A prepared text parameter is an argument; an update takes a text expression.
prepare({ q: text, part: text.nullable }, ({ q, part }) =>
  library.notes(({ title }) => ({ title: title.concat(q, part) }), {
    where: ({ title, body }) => [
      title.startsWith(q),
      body.includes(part, { ignoreCase: true }),
    ],
  }),
);
library.notes
  .update(({ title, body }) => ({
    title: title.trim().toLowerCase(),
    body: body.replaceAll("\n", " "),
  }))
  .where(({ title }) => title.endsWith(" "))
  .returning(({ title }) => ({ title: title.toUpperCase() }));

library.notes(({ kind, key, price, words, tags, id, meta, title, dueOn }) => {
  // @ts-expect-error an enum compares whole labels
  kind.startsWith("me");
  // @ts-expect-error an enum is not text
  kind.toLowerCase();
  // @ts-expect-error a decimal is not text
  price.includes(".");
  // @ts-expect-error a decimal is not text
  price.trim();
  // @ts-expect-error a tsvector is not text
  words.toLowerCase();
  // @ts-expect-error an array is not text
  tags.concat("x");
  // @ts-expect-error a number is not text
  id.replaceAll("1", "2");
  // @ts-expect-error a JSON object is not text
  meta.toUpperCase();
  // @ts-expect-error a JSON number is not text
  meta.path("size").endsWith("0");
  // @ts-expect-error contains() compares arrays and JSON: text has includes()
  title.contains("x");
  // @ts-expect-error the argument is text
  title.startsWith(1);
  // @ts-expect-error the argument is text or a text expression
  title.includes(id);
  // @ts-expect-error JavaScript's start position is not taken
  title.endsWith("x", 3);
  // @ts-expect-error the option is ignoreCase
  title.includes("x", { ignorecase: true });
  // @ts-expect-error parts are text
  title.concat(1);
  // @ts-expect-error a RegExp is not taken
  title.replaceAll(/a/g, "b");
  // @ts-expect-error a raw template says its type: sql<string>
  sql`'x'`.toLowerCase();

  // An array of text and a JSON value keep contains().
  tags.contains(["a"]);
  meta.contains({ source: "git" });
  // A uuid and a date are typed as strings, so these compile; the query
  // builder refuses them ("is a text method, and … is uuid").
  key.toLowerCase();
  dueOn.trim();

  return { id };
});

// now() is a timestamptz and today() a date; an interval moves both, and a timestamp.
const times = library.notes(
  ({ id, createdAt, seenAt, span }, { now, today }) => ({
    id,
    at: now(),
    on: today(),
    soon: today().plus("7 days").minus("1 day"),
    ago: now().minus("1 hour"),
    later: createdAt.plus("1 day"),
    seen: seenAt.minus("90 minutes"),
    moved: createdAt.plus(span),
  }),
  {
    where: ({ dueOn, createdAt, seenAt }) => [
      dueOn.below(today()),
      dueOn.atMost(today().plus("1 month")),
      dueOn.between(today(), today().plus("7 days")),
      createdAt.above(now().minus("7 days")),
      seenAt.plus("1 day").atLeast(now()),
      createdAt.is(now()),
    ],
    orderBy: ({ createdAt }) => createdAt.minus("1 day").desc,
  },
);
type Times = Expect<
  Equal<
    Awaited<typeof times>,
    {
      id: number;
      at: Date;
      on: string;
      soon: string;
      ago: Date;
      later: Date;
      seen: Date | null;
      moved: Date | null;
    }[]
  >
>;
library.notes
  .update({ seenAt: now(), dueOn: today().plus("2 days") })
  .where(({ id }) => id.is(1))
  .returning(({ seenAt }, { now }) => ({ seenAt, at: now() }));
library.notes.insert({
  title: "t",
  slug: "s" as never,
  prefixed: "n_1",
  tags: [],
  price: "1.00",
  createdAt: now(),
  dueOn: today(),
});
prepare({ span: interval }, ({ span }) =>
  library.notes(({ id }) => ({ id }), {
    where: ({ createdAt }) => createdAt.above(now().minus(span)),
  }),
);
// A date column moves by an interval and stays a date, read as text.
const dates = library.notes(
  ({ id, dueOn, span }) => ({
    id,
    due: dueOn,
    later: dueOn.plus("1 month"),
    earlier: dueOn.minus(span),
  }),
  {
    where: ({ dueOn }) => [
      dueOn.below(today().plus("7 days")),
      dueOn.plus("1 day").atLeast(today()),
      dueOn.minus("1 week").is("2026-01-01"),
    ],
    orderBy: ({ dueOn }) => dueOn.plus("1 day").asc,
  },
);
type Dates = Expect<
  Equal<
    Awaited<typeof dates>,
    {
      id: number;
      due: string | null;
      later: string | null;
      earlier: string | null;
    }[]
  >
>;
library.notes.update(({ dueOn }) => ({ dueOn: dueOn.plus("1 month") })).all();
prepare({ day: date, days: interval }, ({ day, days }) =>
  library.notes(({ id }) => ({ id }), {
    where: ({ dueOn }) => dueOn.above(day.minus(days)),
  }),
);
// The row a date column reads and writes is still text.
type DueOn = Expect<Equal<Infer<typeof library.notes>["dueOn"], string | null>>;
library.notes(({ id, createdAt, dueOn, title, key }) => {
  // @ts-expect-error an interval is text such as "7 days", not a number
  now().minus(7);
  // @ts-expect-error nor a Date
  createdAt.plus(new Date());
  // @ts-expect-error a timestamp is not multiplied
  createdAt.multiply(2);
  // @ts-expect-error text is not moved by an interval
  title.plus("7 days");
  // @ts-expect-error a timestamp compares with a timestamp, not with today()
  createdAt.above(today());
  // @ts-expect-error a date compares with a date, not with now()
  dueOn.below(now());
  // @ts-expect-error a date moves by an interval, not by a number of days
  dueOn.plus(7);
  // @ts-expect-error a date is not multiplied
  dueOn.multiply(2);
  // @ts-expect-error an inet or uuid is text to the types, but no date
  key.plus("7 days");

  return { id };
});

// A boolean column or expression is a condition wherever one is expected.
library.notes(({ id }) => ({ id }), {
  where: ({ pinned, hidden, meta, author }) => [
    pinned,
    not(hidden),
    and(pinned, or(hidden, not(pinned))),
    when("x" as string | null, () => hidden),
    pinned.is(true).and(hidden).or(not(pinned)),
    meta.path("done"),
    coalesce(hidden, false),
    author.notes.exists(),
    sql<boolean>`true`,
    sql.of(bool)`true`,
  ],
  having: ({ pinned }, { maximum }) => maximum(pinned),
  groupBy: ({ id }) => [id],
});
library.notes(({ id }) => ({ id }), { where: ({ pinned }) => pinned });
library.notes(({ id }) => ({ id }), { where: ({ hidden }) => not(hidden) });
library.authors(({ id }) => ({ id }), {
  where: ({ notes }) => [
    notes.some(({ pinned }) => pinned),
    notes.none(({ hidden }) => [hidden]),
    notes.every(({ pinned }) => not(pinned)),
  ],
});
library.authors(({ name }, { innerJoin, leftJoin }) => {
  const pinned = innerJoin(library.notes.as("pinned"), ({ pinned }) => pinned);
  const hidden = leftJoin(library.notes.as("hidden"), ({ hidden }) => [hidden]);

  return { name, pinned: pinned.title, hidden: hidden.title };
});
prepare({ only: bool }, ({ only }) =>
  library.notes(({ id }) => ({ id }), {
    where: ({ pinned }) => or(not(only), pinned),
  }),
);
// A write takes one alone, in a list, in and(), or() and not().
library.notes.update({ code: null }).where(({ pinned }) => [pinned]);
library.notes.update({ code: null }).where(({ pinned }) => pinned);
library.notes.update({ code: null }, { where: ({ hidden }) => hidden });
library.notes.delete({ where: ({ pinned }) => pinned });
library.notes.delete().where(({ meta }) => meta.path("done"));
library.notes.delete({ where: ({ hidden }) => not(hidden) });
library.notes.delete({ where: ({ pinned, hidden }) => or(hidden, pinned) });
library.notes.byId(1).update({ code: null }, { where: ({ pinned }) => pinned });
library.notes.byId(1).delete({ where: ({ pinned }) => pinned });
library.notes
  .insert({
    title: "t",
    tags: [],
    slug: "s" as never,
    prefixed: "n_1",
    price: "1",
  })
  .onConflict("id")
  .doUpdate({ title: "u" }, { where: (note) => note.pinned });
library.notes
  .insert({
    title: "t",
    tags: [],
    slug: "s" as never,
    prefixed: "n_1",
    price: "1",
  })
  .onConflict("id")
  .doUpdate(
    { title: "u" },
    { where: (note, excluded) => [note.pinned, excluded.hidden] },
  );
// So do a $scope() and a condition relation.
library.$scope({ notes: ({ pinned }) => pinned });
library.$scope({ notes: ({ hidden }) => not(hidden) });
const flags = table({
  id: int.auto,
  on: bool,
  shown: bool.nullable,
  label: text,
});
table({ id: int.auto, name: text }).relations((_shelf, { to }) => ({
  on: to(flags).many((flag) => flag.on),
  shown: to(() => flags).one((flag) => flag.shown),
}));
// @ts-expect-error text is not a condition
library.notes.delete({ where: ({ title }) => title });
// @ts-expect-error a number is not a condition
library.notes.update({ code: null }).where(({ id }) => id);
// @ts-expect-error an enum is not a condition
library.$scope({ notes: ({ kind }) => kind });
table({ id: int.auto, name: text }).relations((_shelf, { to }) => ({
  // @ts-expect-error text is not a condition
  labelled: to(flags).many((flag) => flag.label),
}));

library.notes(({ id }) => ({ id }), {
  // @ts-expect-error text is not a condition
  where: ({ title }) => title,
});
library.notes(({ id }) => ({ id }), {
  // @ts-expect-error a number is not a condition
  where: ({ id }) => [id],
});
library.notes(({ id }) => ({ id }), {
  // @ts-expect-error an enum is not a condition
  where: ({ kind }) => not(kind),
});
library.notes(({ id }) => ({ id }), {
  // @ts-expect-error a JSON object is not a condition
  where: ({ meta }) => and(meta),
});
library.notes(({ id }) => ({ id }), {
  // @ts-expect-error a template without a type is not a condition: sql<boolean>
  where: () => sql`true`,
});
library.notes(({ id }) => ({ id }), {
  // @ts-expect-error nor one of another type
  where: () => [sql<number>`1`],
});
library.authors(({ id }) => ({ id }), {
  // @ts-expect-error a quantifier takes a condition
  where: ({ notes }) => notes.some(({ title }) => title),
});

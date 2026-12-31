import { expect, test } from "bun:test";
import {
  schema,
  table,
  int,
  bool,
  index,
  varchar,
} from "../../../packages/runtime/src";
import { advisePlan } from "../../../packages/kit/src";
import { renderSchemaBrowser } from "../../../packages/kit/src/graph/html";

test("the advisor respects existing keys and separates a scan's filter from sort keys", () => {
  const events = table({ id: int, ownerId: int, archived: bool });
  const scan = {
    "Node Type": "Seq Scan",
    "Relation Name": "events",
    Alias: "e",
    Filter: "((e.owner_id = $1) AND (NOT e.archived))",
    "Actual Rows": 3,
    "Actual Loops": 20,
    "Rows Removed by Filter": 4997,
  };
  const plan = [
    { Plan: { "Node Type": "Sort", "Sort Key": ["e.id DESC"], Plans: [scan] } },
  ];
  const declared = schema({ events }).$snapshot();
  expect(advisePlan(plan, declared)).toEqual([
    {
      table: "events",
      keys: ['"owner_id"', '"archived"', '"id" DESC'],
      expression: "index(row.ownerId, row.archived, row.id.descending)",
      scanned: 100000,
      passed: 60,
      loops: 20,
      sorted: true,
    },
  ]);
  const indexed = schema({
    events: events.indexes((e) => ({
      latest: index(e.archived, e.ownerId, e.id),
    })),
  });
  expect(advisePlan(plan, indexed.$snapshot())).toEqual([]);
  for (const Filter of [
    "(id = 2)",
    "((owner_id = 1) OR archived)",
    "(owner_id = id)",
    "(lower(title) = 'x'::text)",
    "(title = 'a AND archived AND b'::text)",
  ]) {
    expect(advisePlan([{ Plan: { ...scan, Filter } }], declared)).toEqual([]);
  }
  expect(() => advisePlan({ Plan: false })).toThrow("EXPLAIN");
});

test("the advisor reads a varchar column as PostgreSQL prints it in a comparison", () => {
  // `(slug)::text = 'x5'::text` is the column as it is stored, and a btree on
  // it serves the filter. Before, the cast hid the column and no index was
  // advised for the most common filter on a varchar column.
  const docs = table({
    id: int.auto,
    slug: varchar(40),
    owner: int,
    tags: varchar(20).array.nullable,
  });
  const scan = (Filter: string, Alias = "docs") => [
    {
      Plan: {
        "Node Type": "Seq Scan",
        "Relation Name": "docs",
        Alias,
        Filter,
        "Actual Rows": 0,
        "Actual Loops": 1,
        "Rows Removed by Filter": 50000,
      },
    },
  ];
  const declared = schema({ docs }).$snapshot();
  const advised = (Filter: string, Alias?: string) =>
    advisePlan(scan(Filter, Alias), declared).map(({ keys }) => keys);

  expect(advised("((slug)::text = 'x5'::text)")).toEqual([['"slug"']]);
  expect(advised("((d.slug)::text = $1)", "d")).toEqual([['"slug"']]);
  expect(
    advised("(((slug)::text = 'x5'::text) AND (owner = 7))").map((keys) =>
      keys.toSorted(),
    ),
  ).toEqual([['"owner"', '"slug"']]);
  expect(
    advisePlan(
      scan("((slug)::text = 'x5'::text)"),
      schema({
        docs: docs.indexes((d) => ({ slug: index(d.slug) })),
      }).$snapshot(),
    ),
  ).toEqual([]);
  // Of another type the same text is a conversion no index on the column
  // serves; so is any other cast, and a column of a plan without a schema.
  expect(advised("((owner)::text = '7'::text)")).toEqual([]);
  expect(advised("((slug)::citext = 'x5'::citext)")).toEqual([]);
  // An array of them printed as text is a cast written by hand.
  expect(advised("((tags)::text = '{a}'::text)")).toEqual([]);
  expect(advisePlan(scan("((slug)::text = 'x5'::text)"))).toEqual([]);
});

test("offline diagrams treat database identifiers as text", () => {
  const html = renderSchemaBrowser({
    tables: [
      { name: "</h2><script>alert(1)</script>", columns: [], junction: false },
    ],
    edges: [],
  });
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).not.toContain("<script>alert");
});

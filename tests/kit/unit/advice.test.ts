import { expect, test } from "bun:test";
import { schema, table, int, bool, index } from "../../../packages/runtime/src";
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

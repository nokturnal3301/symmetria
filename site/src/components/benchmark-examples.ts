import { readFileSync } from "node:fs";
import type { summary } from "../../../benchmarks/report/summary.json";
import { compileQuery } from "../../bundle/compile-query";
import { snippet } from "./snippet";

// Reuse the benchmark's table declarations without loading a driver or opening
// a connection. The playground compiler turns each example into its SQL.
const adapter = readFileSync(
  new URL("../../../benchmarks/src/adapters/symmetria.ts", import.meta.url),
  "utf8",
);
const declarations = adapter.match(
  /const users = table\([^]*?export const appSchema = schema\([^]*?\);/,
)?.[0];
if (!declarations) throw new Error("Cannot find the benchmark schema");
const schema = `import { schema, table, junction, int, text, bigint, timestamptz } from "symmetria";
${declarations}
const db = appSchema;
`;

// Put the difference between cursor and offset reads in the first few lines.
const nested = (pagination: string) => `const page = db.users({
  ${pagination}
  orderBy: ({ id }) => id.ascending,
  limit: 50,
});

const query = page(({ id, name, posts }) => ({
  id,
  name,
  posts: posts(
    ({ title, views, tags }) => ({
      title,
      views,
      tags: tags(({ label }) => ({ label })),
    }),
    {
      orderBy: ({ createdAt, id }) => [
        createdAt.descending,
        id.descending,
      ],
      limit: 3,
    },
  ),
}));`;

const examples = {
  nestedKeyset: nested("where: ({ id }) => id.above(1900),"),
  nestedFirst: nested("offset: 0,"),
  nestedMiddle: nested("offset: 1000,"),
  nestedDeep: nested("offset: 1900,"),
  buildNested: nested("offset: 1900,"),
  pointLookup: `const query = db.users.byId(1591);`,
  listJoin: `const query = db.posts(
  ({ id, title, author }) => ({
    id,
    title,
    author: author.name,
  }),
  {
    where: ({ state }) => state.is("published"),
    orderBy: ({ createdAt, id }) => [
      createdAt.descending,
      id.descending,
    ],
    limit: 20,
  },
);`,
  insertOne: `const query = db.posts
  .insert({
    slug: "bench-0-0-0",
    title: "Benchmark post",
    authorId: 930,
  })
  .returning(({ id }) => [id]);`,
  insertMany500: `// Sample inputs, prepared before timing starts.
const rows = Array.from({ length: 500 }, (_, i) => ({
  slug: \`bench-0-0-\${i}\`,
  title: "Benchmark post",
  authorId: i + 1,
}));

const query = db.posts.insert(rows);`,
  updateViews: `const query = db.posts
  .byId(26018)
  .update(({ views }) => ({ views: views.plus(1n) }))
  .returning(({ views }) => [views]);`,
} satisfies Record<keyof typeof summary, string>;

export function benchmarkExample(id: keyof typeof examples) {
  const code = examples[id];
  const run =
    id === "buildNested"
      ? "const { sql, parameters } = query.toSQL();"
      : id === "pointLookup"
        ? "const user = await query.maybeOne();"
        : "await query;";
  // maybeOne() is a terminal read. Its two-row limit detects a second match.
  const { sql, parameters } = compileQuery(
    schema +
      code +
      (id === "pointLookup" ? "\nexport default query({ limit: 2 });" : ""),
  );
  const batch = id === "insertMany500";
  return `<div data-example="${id}"${id === "nestedKeyset" ? "" : " hidden"}>
    <div data-view="ts">${snippet(`// ${id}.ts\n${code}\n\n${run}`, "ts")}</div>
    <div data-view="sql" hidden>
      ${snippet(sql, "sql", batch ? undefined : parameters, `bench-${id}-`)}
      ${batch ? `<p>PostgreSQL receives three arrays of 500 values: slugs ($1), titles ($2) and author IDs ($3).</p>` : ""}
    </div>
  </div>`;
}

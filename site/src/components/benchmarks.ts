import {
  environment,
  run,
  summary,
} from "../../../benchmarks/report/summary.json";
import { POOL_SIZE } from "../../../benchmarks/src/config";
import { escape } from "../playground/syntax";
import { benchmarkChart, type Measurement } from "./benchmark-chart";
import { benchmarkExample } from "./benchmark-examples";
import { icon } from "./icons";
import { snippet } from "./snippet";

const nested = "50 users, up to three posts per user and their tags";
const scenarios = {
  nestedKeyset: [
    "Nested read · cursor",
    `Start after user ID 1,900 and fetch ${nested}.`,
  ],
  nestedFirst: [
    "Nested read · first page",
    `The first page contains ${nested}.`,
  ],
  nestedMiddle: [
    "Nested read · skip 1,000",
    `Each read skips 1,000 users and returns the next ${nested}.`,
  ],
  nestedDeep: [
    "Nested read · skip 1,900",
    "Skip 1,900 users to get the same 50 users, posts and tags as the cursor read on this dataset.",
  ],
  pointLookup: [
    "Find one user",
    "Each lookup fetches one user by ID. Every library gets the same sequence of IDs.",
  ],
  listJoin: [
    "Posts with authors",
    "Each read returns the 20 most recent published posts and the author of each post.",
  ],
  insertOne: [
    "Insert one post",
    "Each insert creates one post and returns its new ID.",
  ],
  insertMany500: [
    "Insert 500 posts",
    "Each batch inserts 500 posts without returning the rows. The chart measures whole batches.",
  ],
  updateViews: [
    "Update a counter",
    "Each update increments a post’s view count in PostgreSQL and returns the new count.",
  ],
  buildNested: [
    "Build SQL",
    "Each build creates a nested query and compiles it to SQL without contacting PostgreSQL. Each sample averages 100 builds.",
  ],
} satisfies Record<keyof typeof summary, [string, string]>;

// The browser only needs the two series and the statement count. Escape
// labels here for both the first render and subsequent selections.
function measurements(id: keyof typeof summary): Measurement[] {
  return summary[id].map((row) => ({
    library: escape(row.library),
    name: escape(row.name.replace("direct LATERAL", "direct")),
    p50Ms: row.p50Ms,
    p50PassesMs: row.p50PassesMs,
    concurrentOps: row.concurrentOps,
    concurrentPasses: row.concurrentPasses,
    statements: row.statements,
  }));
}

export function benchmarks() {
  const initial = benchmarkChart(
    "nestedKeyset",
    measurements("nestedKeyset"),
    false,
  );
  const ids = Object.keys(scenarios) as (keyof typeof summary)[];
  const options = ids.map((id) => {
    const [title, description] = scenarios[id];
    const rows = measurements(id);
    return `<option value="${id}" data-description="${escape(description)}" data-rows="${escape(JSON.stringify(rows))}">${escape(title)}</option>`;
  });
  const html = `<figure class="benchmark" aria-labelledby="performance">
    <div class="bench-top">
      <div class="bench-controls">
        <label>${icon("aggregate")}<select aria-label="Benchmark scenario" disabled>${options.join("")}</select>${icon("down")}</label>
        <div role="group" aria-label="Measurement">
          <button aria-pressed="true" disabled>${icon("clock")}Time</button>
          <button aria-pressed="false" disabled title="Completed operations per second with ${POOL_SIZE} workers">${icon("performance")}Throughput</button>
        </div>
      </div>
      <div class="bench-highlight" aria-live="polite" aria-atomic="true">
        <div><span>Symmetria</span><strong>${initial.headline}</strong></div>
        <div class="bench-description">${scenarios.nestedKeyset[1]}</div>
      </div>
    </div>
    <div class="bench-examples">
      <div class="bench-views" role="group" aria-label="Symmetria example">
        <span>Symmetria example</span>
        <button data-language="ts" aria-controls="bench-code" aria-expanded="false" disabled>${icon("examples")}TypeScript ${icon("down")}</button>
        <button data-language="sql" aria-controls="bench-code" aria-expanded="false" disabled>${icon("database")}SQL ${icon("down")}</button>
        <a href="benchmarks/src/adapters/symmetria.ts">Source ${icon("external")}</a>
      </div>
      <div id="bench-code" hidden>${ids.map(benchmarkExample).join("")}</div>
    </div>
    <div class="bench-plot">${initial.plot}</div>
    <figcaption>
      <span>${icon("database")}${escape(environment.postgres.split(" (")[0]!)} · Bun ${escape(environment.bun)} · ${environment.passes} runs</span>
      <a href="benchmarks/report/README.md">Full report ${icon("external")}</a>
    </figcaption>
  </figure>
  <details>
    <summary>How to read and reproduce the results</summary>
    <p>Choose TypeScript or SQL to see a Symmetria example with sample inputs. Expand any bar to see all ${environment.passes} runs and the code for that library. The bar shows the middle result across the runs.</p>
    <ul>
      <li><strong>Time</strong> measures one operation at a time. In each run, half the samples finished within the time shown for that run.</li>
      <li><strong>Throughput</strong> counts how many operations ${POOL_SIZE} workers completed per second together. Each worker started a new operation as soon as the previous one finished.</li>
    </ul>
    <p>The benchmark checks that each library returns the same data. Database timings include building the query, running it on a warm database and decoding the result. The two Bun.SQL versions use different SQL only for nested reads. Differences elsewhere show how much identical queries can vary.</p>
    <p>Measured on ${escape(run.slice(0, 10))} using ${escape(environment.host)} / ${escape(environment.vm)}. To <a href="benchmarks/README.md#run">repeat the experiment</a>, install Docker Compose and run this from the repository root:</p>
    ${snippet("bun run --cwd benchmarks docker", "sh")}
  </details>`;
  return {
    html,
    body: `Compare typical time and throughput for Symmetria, Bun.SQL, Drizzle, Kysely and Prisma. ${Object.values(
      scenarios,
    )
      .map(([title]) => title)
      .join(" · ")}. Run the PostgreSQL benchmarks with Docker Compose.`,
  };
}

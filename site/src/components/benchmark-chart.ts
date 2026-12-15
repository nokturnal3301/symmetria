import { repo } from "../content";

export type Measurement = {
  library: string;
  name: string;
  p50Ms: number;
  p50PassesMs: number[];
  concurrentOps: number | null;
  concurrentPasses: number[];
  statements: number | null;
};

// Render the initial chart at build time and use the same scale and rounding
// when the reader switches workloads. A batch counts as one operation.
export function benchmarkChart(
  scenario: string,
  measurements: Measurement[],
  throughput: boolean,
) {
  const build = scenario === "buildNested";
  const batch = scenario === "insertMany500";
  const unit = throughput
    ? batch
      ? "batches/s"
      : "ops/s"
    : build
      ? "µs"
      : "ms";
  const format = (n: number) =>
    throughput
      ? Math.round(n).toLocaleString("en-US")
      : (build ? n * 1000 : n).toFixed(3);
  const value = (row: Measurement) =>
    throughput ? row.concurrentOps! : row.p50Ms;
  const ordered = measurements.toSorted(
    (a, b) => (value(a) - value(b)) * (throughput ? -1 : 1),
  );
  const max = Math.max(...ordered.map(value));
  const symmetria = ordered.find((row) => row.library === "symmetria")!;
  const rows = ordered.map((row) => {
    // Both Prisma strategies, raw SQL plans and Symmetria modes share adapters.
    const adapter = row.library.split("-")[0];
    const passes = throughput ? row.concurrentPasses : row.p50PassesMs;
    const sql = row.statements;
    const note =
      throughput || sql === null
        ? ""
        : `<span>SQL statements<b>${sql}</b></span>`;
    return `<details class="bench-row" data-library="${row.library}">
      <summary>
        <span class="bench-name">${row.name.replace(/ \((.+)\)$/, " <small>$1</small>")}</span>
        <span class="bench-track" aria-hidden="true"><i style="width:${(value(row) / max) * 100}%"></i></span>
        <span class="bench-value">${format(value(row))} <small>${unit}</small></span>
      </summary>
      <div class="bench-runs">${passes.map((pass, i) => `<span>Run ${i + 1}<b>${format(pass)} ${unit}</b></span>`).join("")}${note}
        <a href="${repo}/blob/main/benchmarks/src/adapters/${adapter}.ts" aria-label="View ${row.name} benchmark code">View code ↗</a>
      </div>
    </details>`;
  });
  const work = build ? "build" : batch ? "batch" : "operation";
  return {
    headline: `${format(value(symmetria))} <small>${unit}</small>`,
    plot: `<div class="bench-axis">
        ${throughput ? `${batch ? "Batches" : "Operations"} per second` : `Typical time per ${work}`}
        <span>${throughput ? "↑ Higher is better" : "↓ Lower is faster"}</span>
      </div>${rows.join("")}`,
  };
}

import {
  benchmarkChart,
  type Measurement,
} from "../components/benchmark-chart";

const chart = document.querySelector<HTMLElement>(".benchmark")!;
const scenario = chart.querySelector("select")!;
const time = chart.querySelector<HTMLButtonElement>(".bench-controls button")!;
const rate = chart.querySelector<HTMLButtonElement>(
  ".bench-controls button + button",
)!;
const description = chart.querySelector(".bench-description")!;
const headline = chart.querySelector("strong")!;
const plot = chart.querySelector(".bench-plot")!;
const code = document.getElementById("bench-code")!;
const views = chart.querySelectorAll<HTMLButtonElement>("[data-language]");

for (const button of views) {
  button.disabled = false;
  button.onclick = () => {
    code.hidden = button.getAttribute("aria-expanded") === "true";
    for (const view of views)
      view.setAttribute(
        "aria-expanded",
        String(!code.hidden && view === button),
      );
    for (const panel of code.querySelectorAll<HTMLElement>("[data-view]"))
      panel.hidden = panel.dataset.view !== button.dataset.language;
  };
}

function display(throughput: boolean) {
  const option = scenario.selectedOptions[0]!;
  const rows: Measurement[] = JSON.parse(option.dataset.rows!);
  rate.disabled = rows.some((row) => row.concurrentOps === null);
  throughput = throughput && !rate.disabled;
  time.setAttribute("aria-pressed", String(!throughput));
  rate.setAttribute("aria-pressed", String(throughput));
  const result = benchmarkChart(option.value, rows, throughput);
  description.textContent = option.dataset.description!;
  for (const example of code.querySelectorAll<HTMLElement>("[data-example]"))
    example.hidden = example.dataset.example !== option.value;
  headline.innerHTML = result.headline;
  const expanded = new Set(
    [...plot.querySelectorAll("details[open]")].map((row) =>
      row.getAttribute("data-library"),
    ),
  );
  plot.innerHTML = result.plot;
  for (const row of plot.querySelectorAll("details"))
    row.open = expanded.has(row.dataset.library!);
}

scenario.disabled = time.disabled = rate.disabled = false;
time.onclick = () => display(false);
rate.onclick = () => display(true);
scenario.onchange = () => display(rate.getAttribute("aria-pressed") === "true");
if (scenario.selectedIndex !== 0) display(false);

const paths = {
  arrow: "M4 12h16m-6-6 6 6-6 6",
  external: "M5 19 19 5M6 5h13v13",
  link: "m9 15 6-6m-4-3 2-2a5 5 0 0 1 7 7l-3 3m-10-4-3 3a5 5 0 0 0 7 7l2-2",
  down: "m6 9 6 6 6-6",
  left: "m15 6-6 6 6 6",
  right: "m9 6 6 6-6 6",
  join: "M14 12a6 6 0 1 1-12 0 6 6 0 1 1 12 0Zm8 0a6 6 0 1 1-12 0 6 6 0 1 1 12 0Z",
  nested: "M4 4v11q0 3 3 3h5M4 6h8m0-3h8v6h-8zm0 12h8v6h-8z",
  table:
    "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 10h18M9 10v10",
  aggregate: "M4 19v-7m7 7V4m7 15V8",
  benchmarks: "M3 3v18h18M8 17v-5m5 5V7m5 10v-8",
  insert:
    "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM7 12h10m-5-5v10",
  trace:
    "M6 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm16 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM6 7c9 0 3 10 12 10",
  index:
    "M12 5C9 3 5 3 2 4v15c3-1 7-1 10 1 3-2 7-2 10-1V4c-3-1-7-1-10 1Zm0 0v15",
  start: "m6 3 14 9-14 9z",
  "first-query": "m4 5 7 7-7 7m10 0h6",
  guide: "m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5",
  reference:
    "M9 3H7q-2 0-2 2v5l-2 2 2 2v5q0 2 2 2h2m6-18h2q2 0 2 2v5l2 2-2 2v5q0 2-2 2h-2",
  examples: "m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16",
  advanced: "m12 2 9 5v10l-9 5-9-5V7zm0 10L3 7m9 5 9-5m-9 5v10",
  performance: "M2 12h5l3-9 4 18 3-9h5",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
  switching: "M3 7h17l-4-4M21 17H4l4 4",
  frameworks: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  vscode: "m3 8 3-2 12 10V6L6 18l-3-2 14-14 4 2v16l-4 2z",
  focus: "M8 4H4v4m12-4h4v4M4 16v4h4m8 0h4v-4M8 10h8m-8 4h8",
  menu: "M3 7h18M3 17h18",
  copy: "M10 9h9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2ZM15 5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6",
  reset: "M3 4v6h6M3 10a9 9 0 1 1 2 8",
  database:
    "M20 6a8 3 0 1 0-16 0 8 3 0 1 0 16 0ZM4 6v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0",
  terminal: "m4 5 7 7-7 7m9-1h7",
  sun: "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
  moon: "M20.5 14.5a9 9 0 0 1-11-11 9 9 0 1 0 11 11Z",
  check: "m4 12 5 5L20 6",
  list: "M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1",
  close: "m6 6 12 12M6 18 18 6",
  wrap: "M3 5h18M3 11h14a4 4 0 0 1 0 8h-4m3-3-3 3 3 3M3 18h5",
};
export const icon = (name: keyof typeof paths) =>
  `<svg class="icon ${name}" viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
export const copy = (label: string, id = "") =>
  `<button class="icon-button copy-button" ${id ? `id="${id}"` : ""} title="Copy ${label}" aria-label="Copy ${label}">${icon("copy")}${icon("check")}</button>`;
export const ts = `<b class="ts-icon" aria-hidden="true">TS</b>`;

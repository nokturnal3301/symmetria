import { basicSetup, EditorView } from "codemirror";
import { javascript, typescriptLanguage } from "@codemirror/lang-javascript";
import { syntaxHighlighting } from "@codemirror/language";
import { samples, schema, schemaFor } from "./samples";
import { colors, highlight, queryPreview } from "./syntax";
import { linkParameters } from "./bindings";
import { queryTrace } from "./trace";

const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const status = el("status");
const sql = el("sql");
const parameters = el("parameters");
const copy = el<HTMLButtonElement>("copy");
const copyParams = el<HTMLButtonElement>("copy-params");
const editor = el("editor");
const picker = el<HTMLSelectElement>("sample");
const tabs = document.querySelectorAll<HTMLButtonElement>(".samples button");
const home = !picker;
const trace = home ? queryTrace(editor, sql) : null;
const prefix = home ? "" : schema;
const drafts = samples.map(({ code }) => prefix + code);
let index = 0;
let optional = false;
const currentSchema = () =>
  optional && samples[index]!.optionalAuthor ? schemaFor("maybe") : schema;
const storageKey = (i: number) => `symmetria:playground:${i}`;
if (!home) {
  const params = new URLSearchParams(location.search);
  const requested = Number(params.get("example"));
  if (samples[requested]) index = requested;
  picker.selectedIndex = index;
  optional = params.get("author") === "optional";
  drafts[index] = currentSchema() + samples[index]!.code;
  try {
    const draft = sessionStorage.getItem(storageKey(index));
    sessionStorage.removeItem(storageKey(index));
    if (draft !== null) drafts[index] = currentSchema() + draft;
  } catch {}
}

let active: Worker | undefined;
let timer: ReturnType<typeof setTimeout>;
let compiler: Promise<string> | undefined;
let revision = 0;
let rendered = home ? 0 : -1;
editor.replaceChildren();
const view = new EditorView({
  doc: drafts[index]!,
  extensions: [
    basicSetup,
    javascript({ typescript: true }),
    syntaxHighlighting(colors),
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({ "aria-label": "TypeScript query" }),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      revision++;
      trace?.clear();
      const source = update.state.doc.toString();
      drafts[index] = source;
      editor.dataset.source = source;
      clearTimeout(timer);
      active?.terminate();
      active = undefined;
      status.className = "pending";
      status.textContent = home ? "Editing…" : "Not compiled";
      copy.disabled = copyParams.disabled = true;
      if (home) timer = setTimeout(compile, 320);
    }),
  ],
  parent: editor,
});
editor.dataset.source = drafts[index]!;
const openEditor = el<HTMLAnchorElement>("open-editor");
const authorMode = el<HTMLSelectElement>("author-mode");
function showModel() {
  const canSwitch = !!samples[index]!.optionalAuthor;
  const maybe = canSwitch && optional;
  const mode = maybe ? "maybe" : "one";
  authorMode.value = mode;
  authorMode.parentElement!.hidden = !canSwitch;
  authorMode.parentElement!.querySelector("span")!.textContent = mode;
  el("schema-source")
    .querySelector('[data-field="posts.author"]')!
    .setAttribute("title", `author: ${mode}(users.posts)`);
  el("schema-source").querySelector(
    '[data-field="posts.authorId"] small',
  )!.textContent = maybe ? "int | null" : "int";
  el("schema-file").querySelector("code")!.innerHTML = highlight(
    currentSchema().trim(),
    typescriptLanguage,
  );
  openEditor.href = `playground.html?example=${index}${maybe ? "&author=optional" : ""}`;
}
if (home) {
  const sourceTabs = document.querySelectorAll<HTMLButtonElement>(
    ".source-tabs button",
  );
  const showSchema = (schema: boolean) => {
    el("show-schema").classList.toggle("show-tables", schema);
    sourceTabs.forEach((button, i) =>
      button.setAttribute("aria-pressed", String(schema === (i === 1))),
    );
  };
  sourceTabs.forEach((button, i) => {
    button.onclick = () => showSchema(i === 1);
  });
  if (location.hash === "#show-schema") showSchema(true);
  authorMode.onchange = () => {
    optional = authorMode.value === "maybe";
    showModel();
    trace?.clear();
    void compile();
  };
  openEditor.onclick = () => {
    try {
      sessionStorage.setItem(storageKey(index), drafts[index]!);
    } catch {}
  };
  tabs.forEach((tab, i) => {
    tab.onclick = () => select(i);
  });
} else {
  picker.onchange = () => select(picker.selectedIndex);
  el("compile").onclick = compile;
  if (!navigator.platform.includes("Mac"))
    el("compile").querySelector("kbd")!.textContent = "Ctrl ↵";
}

function select(i: number) {
  index = i;
  if (home) {
    tabs.forEach((button, n) =>
      button.setAttribute("aria-pressed", String(i === n)),
    );
    showModel();
  }
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: drafts[index]! },
    selection: { anchor: 0 },
    scrollIntoView: true,
  });
  compile();
}
el("reset").onclick = () => {
  if (samples[index]!.optionalAuthor) optional = false;
  drafts[index] = prefix + samples[index]!.code;
  select(index);
};
document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    compile();
  }
});

async function loadCompiler() {
  const response = await fetch("compiler.js");
  if (!response.ok) throw new Error();
  return URL.createObjectURL(await response.blob());
}

// Compare syntax tokens, not HTML or character positions. A change to a bound
// value can leave the entire SQL statement untouched.
function updateOutput(panel: HTMLElement, html: string) {
  const tokens = () =>
    panel.querySelectorAll("span:not(.sql-line), #sql [data-bind]");
  const before = rendered === index ? tokens() : null;
  panel.innerHTML = html;
  if (!before?.length) return;
  const after = tokens();
  let start = 0,
    last = after.length,
    oldLast = before.length;
  while (
    start < last &&
    start < oldLast &&
    before[start]!.textContent === after[start]!.textContent
  )
    start++;
  while (
    last > start &&
    oldLast > start &&
    before[oldLast - 1]!.textContent === after[last - 1]!.textContent
  ) {
    last--;
    oldLast--;
  }
  // Keep broad rewrites quiet, and draw attention to small, precise edits.
  if (last - start > 8) return;
  for (let i = start; i < last; i++) after[i]!.classList.add("changed");
}

async function compile() {
  clearTimeout(timer);
  const pending = ++revision;
  active?.terminate();
  active = undefined;
  copy.disabled = copyParams.disabled = true;
  status.className = "pending";
  status.textContent = "Compiling…";
  let worker: Worker;
  try {
    const url = await (compiler ??= loadCompiler());
    if (pending !== revision) return;
    worker = new Worker(url);
  } catch {
    if (pending !== revision) return;
    compiler = undefined;
    rendered = -1;
    trace?.clear();
    status.className = "error";
    status.textContent = "Unavailable";
    sql.textContent = "Could not load the compiler. Try compiling again.";
    parameters.textContent = "";
    return;
  }
  active = worker;
  const timeout = setTimeout(
    () => finish({ error: "Preview stopped after 3 seconds." }),
    3000,
  );
  function finish(data: { sql?: string; parameters?: string; error?: string }) {
    clearTimeout(timeout);
    worker.terminate();
    if (active !== worker) return;
    active = undefined;
    if (typeof data?.sql !== "string" || typeof data.parameters !== "string") {
      rendered = -1;
      trace?.clear();
      status.textContent = "Error";
      status.className = "error";
      sql.textContent = String(data?.error ?? "Cannot compile this query.");
      parameters.textContent = "";
      return;
    }
    status.className = "";
    status.textContent = home ? "Live" : "Compiled locally";
    if (home) document.dispatchEvent(new Event("symmetria:compiled"));
    copy.disabled = copyParams.disabled = false;
    sql.dataset.source = data.sql;
    parameters.dataset.source = data.parameters;
    const sample = samples[index]!;
    const guided = home && drafts[index] === sample.code;
    const output = queryPreview(data.sql, data.parameters, guided);
    updateOutput(sql, output.sql);
    updateOutput(parameters, output.parameters);
    sql.scrollTop = 0;
    if (guided)
      trace?.show(
        optional && sample.optionalAuthor
          ? [sample.optionalAuthor, ...sample.steps.slice(1)]
          : sample.steps,
      );
    rendered = index;
  }
  worker.onmessage = (event) => finish(event.data);
  worker.onerror = (event) =>
    finish({ error: event.message || "Compiler could not start." });
  worker.postMessage((home ? currentSchema() : "") + view.state.doc.toString());
}
// The first query is compiled during the build. No download or second flash
// of the sculpture just for returning to the home page.
if (home) {
  status.textContent = "Live";
  trace?.show(samples[0]!.steps);
} else {
  void compile();
}

// Identical names can still be highlighted after a custom edit, even when
// there is no longer a guided trace for the query.
const panels = document.querySelector<HTMLElement>(".panels")!;
linkParameters(panels);
const workbench = panels.closest<HTMLElement>(".workbench")!;
const tokens =
  ".cm-content :is(.prop,.fn,.val,.str), #sql :is(.kw,.str,.val), #parameters .val, #schema-source .field-name";
const word = (token: Element) =>
  token.textContent?.replace(/^"|"$/g, "").toLowerCase();
const clearMatches = () => CSS.highlights?.delete("matches");
workbench.onpointerleave = clearMatches;
workbench.onpointerover = (event) => {
  clearMatches();
  const target = event.target;
  if (
    !CSS.highlights ||
    event.pointerType !== "mouse" ||
    !(target instanceof Element) ||
    target.closest("[data-bind]") ||
    !target.matches(tokens)
  )
    return;
  const name = word(target);
  const matches = Array.from(workbench.querySelectorAll(tokens)).filter(
    (token) => word(token) === name,
  );
  if (matches.length < 2) return;
  const highlights = new Highlight();
  for (const match of matches) {
    const range = document.createRange();
    range.selectNodeContents(match);
    highlights.add(range);
  }
  CSS.highlights.set("matches", highlights);
};

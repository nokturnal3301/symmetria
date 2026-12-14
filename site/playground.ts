import { basicSetup, EditorView } from "codemirror";
import { javascript, typescriptLanguage } from "@codemirror/lang-javascript";
import { syntaxHighlighting } from "@codemirror/language";
import { samples, schema } from "./samples";
import { colors, highlight, sqlPreview } from "./syntax";

const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const status = el("status");
const sql = el("sql");
const parameters = el("parameters");
const copy = el<HTMLButtonElement>("copy");
const editor = el("editor");
const picker = el<HTMLSelectElement>("sample");
const tabs = document.querySelectorAll<HTMLButtonElement>(".samples button");
const home = !picker;
const prefix = home ? "" : schema;
const drafts = samples.map(({ code }) => prefix + code);
let index = 0;
const storageKey = (i: number) => `symmetria:playground:${i}`;
if (!home) {
  const requested = Number(new URLSearchParams(location.search).get("example"));
  if (samples[requested]) index = requested;
  picker.selectedIndex = index;
  try {
    const draft = sessionStorage.getItem(storageKey(index));
    sessionStorage.removeItem(storageKey(index));
    if (draft !== null) drafts[index] = schema + draft;
  } catch {}
}

let active: Worker | undefined;
let timer: ReturnType<typeof setTimeout>;
let url: string;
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
      const source = update.state.doc.toString();
      drafts[index] = source;
      editor.dataset.source = source;
      clearTimeout(timer);
      active?.terminate();
      active = undefined;
      status.textContent = home ? "Editing…" : "Not compiled";
      copy.disabled = true;
      if (home) timer = setTimeout(compile, 320);
    }),
  ],
  parent: editor,
});
editor.dataset.source = drafts[index]!;
const openEditor = el<HTMLAnchorElement>("open-editor");
if (home) {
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
    openEditor.href = `playground.html?example=${i}`;
  }
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: drafts[index]! },
    selection: { anchor: 0 },
    scrollIntoView: true,
  });
  compile();
}
el("reset").onclick = () => {
  drafts[index] = prefix + samples[index]!.code;
  select(index);
};
document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    compile();
  }
});

function compile() {
  clearTimeout(timer);
  if (!url) return;
  active?.terminate();
  const worker = new Worker(url);
  active = worker;
  copy.disabled = true;
  status.classList.remove("error");
  status.textContent = "Compiling…";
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
      status.textContent = "Error";
      status.classList.add("error");
      sql.textContent = String(data?.error ?? "Cannot compile this query.");
      parameters.textContent = "";
      return;
    }
    status.textContent = home ? "Live" : "Compiled locally";
    if (home) document.dispatchEvent(new Event("symmetria:compiled"));
    copy.disabled = false;
    sql.dataset.source = data.sql;
    sql.innerHTML = sqlPreview(data.sql);
    parameters.innerHTML = highlight(
      data.parameters.replace(/\n\s*/g, ""),
      typescriptLanguage,
    );
  }
  worker.onmessage = (event) => finish(event.data);
  worker.onerror = (event) =>
    finish({ error: event.message || "Compiler could not start." });
  worker.postMessage((home ? schema : "") + view.state.doc.toString());
}
copy.disabled = true;
try {
  const response = await fetch("compiler.js");
  if (!response.ok) throw new Error();
  url = URL.createObjectURL(await response.blob());
  compile();
} catch {
  status.classList.add("error");
  status.textContent = "Unavailable";
  sql.textContent =
    "The SQL compiler could not load. Reload the page to try again.";
}

// Link matching identifiers in the two panes without changing the editor DOM.
const panels = document.querySelector<HTMLElement>(".panels")!;
const tokens =
  ".cm-content :is(.prop,.fn,.val,.str), #sql :is(.kw,.str,.val), #parameters .val";
const word = (token: Element) =>
  token.textContent?.replace(/^"|"$/g, "").toLowerCase();
const clearMatches = () => CSS.highlights?.delete("matches");
panels.onpointerleave = clearMatches;
panels.onpointerover = (event) => {
  clearMatches();
  const target = event.target;
  if (
    !CSS.highlights ||
    event.pointerType !== "mouse" ||
    !(target instanceof Element) ||
    !target.matches(tokens)
  )
    return;
  const name = word(target);
  const matches = Array.from(panels.querySelectorAll(tokens)).filter(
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

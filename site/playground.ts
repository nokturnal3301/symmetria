import { basicSetup, EditorView } from "codemirror";
import { javascript } from "@codemirror/lang-javascript";
import { oneDark } from "@codemirror/theme-one-dark";

const schema = `import { schema, table, int, text, many, one, bool, bigint } from "symmetria";

const users = table({
  id: int.auto, name: text, email: text.unique, posts: many,
});
const posts = table({
  id: int.auto, author: one(users.posts), title: text,
  published: bool.default(false), views: bigint.default(0n),
});
const db = schema({ users, posts });

`;
const samples = [
  `const query = db.users(({ name, posts }) => ({
  name,
  posts: posts(({ title, views }) => ({ title, views }), {
    where: { published: true },
    orderBy: { id: "desc" },
    limit: 3,
  }),
}), { limit: 20 });`,
  `const pattern: string = "A%";
const query = db.posts(({ title, author }) => ({
  title, author: author.name,
}), {
  where: ({ author }) => author.name.ilike(pattern),
  limit: 10,
});`,
  `const query = db.users(({ name, posts }) => ({
  name,
  totalViews: posts.sum.views,
}));`,
  `const query = db.users.insert({
  name: "Ada", email: "ada@example.com",
}).returning("id");`,
];
const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const status = el("status"),
  sql = el("sql"),
  parameters = el("parameters");
const copy = el<HTMLButtonElement>("copy");
const picker = el<HTMLSelectElement>("sample");
const view = new EditorView({
  doc: schema + samples[0],
  extensions: [
    basicSetup,
    javascript({ typescript: true }),
    oneDark,
    EditorView.lineWrapping,
  ],
  parent: el("editor"),
});
const workerSource = await fetch("./compiler.js").then((r) => r.blob());
const url = URL.createObjectURL(workerSource);
let active: Worker | undefined;
function compile() {
  active?.terminate();
  const worker = new Worker(url);
  active = worker;
  sql.textContent = "";
  parameters.textContent = "";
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
    status.textContent = data.error ?? "Compiled locally";
    status.classList.toggle("error", !!data.error);
    sql.textContent = data.sql ?? "";
    parameters.textContent = data.parameters ?? "";
    copy.disabled = !data.sql;
  }
  worker.onmessage = (event) => finish(event.data);
  worker.onerror = (event) =>
    finish({ error: event.message || "Compiler could not start." });
  worker.postMessage(view.state.doc.toString());
}
function reset() {
  view.dispatch({
    changes: {
      from: 0,
      to: view.state.doc.length,
      insert: schema + samples[picker.selectedIndex],
    },
  });
  compile();
}
picker.onchange = reset;
el("reset").onclick = reset;
el("compile").onclick = compile;
copy.onclick = async () => {
  try {
    await navigator.clipboard.writeText(sql.textContent ?? "");
    status.textContent = "Copied SQL";
  } catch {
    status.textContent = "Select the SQL to copy it manually.";
  }
};
document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    compile();
  }
});
compile();

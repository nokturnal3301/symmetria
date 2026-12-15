import { typescriptLanguage } from "@codemirror/lang-javascript";
import { escape, highlight } from "../playground/syntax";
import { copy, icon, ts } from "./icons";

export const sourceButton = (id: string) =>
  `<button class="icon-button view-source" popovertarget="${id}" aria-label="View schema.ts" title="View schema.ts">${icon("examples")}</button>`;

export function schemaSource(id: string, source: string) {
  return `<section popover id="${id}" class="schema-file" aria-label="Schema source">
    <div class="panel-heading">${ts}schema.ts ${copy("schema")}
      <button class="icon-button" popovertarget="${id}" popovertargetaction="hide" aria-label="Close schema">${icon("close")}</button>
    </div>
    <pre><code>${highlight(source.trim(), typescriptLanguage)}</code></pre>
  </section>`;
}

// Read the compact names and types from the actual example declarations.
// The full source (including defaults and constraints) stays a click away.
export function schemaTree(source: string, interactive = false) {
  const row = (field: string, label: string, title: string) => {
    const attrs = `data-field="${escape(field)}" title="${escape(title)}"`;
    return interactive
      ? `<button ${attrs} aria-label="${escape(field)}" disabled>${label}</button>`
      : `<span ${attrs}>${label}</span>`;
  };
  const tables = source.matchAll(/const (\w+) = table\(\{\n([^]*?)\n\}\);/g);
  const groups = Array.from(tables, ([, name, fields]) => {
    const head = row(name!, `${icon("table")}<b>${escape(name!)}</b>`, name!);
    const entries = fields!.split("\n").map((line) => {
      const [, key, type] = line.match(/^  (\w+): (\w+)/)!;
      const field = `${name}.${key}`;
      const author = interactive && field === "posts.author";
      const mode = author
        ? `<label class="author-mode"><span>one</span>${icon("down")}
            <select id="author-mode" aria-label="Post author">
              <option value="one">one · Required</option>
              <option value="maybe">maybe · Optional</option>
            </select>
          </label>`
        : "";
      return `<div class="tree-row${author ? " author-row" : ""}${type === "many" ? " collection-row" : ""}">
        ${row(field, `<span class="field-name">${escape(key!)}</span><small>${escape(type!)}</small>`, line.trim().slice(0, -1))}
        ${mode}
      </div>`;
    });
    return `<div class="tree-table">${head}${entries.join("")}</div>`;
  });
  return `<div class="schema-tree"${interactive ? ' id="schema-source"' : ""}>${groups.join("")}</div>`;
}

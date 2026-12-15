import { typescriptLanguage } from "@codemirror/lang-javascript";
import { snakeCase } from "../../../packages/runtime/src/schema/assembly";
import type { Step } from "../playground/samples";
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
export function schemaTree(source: string, steps?: Step[]) {
  const row = (field: string, label: string, title: string) => {
    const attrs = `data-field="${escape(field)}" title="${escape(title)}"`;
    if (!steps) return `<span ${attrs}>${label}</span>`;
    const step = steps.findIndex((s) => s.includes(field, 3));
    return `<button ${attrs} aria-label="${escape(field)}"${step < 0 ? " disabled" : step === 0 ? ' class="lit"' : ""}>${label}</button>`;
  };
  const tables = new Map<string, string>();
  const targets = new Map<string, string>();
  for (const [, name, fields] of source.matchAll(
    /const (\w+) = table\(\{\n([^]*?)\n\}\);/g,
  )) {
    tables.set(name!, fields!);
    for (const [, key, inverse] of fields!.matchAll(
      /^  (\w+): (?:one|maybe)\((\w+\.\w+)\)/gm,
    )) {
      targets.set(`${name}.${key}`, inverse!);
      targets.set(inverse!, `${name}.${key}`);
    }
  }
  const groups = Array.from(tables, ([name, fields]) => {
    const head = row(name, `${icon("table")}<b>${escape(name)}</b>`, name);
    const entries = fields.split("\n").map((line) => {
      const [, key, type] = line.match(/^  (\w+): (\w+)/)!;
      const field = `${name}.${key}`;
      const target = targets.get(field);
      // Both demos use a single id column. Only the forward end stores a key.
      let foreignKey = "";
      if (target && type !== "many") {
        const table = target.split(".")[0]!;
        const idType = tables.get(table)!.match(/^  id: (\w+)/m)![1]!;
        const sql = snakeCase(`${key}Id`);
        const column = `${field}Id`;
        const label = `<span class="field-name">${key}Id</span><small>${idType}${type === "maybe" ? " | null" : ""}</small>
          <span class="tree-target">${sql} → ${table}.id</span>`;
        foreignKey = `<div class="tree-row">${row(column, label, `${column} in TypeScript · ${name}.${sql} → ${table}.id in PostgreSQL`)}</div>`;
      }
      const author = steps && field === "posts.author";
      const mode = author
        ? `<label class="author-mode"><span>one</span>${icon("down")}
            <select id="author-mode" aria-label="Post author">
              <option value="one">one · Required</option>
              <option value="maybe">maybe · Optional</option>
            </select>
          </label>`
        : "";
      const link = target
        ? `<span class="tree-target">→ ${escape(target)}</span>`
        : "";
      return `${foreignKey}<div class="tree-row${author ? " author-row" : ""}">
        ${row(field, `<span class="field-name">${escape(key!)}</span><small>${escape(type!)}</small>${link}`, line.trim().replace(/,(\s*\/\/.*)?$/, ""))}
        ${mode}
      </div>`;
    });
    return `<div class="tree-table">${head}${entries.join("")}</div>`;
  });
  return `<div class="schema-tree"${steps ? ' id="schema-source"' : ""}>${groups.join("")}</div>`;
}

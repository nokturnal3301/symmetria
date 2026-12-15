import { typescriptLanguage } from "@codemirror/lang-javascript";
import { compileQuery } from "../../bundle/compile-query";
import { samples, schema } from "../playground/samples";
import { escape, highlight, queryPreview } from "../playground/syntax";
import { copy, icon, ts } from "./icons";
import { schemaSource, schemaTree, sourceButton } from "./sample-schema";

export const editor = (home: boolean) => {
  const { code: example, steps } = samples[0]!;
  const preview = home ? compileQuery(schema + example) : undefined;
  const output = preview && queryPreview(preview.sql, preview.parameters, true);
  const source = home
    ? highlight(example, typescriptLanguage)
        .split("\n")
        .map((line) => `<span class="line">${line}</span>`)
        .join("\n")
    : "";
  return `
<div class="workbench"${home ? ' id="show-schema"' : ""}>
  <div class="tools">
    ${
      home
        ? `<div class="samples" role="group" aria-label="Examples">${samples.map(({ name, symbol }, i) => `<button aria-pressed="${i === 0}">${icon(symbol)}${escape(name)}</button>`).join("")}</div>
    <a id="open-editor" href="playground.html">Open in Playground ${icon("external")}</a>`
        : `<select id="sample" aria-label="Example">${samples.map(({ name }) => `<option>${escape(name)}</option>`).join("")}</select>
    <button class="primary" id="compile">Compile SQL <kbd>⌘ ↵</kbd></button>`
    }
  </div>
  <div class="panels">
    <section class="source-pane">
      ${home ? `<div class="panel-heading schema-heading">${icon("nested")}Schema ${sourceButton("schema-file")}</div>` : ""}
      <div class="panel-heading query-heading">
        ${
          home
            ? `<span class="query-label">${ts}TypeScript</span>
        <div class="source-tabs" role="group" aria-label="Source">
          <button aria-pressed="true" aria-controls="editor">${ts}Query</button>
          <button aria-pressed="false" aria-controls="schema-source">${icon("nested")}Schema</button>
        </div>${sourceButton("schema-file")}`
            : `${ts}TypeScript`
        }
        <button class="icon-button" id="reset" title="Reset example" aria-label="Reset example">${icon("reset")}</button>
        ${copy("TypeScript", "copy-ts")}
      </div>
      ${home ? schemaTree(schema, steps) : ""}
      <div id="editor">${home ? `<pre>${source}</pre>` : ""}</div>
    </section>
    <section>
      <div class="panel-heading">${icon("database")}PostgreSQL <span role="status" id="status">${home ? "Live" : ""}</span>${copy("SQL", "copy")}</div>
      <pre id="sql"${preview ? ` data-source="${escape(preview.sql)}"` : ""}>${output?.sql ?? ""}</pre>
      <div class="params">Parameters
        <pre id="parameters"${preview ? ` data-source="${escape(preview.parameters)}"` : ""}>${output?.parameters ?? ""}</pre>
        ${copy("parameters", "copy-params")}
      </div>
    </section>
    ${
      home
        ? `<svg class="wire" aria-hidden="true">
      <defs><linearGradient id="flow" gradientUnits="userSpaceOnUse" x1="20%" x2="54%"><stop stop-color="var(--blue)"/><stop offset="1" stop-color="var(--accent)"/></linearGradient></defs>
      <rect rx="4"/><rect rx="4"/>
      <path stroke="url(#flow)"/><path class="spark" pathLength="100"/>
      <circle r="3"/><circle r="3"/>
    </svg>`
        : ""
    }
  </div>
  ${
    home
      ? `<div class="trace-bar">
    <button class="trace-toggle" aria-pressed="true" title="Toggle query trace">${icon("trace")}Query trace</button>
    <span class="explanation" aria-live="polite">${escape(steps[0]![2])}</span>
    <div class="stepper"><button class="icon-button" aria-label="Previous step">${icon("left")}</button>
      <span>1 / ${steps.length}</span><button class="icon-button" aria-label="Next step">${icon("right")}</button></div>
  </div>`
      : ""
  }
</div>
${home ? schemaSource("schema-file", schema) : ""}
<script type="module" src="playground.js"></script>`;
};

export const playground = () => `<h1>SQL playground</h1>
  <p>Edit the schema and query, then compile to PostgreSQL. Runs in your browser without a database. TypeScript annotations are stripped, not type-checked.</p>
  ${editor(false)}`;

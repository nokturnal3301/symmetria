import { StreamLanguage } from "@codemirror/language";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { typescriptLanguage } from "@codemirror/lang-javascript";
import { PostgreSQL } from "@codemirror/lang-sql";
import { escape, highlight, queryPreview } from "../playground/syntax";
import { copy, icon, ts } from "./icons";

// Extend the shell grammar for the tools and file names used in the guides.
const bash = StreamLanguage.define({
  ...shell,
  token(stream, state) {
    const tag = shell.token(stream, state);
    if (tag && tag !== "builtin") return tag;
    const word = stream.current();
    if (!/^[\w.]/.test(word)) return tag;
    if (stream.match(/^(?:[:]?\/[\w./:@-]+|\.(?:ts|sql|json)\b)/))
      return "string";
    if (tag === "builtin" || /^(bun|npx|psql|env|symmetria)$/.test(word))
      return "variableName.function";
    if (
      /^(install|add|run|build|generate|migrate|init|pull|adopt|inspect|profile|advise|status|repair|verify|rollback|drift|discard)$/.test(
        word,
      )
    )
      return "keyword";
    if (/^[A-Z][A-Z0-9_]+$/.test(word)) return "variableName";
    return tag;
  },
});

export function inlineCode(text: string) {
  let kind = "api";
  if (/^symmetria(?:-kit)?(?:\/[\w/-]+)?$/.test(text)) kind = "package";
  else if (/^[\w./-]+(?:\.(?:ts|js|json|sql|md|env|vsix)|\/)$/.test(text))
    kind = "file";
  else if (
    /^(?:\$|--|[A-Z][A-Z0-9]*_|true$|false$|null$|undefined$|\d+$)/.test(text)
  )
    kind = "value";
  return `<code class="inline-${kind}">${escape(text)}</code>`;
}

// Expand compact Markdown examples without splitting commas in arguments,
// strings or nested expressions. The clipboard gets the same readable source.
function expandTables(code: string) {
  if (!/\b(?:table|schema|junction|link)[.(]/.test(code)) return code;
  const changes: { from: number; to: number; text: string }[] = [];
  typescriptLanguage.parser.parse(code).iterate({
    enter({ name, from, to, node }) {
      if (name !== "ObjectExpression" || code.slice(from, to).includes("\n"))
        return;
      const start = code.lastIndexOf("\n", from - 1) + 1;
      const prefix = code.slice(start, from);
      // Inline tables can be a schema property or an arrow returning a property.
      const property =
        node.parent?.name === "ParenthesizedExpression"
          ? node.parent.parent?.parent
          : node.parent;
      const call =
        property?.name === "Property" ? property.parent?.parent?.parent : null;
      const inline =
        call?.name === "CallExpression" &&
        /^schema(?:\.keys)?\(/.test(code.slice(call.from, from));
      const fields = node.getChildren("Property");
      const group =
        /\bschema\($/.test(prefix) &&
        fields.some((field) => field.getChild("ObjectExpression"));
      if (!group && !inline && !/\b(?:table|junction|link)\($/.test(prefix))
        return;
      if (!fields.length || node.getChild("BlockComment") || node.getChild("⚠"))
        return;
      const indent =
        prefix.match(/^\s*/)![0] + (inline && call.from >= start ? "  " : "");
      let previous = from + 1;
      for (const field of fields) {
        changes.push({
          from: previous,
          to: field.from,
          text: `${previous === from + 1 ? "" : ","}\n${indent}  `,
        });
        previous = field.to;
      }
      changes.push({ from: previous, to: to - 1, text: `,\n${indent}` });
      return group;
    },
  });
  for (const edit of changes.sort((a, b) => b.from - a.from))
    code = code.slice(0, edit.from) + edit.text + code.slice(edit.to);
  return code;
}

export const snippet = (code: string, lang = "", parameters?: string) => {
  const [label, badge, language] =
    lang === "ts"
      ? (["TypeScript", ts, typescriptLanguage] as const)
      : lang === "sh"
        ? (["Terminal", icon("terminal"), bash] as const)
        : lang === "sql"
          ? (["PostgreSQL", icon("database"), PostgreSQL.language] as const)
          : lang === "json"
            ? (["JSON", icon("reference"), typescriptLanguage] as const)
            : (["Text", "", undefined] as const);
  const file = lang === "ts" && code.match(/^\/\/ ([\w./-]+\.ts)\n/)?.[1];
  const preview = parameters && queryPreview(code, parameters);
  const lines = (
    preview
      ? preview.sql
      : highlight(lang === "ts" ? expandTables(code) : code, language)
  ).split("\n");
  const source = preview ? `id="sql" data-source="${escape(code)}"` : "";
  return `<figure class="snippet${lang === "ts" && lines.length > 3 ? " numbered" : ""}${preview ? " bound-query" : ""}">
    <figcaption>${badge}${file ? escape(file) : label}<button class="icon-button wrap-button" title="Wrap lines" aria-label="Wrap lines" aria-pressed="true">${icon("wrap")}</button>${copy("code")}</figcaption>
    <pre><code ${source} class="language-${escape(lang)}">${lines.map((line) => `<span class="line">${line}</span>`).join("\n")}</code></pre>
    ${preview ? `<div class="params">Parameters<pre id="parameters" data-source="${escape(parameters!)}">${preview.parameters}</pre>${copy("parameters")}</div>` : ""}
  </figure>\n`;
};

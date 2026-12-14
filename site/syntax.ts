import { highlightCode, tagHighlighter, tags as t } from "@lezer/highlight";
import type { Language } from "@codemirror/language";
import { PostgreSQL } from "@codemirror/lang-sql";

// Share the same token styles between static examples, the editor and SQL.
export const colors = tagHighlighter([
  { tag: t.keyword, class: "kw" },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName)],
    class: "fn",
  },
  { tag: [t.number, t.bool, t.null, t.atom], class: "val" },
  { tag: [t.string, t.regexp], class: "str" },
  { tag: [t.className, t.typeName], class: "type" },
  { tag: t.propertyName, class: "prop" },
  { tag: t.variableName, class: "var" },
  { tag: t.comment, class: "comment" },
  { tag: [t.operator, t.punctuation], class: "op" },
]);

export const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export const highlight = (code: string, language?: Language) => {
  if (!language) return escape(code);
  let html = "";
  highlightCode(
    code,
    language.parser.parse(code),
    colors,
    (part, cls) => {
      html += cls
        ? `<span class="${cls}">${escape(part)}</span>`
        : escape(part);
    },
    () => {
      html += "\n";
    },
  );
  return html;
};

// Only wrap between tokens. A quoted identifier can itself contain " ON "
// or commas. Keep the SQL from the compiler untouched for copying.
export const sqlPreview = (sql: string) => {
  const lang = PostgreSQL.language;
  let display = "";
  let start = 0;
  let depth = 0;
  const projections = [false];
  const wrap = (offset: number, indent: number) => {
    if (offset < start || (sql[offset] !== " " && sql[offset] !== "\n")) return;
    display += sql.slice(start, offset) + "\n" + "  ".repeat(indent);
    start = offset + 1;
  };
  lang.parser.parse(sql).iterate({
    enter(node) {
      if (node.name === "Parens") {
        // Do not break up function arguments or value lists.
        if (!sql.startsWith("(SELECT ", node.from)) return false;
        depth++;
        projections.push(false);
      }
      if (node.name !== "Keyword" && node.name !== "Punctuation") return;
      const token = sql.slice(node.from, node.to);
      if (token === "SELECT") projections[depth] = true;
      if (token === "FROM") projections[depth] = false;
      if (projections[depth] && (token === "SELECT" || token === ","))
        wrap(node.to, depth + 1);
      else if (token === "ON" || token === "AND")
        wrap(node.from - 1, depth + 1);
      else if (["FROM", "WHERE", "ORDER", "GROUP", "LIMIT"].includes(token))
        wrap(node.from - 1, depth);
    },
    leave(node) {
      if (node.name === "Parens" && sql.startsWith("(SELECT ", node.from)) {
        projections.pop();
        depth--;
      }
    },
  });
  return highlight(display + sql.slice(start), lang);
};

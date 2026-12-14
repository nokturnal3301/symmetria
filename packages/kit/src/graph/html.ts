import type { SchemaGraph } from "./mermaid";

/** Static HTML, including the links, works offline and without JavaScript.
 * Only numeric IDs enter attributes. Database names are always text. */
const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

export const schemaContent = (graph: SchemaGraph, compact = false) => {
  const { tables, edges } = graph;
  const ids = new Map(tables.map((table, i) => [table.name, i]));
  const cards = tables
    .map((table, i) => {
      const columns = table.columns
        .map((c) => {
          const labels = [
            c.primaryKey && "PK",
            c.foreignKey && "FK",
            c.unique && "unique",
            c.identity && "identity",
          ].filter(Boolean);
          return `<li><strong>${escape(c.name)}</strong> <small>${labels.join(" ")}</small><code>${escape(c.type)}${c.nullable ? "?" : ""}</code></li>`;
        })
        .join("");
      const links = edges
        .filter((e) => [e.from, e.to].includes(table.name))
        .map((e) => {
          const parent = e.from === table.name;
          const target = parent ? e.to : e.from;
          const count = parent
            ? e.one
              ? "0…1"
              : "0…n"
            : e.optional
              ? "0…1"
              : "1";
          return `<a href="#t${ids.get(target)}">${parent ? "←" : "→"} ${escape(target)} <b>${count}</b> · ${escape(e.column)}</a>`;
        })
        .join("");
      return `<article id="t${i}" tabindex="-1"><h2>${escape(table.name)}${table.junction ? " <small>junction</small>" : ""}</h2>
      <details ${compact ? "" : "open"}><summary>${table.columns.length} columns</summary><ul>${columns}</ul></details>${links}</article>`;
    })
    .join("");
  return `<header><h1>Schema · ${tables.length} tables · ${edges.length} relations</h1>
<input type="search" aria-label="Search schema" placeholder="Find table or column"><button id="show-all">Show all</button><output aria-live="polite"></output></header>
<p>Follow a link to focus on a table and its neighbours. → references · ← referenced by · ? nullable · PK primary key · FK foreign key</p>
<main>${cards}</main>`;
};

export const renderSchemaBrowser = (
  graph: SchemaGraph,
  compact = false,
) => `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Schema · Symmetria</title>
<style>
*{box-sizing:border-box}body{background:#10121a;color:#edf0ff;font:15px system-ui;margin:0}
header{background:#161926;padding:18px 5%;display:flex;gap:16px;flex-wrap:wrap;align-items:center;border-bottom:1px solid #31354a}
h1{font-size:18px;margin:0}h2{font-size:17px;margin:0 0 12px}
input,button{font:inherit;color:inherit;border:1px solid #4b5268;border-radius:7px;padding:9px 12px;background:#10121a;max-width:100%}
button,summary{cursor:pointer}button:hover,a:hover{color:#86e6dc}
p{color:#adb8d5;padding:0 5%}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr));gap:20px;padding:10px 5% 5%;align-items:start}
article{background:#1d2030;border:1px solid #393f57;padding:18px;border-radius:14px;overflow-wrap:anywhere;scroll-margin:15px}
article:target{border-color:#79dfd0;box-shadow:0 0 0 2px #79dfd044}
summary,code{color:#b4bfd9}small{color:#88e0d5}ul{list-style:none;padding:0;margin:10px 0}
li{display:flex;align-items:baseline;gap:8px;padding:7px 0;border-top:1px solid #31364a}code{margin-left:auto;text-align:right}
a{display:block;margin-top:9px;color:#c3b3ff;text-decoration:none}b{font-size:12px}
</style>
${schemaContent(graph, compact)}
<script>${schemaScript}</script></html>`;

export const schemaScript = `
const search=document.querySelector('input[type="search"]'), cards=Array.from(document.querySelectorAll("article"));
function render(){
  const id=location.hash.slice(1), selected=cards.find(card=>card.id===id);
  const related=new Set(selected ? Array.from(selected.querySelectorAll("a"),a=>a.hash.slice(1)):[]);
  const term=search.value.trim().toLowerCase();
  for(const card of cards){
    card.hidden=term ? !card.textContent.toLowerCase().includes(term) : !!selected && card!==selected && !related.has(card.id);
    if(term && !card.hidden) card.querySelector("details").open=true;
  }
  document.querySelector("output").textContent=cards.filter(card=>!card.hidden).length+" shown";
  if(selected && !term)selected.focus();
}
function clear(){search.value="";location.hash="";render()}
document.getElementById("show-all").onclick=clear;
search.oninput=()=>{if(location.hash)location.hash="";render()};
onhashchange=()=>{if(location.hash)search.value="";render()};
render();
`;

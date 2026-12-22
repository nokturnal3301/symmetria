import { methods, normalizeQuery } from "./keywords";

const dialog = document.querySelector("dialog")!;
const field = dialog.querySelector("input")!;
dialog.querySelector("button")!.onclick = () => dialog.close();
const results = document.getElementById("results")!;
type Section = { title: string; url: string; body: string };
let sections: Section[] = [];
const shortcuts = [
  "index.html#get-started",
  "guide.html#core-concepts",
  "reference.html#api-reference",
  "first-query.html#your-first-query",
];

function emphasize(parent: HTMLElement, text: string, term: string) {
  const at = term ? text.toLowerCase().indexOf(term) : -1;
  if (at < 0) {
    parent.textContent = text;
    return;
  }
  const mark = document.createElement("mark");
  mark.textContent = text.slice(at, at + term.length);
  parent.append(text.slice(0, at), mark, text.slice(at + term.length));
}

function rank(section: Section, query: string) {
  const title = section.title.toLowerCase();
  const leaf = title.split(" · ").at(-1)!;
  const slug = section.url.split("#")[1]!;
  if (leaf === query || methods[slug]?.split(" ").includes(query)) return 5;
  if (leaf.startsWith(query)) return 4;
  if (leaf.includes(query)) return 3;
  if (title.includes(query)) return 2;
  return 1;
}

const render = () => {
  const query = normalizeQuery(field.value);
  const terms = query.split(/\s+/);
  results.replaceChildren();
  const hits = query
    ? sections.filter((s) =>
        terms.every((t) => `${s.title} ${s.body}`.toLowerCase().includes(t)),
      )
    : shortcuts.flatMap((url) => sections.filter((s) => s.url === url));
  if (query) hits.sort((a, b) => rank(b, query) - rank(a, query));
  for (const hit of hits.slice(0, 20)) {
    const link = document.createElement("a");
    const here = `${document.body.className}.html`;
    // Resolve from this script, so results also open from the 404 page,
    // which is served at whatever address was not found.
    link.href = hit.url.startsWith(`${here}#`)
      ? hit.url.slice(here.length)
      : new URL(hit.url, import.meta.url).href;
    emphasize(link, hit.title, terms[0]!);
    link.onclick = () => dialog.close();
    const detail = document.createElement("small");
    const start = Math.max(0, hit.body.toLowerCase().indexOf(terms[0]!) - 50);
    if (query) {
      const excerpt = hit.body.slice(start, start + 155);
      emphasize(
        detail,
        (start ? "…" : "") +
          excerpt +
          (start + 155 < hit.body.length ? "…" : ""),
        terms[0]!,
      );
      link.append(detail);
    }
    results.append(link);
  }
  if (!hits.length) results.textContent = "No matching sections.";
  results.scrollTop = 0;
};
const openSearch = async () => {
  dialog.showModal();
  field.select();
  if (!sections.length) {
    try {
      const response = await fetch(new URL("search.json", import.meta.url));
      if (!response.ok) throw new Error();
      sections = await response.json();
    } catch {
      results.textContent = "Search index unavailable.";
      return;
    }
  }
  render();
};
document.getElementById("search")!.onclick = openSearch;
field.oninput = render;
field.onkeydown = (e) => {
  if (e.key === "Enter") results.querySelector("a")?.click();
  if (e.key === "ArrowDown") {
    e.preventDefault();
    results.querySelector("a")?.focus();
  }
};
results.onkeydown = (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  e.preventDefault();
  const link = e.target as HTMLAnchorElement;
  const next =
    e.key === "ArrowDown"
      ? link.nextElementSibling
      : link.previousElementSibling;
  ((next as HTMLElement | null) ?? field).focus();
};
document.addEventListener("keydown", (e) => {
  if (
    (e.key === "/" || ((e.metaKey || e.ctrlKey) && e.key === "k")) &&
    !dialog.open &&
    !(e.target as HTMLElement).isContentEditable &&
    !(e.target instanceof HTMLInputElement)
  ) {
    e.preventDefault();
    void openSearch();
  }
});
dialog.onclick = (e) => {
  if (e.target === dialog) dialog.close();
};

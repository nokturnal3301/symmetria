const dialog = document.querySelector("dialog")!;
const field = dialog.querySelector("input")!;
const results = document.getElementById("results")!;
type Section = { title: string; url: string; body: string };
let sections: Section[] = [];
const render = () => {
  const query = field.value.trim().toLowerCase();
  const terms = query.split(/\s+/);
  results.replaceChildren();
  const hits = sections.filter((s) =>
    terms.every((t) => `${s.title} ${s.body}`.toLowerCase().includes(t)),
  );
  hits.sort(
    (a, b) =>
      Number(b.title.toLowerCase().includes(query)) -
      Number(a.title.toLowerCase().includes(query)),
  );
  for (const hit of hits.slice(0, 20)) {
    const link = document.createElement("a");
    link.href = hit.url;
    link.textContent = hit.title;
    link.onclick = () => dialog.close();
    const detail = document.createElement("small");
    const start = Math.max(0, hit.body.toLowerCase().indexOf(terms[0]!) - 50);
    detail.textContent = hit.body.slice(start, start + 155);
    link.append(detail);
    results.append(link);
  }
  if (!hits.length) results.textContent = "No matching sections.";
};
const openSearch = async () => {
  dialog.showModal();
  field.select();
  if (!sections.length) {
    try {
      sections = await fetch("search.json").then((r) => r.json());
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
  if (e.key === "ArrowDown") results.querySelector("a")?.focus();
};
document.addEventListener("keydown", (e) => {
  if (
    e.key === "/" &&
    !dialog.open &&
    !(e.target as HTMLElement).isContentEditable
  ) {
    e.preventDefault();
    void openSearch();
  }
});
dialog.onclick = (e) => {
  if (e.target === dialog) dialog.close();
};

import type { Step } from "./samples";

// Scroll just the code pane, keeping the surrounding page in place.
export function reveal(
  container: Element | null,
  row: HTMLElement | undefined,
) {
  if (!container || !row) return;
  const top =
    row.getBoundingClientRect().top - container.getBoundingClientRect().top;
  if (top < 0 || top + row.offsetHeight > container.clientHeight)
    container.scrollTop += top - container.clientHeight / 2;
}

// Only the original, compiled examples have a walkthrough. Editing a query
// removes the guide rather than suggesting that we inferred a source map.
export function queryTrace(editor: HTMLElement, sql: HTMLElement) {
  const bar = document.querySelector<HTMLElement>(".trace-bar")!;
  const toggle = bar.querySelector<HTMLButtonElement>(".trace-toggle")!;
  const caption = bar.querySelector<HTMLElement>(".explanation")!;
  const count = bar.querySelector<HTMLElement>(".stepper span")!;
  const wire = document.querySelector<SVGSVGElement>(".wire")!;
  const paths = wire.querySelectorAll("path");
  const points = wire.querySelectorAll("circle");
  const bands = wire.querySelectorAll("rect");
  let steps: Step[] = [];
  let current = 0;
  let enabled = true;
  let frame = 0;

  function line(root: HTMLElement, needle: string) {
    const rows = Array.from(
      root.querySelectorAll<HTMLElement>(".cm-line, .sql-line"),
    );
    return (
      rows.find((row) => row.textContent.trim() === needle) ??
      rows.find((row) => row.textContent.includes(needle))
    );
  }

  function paint() {
    frame = 0;
    wire.style.visibility = "hidden";
    for (const band of bands) band.style.visibility = "hidden";
    const step = steps[current];
    if (!enabled || !step) return;
    const from = line(editor, step[0]);
    const to = line(sql, step[1]);
    if (!from || !to) return;
    const bounds = wire.getBoundingClientRect();
    const ends = [from, to].map((row, i) => {
      const range = document.createRange();
      range.selectNodeContents(row);
      const box = range.getBoundingClientRect();
      const clip = (i ? sql : editor).getBoundingClientRect();
      const left = box.left - bounds.left;
      const top = box.top - bounds.top;
      const x = i ? left - 13 : left + box.width + 13;
      const y = top + box.height / 2;
      const visible = box.top >= clip.top && box.bottom <= clip.bottom;
      const band = bands[i]!;
      band.style.visibility = visible ? "visible" : "hidden";
      band.setAttribute("x", String(left - 6));
      band.setAttribute("y", String(top - 2));
      band.setAttribute("width", String(box.width + 12));
      band.setAttribute("height", String(box.height + 4));
      points[i]!.setAttribute("cx", String(x));
      points[i]!.setAttribute("cy", String(y));
      return { x, y, visible };
    });
    const a = ends[0]!,
      b = ends[1]!;
    if (!a.visible || !b.visible || b.x - a.x < 36) return;
    const bend = (b.x - a.x) * 0.55;
    const d = `M${a.x} ${a.y}C${a.x + bend} ${a.y} ${b.x - bend} ${b.y} ${b.x} ${b.y}`;
    for (const path of paths) path.setAttribute("d", d);
    wire.style.visibility = "visible";
  }

  function draw() {
    if (!frame) frame = requestAnimationFrame(paint);
  }

  function select(n: number, scroll = true) {
    current = (n + steps.length) % steps.length;
    const [source, target, explanation] = steps[current]!;
    caption.textContent = explanation;
    count.textContent = `${current + 1} / ${steps.length}`;
    if (scroll) {
      reveal(sql, line(sql, target));
      reveal(editor.querySelector(".cm-scroller"), line(editor, source));
    }
    draw();
  }

  function follow(event: PointerEvent) {
    if (!steps.length || !enabled) return;
    const row = (event.target as Element).closest(".cm-line, .sql-line");
    if (!row) return;
    const side = row.classList.contains("cm-line") ? 0 : 1;
    const i = steps.findIndex(
      (step) =>
        row.textContent.includes(step[side]) &&
        line(side ? sql : editor, step[side]) === row,
    );
    if (i >= 0 && current !== i) select(i);
  }

  for (const panel of [editor, sql]) {
    panel.addEventListener("pointerover", follow);
    panel.addEventListener("scroll", draw, true);
    new ResizeObserver(draw).observe(panel);
  }
  document.fonts.ready.then(draw);
  bar
    .querySelectorAll<HTMLButtonElement>(".stepper button")
    .forEach((button, i) => {
      button.onclick = () => select(current + (i ? 1 : -1));
    });
  toggle.onclick = () => {
    enabled = !enabled;
    toggle.setAttribute("aria-pressed", String(enabled));
    draw();
  };
  return {
    clear() {
      steps = [];
      bar.hidden = true;
      wire.style.display = "none";
    },
    show(guide: Step[]) {
      steps = guide;
      bar.hidden = false;
      wire.style.display = "";
      select(0, false);
    },
  };
}

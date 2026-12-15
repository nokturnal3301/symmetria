import { reveal } from "./trace";

// The two panes are replaced together on compile, so the selection belongs
// to their current buttons and disappears with the previous query.
export function linkParameters(panels: HTMLElement) {
  const binding = (target: EventTarget | null) =>
    target instanceof Element && panels.contains(target)
      ? target.closest<HTMLButtonElement>("[data-bind]")
      : null;
  const pinned = () => panels.querySelector('[data-bind][aria-pressed="true"]');

  function show(button: HTMLButtonElement | null, pin = false) {
    for (const item of panels.querySelectorAll("[data-bind].linked")) {
      item.classList.remove("linked");
      item.setAttribute("aria-pressed", "false");
    }
    if (!button) return;
    const items = panels.querySelectorAll<HTMLElement>(
      `[data-bind="${button.dataset.bind}"]`,
    );
    const pane = button.closest("pre")!;
    let peer: HTMLElement | undefined;
    for (const item of items) {
      item.classList.add("linked");
      item.setAttribute("aria-pressed", String(pin));
      if (!pane.contains(item)) peer ??= item;
    }
    if (peer && (pin || button.matches(":focus-visible")))
      reveal(peer.closest("pre"), peer);
  }

  panels.addEventListener("pointerover", (event) => {
    if (event.pointerType !== "mouse") return;
    const button = binding(event.target);
    if (button !== binding(event.relatedTarget) && !pinned()) show(button);
  });
  panels.addEventListener("pointerleave", () => {
    if (!pinned()) show(null);
  });
  panels.addEventListener("focusin", (event) => {
    const button = binding(event.target);
    if (button?.matches(":focus-visible")) show(button);
  });
  panels.addEventListener("focusout", () => {
    if (!pinned()) show(null);
  });
  document.addEventListener("click", (event) => {
    const button = binding(event.target);
    if (button || pinned())
      show(
        button?.getAttribute("aria-pressed") === "true" ? null : button,
        true,
      );
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") show(null);
  });
}

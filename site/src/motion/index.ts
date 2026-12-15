import { drift } from "./drift";
import { impulses } from "./impulses";

const canvas = document.querySelector<HTMLCanvasElement>(".art canvas")!;
const art = canvas.closest<HTMLElement>(".art")!;
const effect = art.querySelector<HTMLButtonElement>("#effect")!;
const motion = art.querySelector<HTMLButtonElement>(".motion")!;
const reduced = matchMedia("(prefers-reduced-motion: reduce)");

function fallback() {
  art.classList.remove("ready");
  art.classList.add("fallback");
}

function mount(gl: WebGL2RenderingContext) {
  let render = drift(gl);
  const { scatter, advance } = impulses(effect);
  let visible = false,
    frame = 0,
    last = 0,
    clock = 0,
    wave = 1;
  const magnet = new Float32Array(3);
  let x = 0,
    y = 0,
    hovering = false;

  // Following a link to another guide and back resumes this tab's animation.
  try {
    clock = Number(sessionStorage.getItem("symmetria:drift-time")) || 0;
    motion.classList.toggle(
      "paused",
      sessionStorage.getItem("symmetria:paused") === "yes",
    );
  } catch {}
  window.addEventListener("pagehide", () => {
    try {
      sessionStorage.setItem("symmetria:drift-time", String(clock));
    } catch {}
  });

  const moving = () => !reduced.matches && !motion.classList.contains("paused");
  function request() {
    if (visible && !document.hidden && !frame && !gl.isContextLost())
      frame = requestAnimationFrame(draw);
  }
  function draw(now: number) {
    frame = 0;
    if (!visible || document.hidden || gl.isContextLost()) return;
    const animate = moving();
    if (animate && now - last < 15) return request();
    const dt = animate ? Math.min((now - last) / 1000, 0.05) : 0;
    last = now;
    const ease = 1 - Math.exp(-dt * 5);
    clock += dt;
    x += ((hovering ? magnet[0]! / 600 : 0) - x) * ease;
    y += ((hovering ? magnet[1]! / 400 : 0) - y) * ease;
    magnet[2] =
      magnet[2]! + (Number(hovering) - magnet[2]!) * (1 - Math.exp(-dt * 12));
    wave = Math.min(1, wave + dt / 1.8);
    if (effect.disabled === animate) effect.disabled = !animate;
    render(clock, x, y, magnet, wave, advance(dt));
    if (animate) request();
  }

  function resize() {
    if (gl.isContextLost()) return;
    const scale = Math.min(devicePixelRatio, 2);
    canvas.width = Math.round(canvas.clientWidth * scale);
    canvas.height = Math.round(canvas.clientHeight * scale);
    gl.viewport(0, 0, canvas.width, canvas.height);
    // Resizing clears the canvas. Paint it before the browser presents it,
    // including on first layout, before the visibility observer starts the loop.
    render(clock, x, y, magnet, wave);
    art.classList.remove("fallback");
    art.classList.add("ready");
    request();
  }
  new ResizeObserver(resize).observe(canvas);
  new IntersectionObserver(([entry]) => {
    visible = entry!.isIntersecting;
    request();
  }).observe(canvas);
  new MutationObserver(request).observe(document.documentElement, {
    attributeFilter: ["data-theme"],
  });
  reduced.addEventListener("change", request);
  document.addEventListener("visibilitychange", request);
  document.addEventListener("symmetria:compiled", () => {
    if (moving() && visible) wave = 0;
  });

  function describeMotion() {
    motion.title = motion.classList.contains("paused")
      ? "Play animation"
      : "Pause animation";
    motion.setAttribute("aria-label", motion.title);
  }
  describeMotion();
  motion.onclick = () => {
    const paused = motion.classList.toggle("paused");
    describeMotion();
    try {
      sessionStorage.setItem("symmetria:paused", paused ? "yes" : "no");
    } catch {}
    request();
  };
  effect.onclick = scatter;
  art.onpointermove = (e) => {
    if (!moving() || e.pointerType === "touch") return;
    const box = art.getBoundingClientRect();
    hovering = true;
    magnet[0] = ((e.clientX - box.left) / box.width - 0.5) * 600;
    magnet[1] = (0.5 - (e.clientY - box.top) / box.height) * 400;
  };
  art.onpointerleave = () => {
    hovering = false;
  };
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    cancelAnimationFrame(frame);
    frame = 0;
    fallback();
  });
  canvas.addEventListener("webglcontextrestored", () => {
    render = drift(gl);
    resize();
  });
}

// The ribbon is a fallback, never a loading frame for Drift.
try {
  const gl = canvas.getContext("webgl2", {
    depth: false,
    powerPreference: "low-power",
  });
  if (gl) mount(gl);
  else fallback();
} catch (error) {
  fallback();
  console.error(error);
}

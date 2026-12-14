const canvas = document.querySelector<HTMLCanvasElement>(".art canvas")!;
const art = canvas.closest<HTMLElement>(".art")!;
const motion = art.querySelector<HTMLButtonElement>(".motion")!;
const reduced = matchMedia("(prefers-reduced-motion: reduce)");

type Scene = {
  gl: WebGL2RenderingContext;
  uniform: (name: string) => WebGLUniformLocation | null;
  mesh: (instances?: number) => void;
  signal: AbortSignal;
  trigger: () => void;
  request: () => void;
};
type Setup = (scene: Scene) => (moving: boolean, dt: number) => void;

function mount(
  gl: WebGL2RenderingContext,
  vertex: string,
  fragment: string,
  setup: Setup,
) {
  const program = gl.createProgram()!;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.error(gl.getProgramInfoLog(program));
    gl.deleteProgram(program);
    art.classList.add("unsupported");
    return;
  }
  gl.useProgram(program);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const time = uniform("time"),
    tilt = uniform("tilt"),
    opening = uniform("opening"),
    pulse = uniform("pulse");

  // The shader generates all positions from the index. Only connectivity
  // needs to cross the CPU/GPU boundary, once.
  const steps = 280,
    sides = 48;
  const indices = new Uint16Array(steps * sides * 6);
  for (let i = 0; i < steps; i++) {
    for (let j = 0; j < sides; j++) {
      const a = i * (sides + 1) + j,
        b = a + sides + 1;
      indices.set([a, b, a + 1, b, b + 1, a + 1], (i * sides + j) * 6);
    }
  }
  gl.uniform2f(uniform("grid"), steps, sides);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
  const mesh = (instances = 1) => {
    gl.drawElementsInstanced(
      gl.TRIANGLES,
      indices.length,
      gl.UNSIGNED_SHORT,
      0,
      instances,
    );
  };
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.CULL_FACE);
  gl.enable(gl.BLEND);
  // With this curve's basis the grid winds clockwise from the outside.
  gl.frontFace(gl.CW);
  gl.blendFuncSeparate(
    gl.SRC_ALPHA,
    gl.ONE_MINUS_SRC_ALPHA,
    gl.ONE,
    gl.ONE_MINUS_SRC_ALPHA,
  );
  let visible = false,
    frame = 0,
    last = 0,
    clock = 0,
    stamp = -10;
  let x = 0,
    y = 0,
    amount = 0,
    targetX = 0,
    targetY = 0,
    targetAmount = 0;
  const moving = () => !reduced.matches && !motion.classList.contains("paused");
  const request = () => {
    if (visible && !document.hidden && !frame)
      frame = requestAnimationFrame(draw);
  };
  const trigger = () => {
    if (moving() && visible) stamp = clock;
  };
  const events = new AbortController();
  const { signal } = events;
  const render = setup({ gl, uniform, mesh, signal, trigger, request });
  const draw = (now: number) => {
    frame = 0;
    if (!visible || document.hidden || gl.isContextLost()) return;
    const animate = moving();
    if (animate && now - last < 15) return request();
    const dt = Math.min((now - last) / 1000, 0.05);
    last = now;
    if (animate) {
      const ease = 1 - Math.exp(-dt * 5);
      clock += dt;
      x += (targetX - x) * ease;
      y += (targetY - y) * ease;
      amount += (targetAmount - amount) * ease;
    }
    gl.uniform1f(time, clock);
    gl.uniform2f(tilt, x, y);
    gl.uniform1f(opening, amount);
    gl.uniform1f(pulse, Math.min(1, (clock - stamp) / 1.8));
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    render(animate, animate ? dt : 0);
    if (!art.classList.contains("ready")) art.classList.add("ready");
    if (animate) request();
  };
  const resize = new ResizeObserver(() => {
    const scale = Math.min(devicePixelRatio, 2);
    canvas.width = Math.round(canvas.clientWidth * scale);
    canvas.height = Math.round(canvas.clientHeight * scale);
    gl.viewport(0, 0, canvas.width, canvas.height);
    request();
  });
  resize.observe(canvas);
  const observer = new IntersectionObserver(([entry]) => {
    visible = entry!.isIntersecting;
    request();
  });
  observer.observe(canvas);
  reduced.addEventListener("change", request, { signal });
  document.addEventListener("visibilitychange", request, { signal });
  motion.onclick = () => {
    const paused = motion.classList.toggle("paused");
    motion.title = paused ? "Play animation" : "Pause animation";
    motion.setAttribute("aria-label", motion.title);
    request();
  };
  art.onpointermove = (e) => {
    if (!moving() || e.pointerType === "touch") return;
    const box = art.getBoundingClientRect();
    targetX = ((e.clientX - box.left) / box.width - 0.5) * 0.66;
    targetY = (0.5 - (e.clientY - box.top) / box.height) * 0.66;
    targetAmount = 1;
  };
  art.onpointerleave = () => {
    targetX = targetY = targetAmount = 0;
  };
  canvas.addEventListener(
    "webglcontextlost",
    (event) => {
      event.preventDefault();
      events.abort();
      resize.disconnect();
      observer.disconnect();
      cancelAnimationFrame(frame);
      art.classList.remove("ready");
    },
    { once: true },
  );
}

export function animate(vertex: string, fragment: string, setup: Setup) {
  const gl = canvas.getContext("webgl2", {
    antialias: true,
    powerPreference: "low-power",
  });
  if (!gl) {
    art.classList.add("unsupported");
    return;
  }
  const init = () => mount(gl, vertex, fragment, setup);
  init();
  canvas.addEventListener("webglcontextrestored", init);
}

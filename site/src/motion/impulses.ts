// Sample the canvas in the same 600 × 400 coordinates used by Drift. Each
// point holds its lateral push (xy) and the amount of scatter (z).
const columns = 13;
const rows = 9;

export const field = `
uniform vec3 displacement[${columns * rows}];
vec3 response(vec2 xy) {
  vec2 size = vec2(${columns - 1}., ${rows - 1}.);
  vec2 cell = clamp(xy / vec2(600.,400.) + .5, 0., 1.) * size;
  ivec2 corner = ivec2(min(floor(cell), size - 1.));
  vec2 f = cell - vec2(corner);
  int a = corner.x + corner.y * ${columns};
  int b = a + ${columns};
  return mix(mix(displacement[a], displacement[a+1], f.x),
             mix(displacement[b], displacement[b+1], f.x), f.y);
}`;

export function impulses(effect: HTMLButtonElement) {
  const offset = new Float32Array(columns * rows * 3);
  const kick = new Float32Array(offset.length);
  let active = false;

  function scatter(event: MouseEvent) {
    const box = effect.getBoundingClientRect();
    const x = event.detail ? (event.clientX - box.left) / box.width : 0.5;
    const y = event.detail ? 1 - (event.clientY - box.top) / box.height : 0.5;
    for (let i = 0; i < columns * rows; i++) {
      const dx = ((i % columns) / (columns - 1) - x) * 600;
      const dy = (Math.floor(i / columns) / (rows - 1) - y) * 400;
      const distance = Math.hypot(dx, dy);
      const strength = 13 * Math.exp(-distance / 190);
      const push = strength / (distance + 35);
      const j = i * 3;
      kick[j] = kick[j]! + dx * push;
      kick[j + 1] = kick[j + 1]! + dy * push;
      kick[j + 2] = kick[j + 2]! + strength;
    }
    active = true;
  }

  // A damped spring's response to a kick is t * exp(-5t). Adding to the
  // velocity leaves positions continuous, even during a rapid series of taps.
  function advance(dt: number) {
    if (!active || !dt) return;
    const decay = Math.exp(-5 * dt);
    let peak = 0;
    for (let i = 0; i < offset.length; i++) {
      offset[i] = (offset[i]! + kick[i]! * dt) * decay;
      kick[i] = kick[i]! * decay;
      peak = Math.max(peak, Math.abs(offset[i]!), Math.abs(kick[i]!));
    }
    if (peak < 0.0001) {
      active = false;
      kick.fill(0);
      offset.fill(0);
    }
    return offset;
  }
  return { scatter, advance };
}

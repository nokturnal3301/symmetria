// Each filament is a continuous figure eight. Offset its two lobes in
// opposite directions to twist the surface as it crosses itself.
export const ribbon = () => {
  const strands = Array.from({ length: 46 }, (_, n) => {
    const t = n / 45;
    const left = -243 + 77 * t;
    const right = 164 + 79 * t;
    const y = 39 - 78 * t;
    const end = 23 * (2 * t - 1);
    return {
      back: `M${left} ${end} C${left} ${166 - 72 * t} -87 ${102 + y} 0 ${y} S${right} ${-78 - 82 * t} ${right} ${end}`,
      front: `M${right} ${end} C${right} ${211 - 96 * t} 102 ${y + 98} 0 ${y} S${left} ${-82 - 122 * t} ${left} ${end}`,
    };
  });
  const lines = (half: "front" | "back") =>
    strands
      .map(
        (strand, i) =>
          `<path opacity="${(0.58 + 0.42 * Math.cos(Math.PI * (i / 45 - 0.5))).toFixed(2)}" d="${strand[half]}"/>`,
      )
      .join("");
  return `<svg viewBox="-300 -200 600 400" role="presentation" fill="none" stroke-width="1.05">
  <defs>
    <linearGradient id="back" gradientUnits="userSpaceOnUse" x1="-243" x2="243">
      <stop stop-color="#7196ff"/><stop offset=".21" stop-color="#91bfff"/><stop offset=".47" stop-color="#554cb3"/><stop offset=".63" stop-color="#7562ed"/><stop offset=".84" stop-color="#cfb8ff"/><stop offset="1" stop-color="#a07df9"/>
    </linearGradient>
    <linearGradient id="front" gradientUnits="userSpaceOnUse" x1="-243" x2="243">
      <stop stop-color="#7196ff"/><stop offset=".2" stop-color="#91d0ff"/><stop offset=".48" stop-color="#a099ff"/><stop offset=".75" stop-color="#ae8bff"/><stop offset="1" stop-color="#a07df9"/>
    </linearGradient>
    <mask id="crossing">
      <rect x="-300" y="-200" width="600" height="400" fill="white"/>
      <path fill="black" d="M-87 -136 Q-5 -40 92 51 L92 126 Q-12 30 -87 -55 Z"/>
    </mask>
  </defs>
  <g transform="rotate(-14)">
    <g stroke="url(#back)" mask="url(#crossing)">${lines("back")}</g>
    <g stroke="url(#front)">${lines("front")}</g>
  </g>
</svg>`;
};

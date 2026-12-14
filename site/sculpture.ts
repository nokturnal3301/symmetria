import { drift } from "./drift";
import { animate } from "./renderer";

animate((scene) => {
  const { effect, signal, trigger, request } = scene;
  const particles = drift(scene);
  let wave = 1;
  effect.onclick = trigger;
  const theme = new MutationObserver(request);
  theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  signal.addEventListener("abort", () => theme.disconnect());
  document.addEventListener(
    "symmetria:compiled",
    () => {
      if (!effect.disabled) wave = 0;
    },
    { signal },
  );

  return (_, dt) => {
    wave = Math.min(1, wave + dt / 1.8);
    particles(wave);
  };
});

import { vertex, fragment } from "./filaments";
import { animate } from "./renderer";

animate(vertex, fragment, ({ gl, uniform, mesh, signal, trigger, request }) => {
  const firstLayer = uniform("firstLayer");
  const light = uniform("light");
  const theme = new MutationObserver(request);
  theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  signal.addEventListener("abort", () => theme.disconnect());
  document.addEventListener("symmetria:compiled", trigger, { signal });

  return () => {
    gl.uniform1f(
      light,
      document.documentElement.dataset.theme === "light" ? 1 : 0,
    );
    // Draw the surface first, then both sides of the transparent windings.
    gl.enable(gl.CULL_FACE);
    gl.uniform1i(firstLayer, 0);
    mesh();
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.uniform1i(firstLayer, 1);
    mesh(2);
  };
});

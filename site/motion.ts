import { curve } from "./filaments";
import { animate } from "./renderer";

const vertex = `${curve}
uniform int study;
uniform float pulse, scale;
out vec4 grain;
float random(float n) {
  vec3 p = fract(n*vec3(.1031,.11369,.13787));
  p += dot(p,p.yzx+19.19);
  return fract((p.x+p.y)*p.z);
}
void main() {
  float id = float(gl_VertexID);
  uv = coordinates();
  if (study == 1) {
    uv = fract(vec2(random(id)+time*.023, random(id+9523.)));
  }
  float u = uv.x*tau, v = uv.y*tau;
  vec3 center, side, up;
  section(u,center,side,up);
  float twist = u*2. + .23*time + .38*sin(u*3.-time*.43);
  float radius = 52. + 5.*cos(3.*u+.42*time);
  float height = 28.;
  float zoom = .97;
  grain = vec4(0.);
  if (study == 0) {
    // A damped traveling ripple bends the reflected strips of light.
    float wave = tau*(uv.x-pulse);
    float strength = exp(6.*(cos(wave)-1.))*sin(pulse*3.14159);
    radius += 8.*strength*sin(wave*8.);
    twist += strength*.62;
  } else if (study == 1) {
    // Keep each speck's identity while the field disperses and reforms.
    float seed = random(id+38225.);
    float scatter = .5-.5*cos(tau*pulse);
    float lane = floor(v*5.);
    float current = sin(lane*14.2 + u*6. - time*1.36);
    float spread = pow(seed,7.)*(.6+.4*current);
    float size = .94 + .07*current + spread*.72 + scatter*(seed*1.8-.5);
    v += spread + scatter*(random(id+433.)-.5)*4.;
    radius *= size;
    height *= size;
    zoom = .87 - .12*scatter;
    float star = pow(random(id+3145.),12.);
    grain = vec4(mix(vec3(.16,.56,1.),vec3(.72,.38,1.),.5+.5*sin(u)),
                 (.37+star*.52)*(1.-spread*.7));
    grain.rgb += vec3(.36,.4,.25)*star;
    gl_PointSize = max(1.,scale*(1.06+star*1.5));
  } else {
    height = 21.;
  }
  vec3 wide = cos(twist)*side + sin(twist)*up;
  vec3 slim = cos(twist)*up - sin(twist)*side;
  position = view(center + radius*cos(v)*wide + height*sin(v)*slim);
  normal = view(wide*cos(v)/radius + slim*sin(v)/height);
  gl_Position = vec4(position.xy*zoom/vec2(300.,200.),-position.z/350.,1.-position.z/1450.);
}`;

const fragment = `#version 300 es
precision highp float;
precision highp int;
in vec3 position, normal;
in vec2 uv;
in vec4 grain;
uniform int study;
uniform float time, conversion;
uniform highp sampler2D atlas;
out vec4 pixel;
const float tau = 6.28318530718;
float strip(float x) { return exp(-x*x); }

// Simulate long studio lights, split slightly by wavelength at grazing angles.
vec3 prism(vec3 n) {
  vec3 eye = normalize(vec3(0.,0.,1450.)-position);
  vec3 r = reflect(-eye,n);
  float u = tau*uv.x;
  float bend = sin(u*3.-time*.72)*.28 + sin(u*7.+time*.33)*.09;
  float band = dot(r,vec3(.29,.83,.39)) + bend;
  float rim = pow(1.-abs(dot(n,eye)),2.);
  float phase = dot(r,vec3(.18,-.17,.31)) + bend + .13*sin(u*2.-time*.45);
  vec3 film = .5+.5*cos(tau*(phase+vec3(.05,.30,.57)));
  vec3 color = vec3(.034,.045,.13) + vec3(.16,.16,.36)*film;
  color += vec3(.24,.43,.75)*strip((band-.39)*4.);
  color += vec3(.39,.25,.74)*strip((band+.78)*5.);
  color += mix(vec3(.48,.87,1.),vec3(.96,.66,.95),film.r)*strip((band-.55)*16.);
  color += (vec3(.82,.87,1.)+.22*film)*strip((band+.64)*24.);
  color += vec3(.52,.66,1.)*strip((band+.54)*48.);
  color += (.3+film)*strip((r.x+.51*bend-.6)*15.);
  color += rim*(.44+film*.38);
  return color*inversesqrt(1.+.47*color*color);
}

void main() {
  float depth = smoothstep(-106.,106.,position.z);
  float shade = 1. - .84*(1.-depth)*strip(position.x/81.);
  if (study == 1) {
    float glow = max(0.,1.-4.*dot(gl_PointCoord-.5,gl_PointCoord-.5));
    pixel = vec4(grain.rgb,grain.a*glow*shade*(.69+.68*depth));
  } else if (study == 0) {
    pixel = vec4(prism(normalize(normal))*shade,1.);
  } else {
    float front = (position.x+260.)/520. - conversion*1.22 + .11;
    vec2 p = vec2(uv.x-time*.024,.5*uv.y);
    vec3 ts = texture(atlas,p).rgb;
    vec3 sql = texture(atlas,p+vec2(0.,.5)).rgb;
    vec3 code = mix(sql,ts,smoothstep(-.02,.02,front));
    float rim = pow(1.-abs(normalize(normal).z),3.);
    vec3 color = vec3(.03,.05,.1)+code*(.78+.58*depth)+vec3(.18,.37,.73)*rim;
    pixel = vec4((color+strip(front*30.)*vec3(.42,.96,1.))*shade,1.);
  }
}`;

// Both halves of the texture come from the live editor's examples. The
// SQL is compiled at build time, so this page doesn't load the compiler.
declare const GLYPH_ROWS: [string, string][];
function textAtlas(gl: WebGL2RenderingContext) {
  const atlas = document.createElement("canvas");
  atlas.width = 2048;
  atlas.height = 1024;
  const ctx = atlas.getContext("2d", { alpha: false })!;
  ctx.font = '500 22px "Geist Mono", monospace';
  ctx.textBaseline = "middle";
  const rowLength = Math.floor(atlas.width / ctx.measureText("0").width);
  for (let row = 0; row < 32; row++) {
    const sql = row >= 16;
    const text =
      GLYPH_ROWS[row % GLYPH_ROWS.length]![sql ? 1 : 0].replace(/\s+/g, " ") +
      "   ";
    const start = (row * 71) % text.length;
    const line = text
      .repeat(1 + Math.ceil(rowLength / text.length))
      .slice(start, start + rowLength);
    const palette = sql ? ["#73dafa", "#75fbd9"] : ["#81b9ff", "#c6a2ff"];
    ctx.fillStyle = row % 5 === 0 ? "#e6efff" : palette[row % 2]!;
    ctx.fillText(line, 0, row * 32 + 16);
  }
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
  gl.texParameteri(
    gl.TEXTURE_2D,
    gl.TEXTURE_MIN_FILTER,
    gl.LINEAR_MIPMAP_LINEAR,
  );
  gl.generateMipmap(gl.TEXTURE_2D);
}

const links = [...document.querySelectorAll<HTMLAnchorElement>(".controls a")];
const hint = document.getElementById("hint")!;
const effect = document.querySelector<HTMLButtonElement>("#effect")!;
const instructions = [
  "Tap the glass to send a ripple around the loop.",
  "Tap to scatter the particles and watch them regroup.",
  "Tap to turn TypeScript into SQL.",
];

await document.fonts.load('500 22px "Geist Mono"').catch(() => {});
animate(vertex, fragment, ({ gl, uniform, mesh, signal, request, trigger }) => {
  const study = uniform("study"),
    scale = uniform("scale"),
    conversion = uniform("conversion");
  let index = 0;
  let sql = false,
    progress = 0;
  const select = () => {
    index = Math.max(
      0,
      links.findIndex((link) => link.hash === location.hash),
    );
    for (const link of links) link.removeAttribute("aria-current");
    links[index]!.setAttribute("aria-current", "true");
    request();
  };
  select();
  window.addEventListener("hashchange", select, { signal });
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      const step = e.key === "ArrowRight" ? 1 : -1;
      location.hash = links[(index + step + links.length) % links.length]!.hash;
    },
    { signal },
  );
  effect.onclick = () => {
    if (index === 2) sql = !sql;
    else trigger();
  };
  textAtlas(gl);
  return (moving, dt) => {
    const action =
      index === 2 && sql
        ? "Tap to return to TypeScript."
        : instructions[index]!;
    const text = moving ? action : "Still preview";
    if (hint.textContent !== text) hint.textContent = text;
    if (effect.disabled === moving) effect.disabled = !moving;
    gl.uniform1i(study, index);
    if (index === 1) {
      gl.uniform1f(scale, gl.drawingBufferWidth / 600);
      gl.depthMask(false);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE);
      gl.drawArrays(gl.POINTS, 0, 56000);
    } else {
      if (index === 2) {
        progress = sql
          ? Math.min(1, progress + dt)
          : Math.max(0, progress - dt);
        gl.uniform1f(conversion, progress);
      }
      gl.blendFunc(gl.ONE, gl.ZERO);
      mesh();
    }
  };
});

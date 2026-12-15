import { field } from "./impulses";

const particles = 56000;
const turns = 56;
const segments = 256;

const vertex = `#version 300 es
precision highp float;
${field}
uniform vec2 tilt;
uniform vec3 magnet;
uniform float time, scale, wave, light;
out vec3 position;
out vec4 grain;
flat out int thread;
const float tau = 6.28318530718;

mat2 rotation(float a) {
  return mat2(cos(a), sin(a), -sin(a), cos(a));
}
vec3 view(vec3 p) {
  p.xz = rotation(.66*tilt.x + .076*sin(.47*time)) * p.xz;
  p.yz = rotation(.66*tilt.y + .084*cos(.39*time)) * p.yz;
  p.xy = rotation(.245 + .024*sin(.53*time)) * p.xy;
  return p;
}
void section(float u, out vec3 center, out vec3 side, out vec3 up) {
  float s = sin(u), c = cos(u);
  float d = 1. + .62*c*c;
  center = vec3(208.*s/d, -225.*s*c/d, 75.*c);
  vec3 tangent = normalize(vec3(
    208.*c*(d + 1.24*s*s),
    -225.*((c*c-s*s)*d + 1.24*s*s*c*c),
    -75.*s*d*d
  ));
  side = normalize(vec3(-tangent.y, tangent.x, 0.));
  up = cross(tangent,side);
}
float random(float n) {
  vec3 p = fract(n*vec3(.1031,.11369,.13787));
  p += dot(p,p.yzx+19.19);
  return fract((p.x+p.y)*p.z);
}
void main() {
  float id = float(gl_VertexID);
  vec2 uv = fract(vec2(random(id)+time*.023, random(id+9523.)));
  // On paper a translucent winding under the grains gives the loop a core.
  // One continuous spiral follows the same twist, projection and impulses.
  thread = int(gl_VertexID >= ${particles});
  if (thread == 1) {
    float turn = (id - ${particles}.) / ${segments}.;
    uv = vec2(fract(turn), turn / ${turns}.);
  }
  float u = uv.x*tau, v = uv.y*tau;
  vec3 center, side, up;
  section(u,center,side,up);
  float twist = u*2. + .23*time + .38*sin(u*3.-time*.43);

  // Project the moving loop before sampling the field, so a tap stays under
  // the pointer as the loop tilts. Saturate gently under repeated input.
  vec3 projected = view(center);
  vec3 force = tanh(1.65 * response(projected.xy*.87/(1.-projected.z/1450.)));
  float scatter = force.z;
  // Keep each speck's identity while the field disperses and reforms.
  float seed = random(id+38225.);
  float lane = floor(v*5.);
  float current = sin(lane*14.2 + u*6. - time*1.36);
  float spread = pow(seed,7.)*(.6+.4*current);
  float size = .94 + .07*current + spread*.72 + scatter*(seed*1.8-.5);
  if (thread == 1) {
    size = .89 + .045*sin(v*3. + u*5. - time*.84);
    v += .16*sin(3.*u-time*.56+v*2.);
  } else {
    v += spread + scatter*(random(id+433.)-.5)*4.;
  }
  float radius = (52. + 5.*cos(3.*u+.42*time))*size;
  float height = 28.*size;
  float zoom = .87 - .12*scatter;
  vec3 wide = cos(twist)*side + sin(twist)*up;
  vec3 slim = cos(twist)*up - sin(twist)*side;
  position = view(center + radius*cos(v)*wide + height*sin(v)*slim);
  position.xy += 30.*force.xy;
  float w = 1.-position.z/1450.;
  vec2 screen = position.xy*zoom/w;
  float star = thread == 1 ? 0. : pow(random(id+3145.),12.);
  // The lagging tilt and the pointer trace a short wake. Only nearby grains
  // follow it, and a tap releases them back into the scatter.
  float pull = 0.;
  if (magnet.z > .001) {
    vec2 target = mix(magnet.xy, tilt*vec2(600.,400.), seed*.85);
    vec2 delta = target-screen;
    pull = magnet.z*(1.-scatter)*exp(-dot(delta,delta)/5400.);
    screen += delta * pull * (.12 + star*1.28);
  }
  gl_Position = vec4(screen*w/vec2(300.,200.),-position.z/350.,w);

  // A successful query lights the moving particles without displacing them.
  float delta = (fract(uv.x-wave+.5)-.5)*21.;
  float flash = exp(-delta*delta)*(1.-smoothstep(.8,1.,wave)) + .4*scatter + pull*(.22+.65*star);
  float hue = .5+.5*sin(u);
  vec3 glow = mix(vec3(.14,.61,1.),vec3(.72,.38,1.),hue);
  glow += vec3(.36,.4,.25)*star + vec3(.5,.76,1.)*flash;
  grain = vec4(glow,(.37+star*.52+.35*flash)*(1.-spread*.7));
  gl_PointSize = max(1.,scale*(1.09+star*1.6+.53*flash));
  if (light > .5) {
    vec3 normal = view(normalize(.55*cos(v)*wide + sin(v)*slim));
    float facing = .5 + .5*dot(normal,vec3(-.36,.78,.51));
    vec3 shadow = mix(vec3(.025,.13,.78),vec3(.34,.04,.81),hue);
    vec3 dye = mix(vec3(.0,.62,1.),vec3(.73,.26,1.),hue);
    vec3 ink = mix(shadow,dye,smoothstep(.07,.91,facing));
    ink = mix(ink,vec3(.84,.97,1.),min(1.,.64*flash+.25*pow(facing,8.)));
    if (thread == 1) {
      grain = vec4(ink,.56*(1.-smoothstep(0.,.55,scatter)));
    } else {
      grain = vec4(ink,(.59+.3*star)*(1.-spread*.82));
      gl_PointSize = max(1.,scale*(1.72+star*1.34+.6*flash));
    }
  }
  vec2 edge = abs(gl_Position.xy/gl_Position.w);
  grain.a *= 1.-smoothstep(.9,1.,max(edge.x,edge.y));
}`;

const fragment = `#version 300 es
precision highp float;
in vec3 position;
in vec4 grain;
flat in int thread;
out vec4 pixel;
void main() {
  float depth = smoothstep(-106.,106.,position.z);
  float x = position.x/81.;
  float shade = 1. - .84*(1.-depth)*exp(-x*x);
  float glow = thread == 1 ? 1. : max(0.,1.-4.*dot(gl_PointCoord-.5,gl_PointCoord-.5));
  pixel = vec4(grain.rgb,grain.a*glow*shade*(.69+.68*depth));
}`;

export function drift(gl: WebGL2RenderingContext) {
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
    const message = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(message ?? "Could not link WebGL program");
  }
  gl.useProgram(program);
  gl.enable(gl.BLEND);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const time = uniform("time"),
    tilt = uniform("tilt"),
    magnet = uniform("magnet"),
    scale = uniform("scale"),
    wave = uniform("wave"),
    light = uniform("light"),
    displacement = uniform("displacement[0]");
  return (
    clock: number,
    x: number,
    y: number,
    pointer: Float32Array,
    progress: number,
    offsets?: Float32Array,
  ) => {
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(time, clock);
    gl.uniform2f(tilt, x, y);
    gl.uniform3fv(magnet, pointer);
    if (offsets) gl.uniform3fv(displacement, offsets);
    const paper = document.documentElement.dataset.theme === "light";
    gl.uniform1f(light, paper ? 1 : 0);
    gl.uniform1f(wave, progress);
    gl.uniform1f(scale, gl.drawingBufferWidth / 600);
    const blend = paper ? gl.ONE_MINUS_SRC_ALPHA : gl.ONE;
    gl.blendFuncSeparate(gl.SRC_ALPHA, blend, gl.ONE, blend);
    if (paper) gl.drawArrays(gl.LINE_STRIP, particles, turns * segments + 1);
    gl.drawArrays(gl.POINTS, 0, particles);
  };
}

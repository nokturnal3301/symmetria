import { curve } from "./filaments";
import type { Scene } from "./renderer";

const vertex = `${curve}
uniform float pulse, scale, wave, light;
out vec4 grain;
float random(float n) {
  vec3 p = fract(n*vec3(.1031,.11369,.13787));
  p += dot(p,p.yzx+19.19);
  return fract((p.x+p.y)*p.z);
}
void main() {
  float id = float(gl_VertexID);
  uv = fract(vec2(random(id)+time*.023, random(id+9523.)));
  float u = uv.x*tau, v = uv.y*tau;
  vec3 center, side, up;
  section(u,center,side,up);
  float twist = u*2. + .23*time + .38*sin(u*3.-time*.43);

  // Keep each speck's identity while the field disperses and reforms.
  float seed = random(id+38225.);
  float scatter = .5-.5*cos(tau*pulse);
  float lane = floor(v*5.);
  float current = sin(lane*14.2 + u*6. - time*1.36);
  float spread = pow(seed,7.)*(.6+.4*current);
  float size = .94 + .07*current + spread*.72 + scatter*(seed*1.8-.5);
  v += spread + scatter*(random(id+433.)-.5)*4.;
  float radius = (52. + 5.*cos(3.*u+.42*time))*size;
  float height = 28.*size;
  float zoom = .87 - .12*scatter;
  vec3 wide = cos(twist)*side + sin(twist)*up;
  vec3 slim = cos(twist)*up - sin(twist)*side;
  position = view(center + radius*cos(v)*wide + height*sin(v)*slim);
  gl_Position = vec4(position.xy*zoom/vec2(300.,200.),-position.z/350.,1.-position.z/1450.);

  // A successful query lights the moving particles without displacing them.
  float delta = (fract(uv.x-wave+.5)-.5)*21.;
  float flash = exp(-delta*delta)*(1.-smoothstep(.8,1.,wave));
  float star = pow(random(id+3145.),12.);
  float hue = .5+.5*sin(u);
  vec3 glow = mix(vec3(.16,.56,1.),vec3(.72,.38,1.),hue);
  glow += vec3(.36,.4,.25)*star + vec3(.5,.76,1.)*flash;
  vec3 ink = mix(vec3(.05,.34,.86),vec3(.54,.16,.91),hue);
  ink *= 1.-.48*star-.38*flash;
  grain = vec4(mix(glow,ink,light),(.37+star*.52+.35*flash)*(1.-spread*.7));
  gl_PointSize = max(1.,scale*(1.06+star*1.5+.53*flash))*(1.+.16*light);
}`;

const fragment = `#version 300 es
precision highp float;
in vec3 position;
in vec4 grain;
out vec4 pixel;
void main() {
  float depth = smoothstep(-106.,106.,position.z);
  float x = position.x/81.;
  float shade = 1. - .84*(1.-depth)*exp(-x*x);
  float glow = max(0.,1.-4.*dot(gl_PointCoord-.5,gl_PointCoord-.5));
  pixel = vec4(grain.rgb,grain.a*glow*shade*(.69+.68*depth));
}`;

export function drift({ gl, program }: Scene) {
  const { use, uniform } = program(vertex, fragment);
  const scale = uniform("scale"),
    wave = uniform("wave"),
    light = uniform("light");
  return (progress = 1) => {
    use();
    const paper = document.documentElement.dataset.theme === "light";
    gl.uniform1f(light, paper ? 1 : 0);
    gl.uniform1f(wave, progress);
    gl.uniform1f(scale, gl.drawingBufferWidth / 600);
    gl.depthMask(false);
    const blend = paper ? gl.ONE_MINUS_SRC_ALPHA : gl.ONE;
    gl.blendFuncSeparate(gl.SRC_ALPHA, blend, gl.ONE, blend);
    gl.drawArrays(gl.POINTS, 0, 56000);
  };
}

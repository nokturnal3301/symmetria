// A thick band and two finer windings share a closed space curve. The grid
// coordinates stay attached to the material as it twists under the lights.
export const vertex = `#version 300 es
precision highp float;
uniform vec2 grid;
uniform vec2 tilt;
uniform float time, opening;
uniform int firstLayer;
out vec3 position, normal;
out vec2 uv;
flat out int layer;
const float tau = 6.28318530718;

mat2 rotation(float a) {
  return mat2(cos(a), sin(a), -sin(a), cos(a));
}
vec3 view(vec3 p) {
  p.xz = rotation(tilt.x + .076*sin(.47*time)) * p.xz;
  p.yz = rotation(tilt.y + .084*cos(.39*time)) * p.yz;
  p.xy = rotation(.245 + .024*sin(.53*time)) * p.xy;
  return p;
}
void main() {
  layer = gl_InstanceID + firstLayer;
  float row = grid.y + 1.;
  uv = vec2(floor(float(gl_VertexID)/row), mod(float(gl_VertexID),row)) / grid;
  float u = tau * uv.x;
  float v = tau * uv.y;
  float s = sin(u), c = cos(u);
  float d = 1. + .62*c*c;
  vec3 center = vec3(208.*s/d, -225.*s*c/d, 75.*c);
  vec3 tangent = normalize(vec3(
    208.*c*(d + 1.24*s*s),
    -225.*((c*c-s*s)*d + 1.24*s*s*c*c),
    -75.*s*d*d
  ));
  vec3 side = normalize(vec3(-tangent.y, tangent.x, 0.));
  vec3 up = cross(tangent,side);
  float twist = u*2. + .34 + .38*sin(3.*u-.46*time) + .24*time;
  float width = 51. + 5.*cos(u*3. + .35*time);
  float thickness = 28. + 3.*sin(u*2. - .41*time);
  if (layer == 3) {
    twist = -u*3. + .42*time;
    width = 14. + 3.*cos(6.*u - 1.3*time);
    thickness = 9.;
  } else if (layer > 0) {
    float signOfBand = layer == 1 ? 1. : -1.;
    twist += signOfBand * (.68 + .38*cos(2.*u-.32*time));
    width += 11. + 14.*opening;
    thickness = 39.;
  }
  vec3 wide = cos(twist)*side + sin(twist)*up;
  vec3 slim = cos(twist)*up - sin(twist)*side;
  vec3 offset = wide*width*cos(v) + slim*thickness*sin(v);
  position = view(center + offset);
  normal = view(wide*cos(v)/width + slim*sin(v)/thickness);
  float w = 1.-position.z/1450.;
  gl_Position = vec4(position.xy*(.96-.048*opening)/vec2(300.,200.), -position.z/350., w);
}`;

export const fragment = `#version 300 es
precision highp float;
in vec3 position, normal;
in vec2 uv;
flat in int layer;
uniform float time, pulse, opening, light, scan;
out vec4 pixel;
const float tau = 6.28318530718;
float bell(float x) {return exp(-x*x);}

// Average narrow grooves as they recede below one pixel.
float thread(float x, float width) {
  float aa = max(.001, fwidth(x));
  float edge = abs(fract(x+.5)-.5);
  float line = 1.-smoothstep(width-aa*.5,width+aa*.5,edge);
  return mix(line,2.*width,smoothstep(.44,1.,aa));
}
// A handful of running highlights follow individual strands, not the screen.
// Their speeds and starting points are staggered around the two windings.
vec2 signals(float u, float v, float wake) {
  float q = 6.*v;
  float lane = mod(floor(q+.5),6.) + float(layer)*6.;
  float seed = fract(lane*.618034);
  float delta = fract(time*(.059+.065*seed) + seed*2.31 - u + .5)-.5;
  float line = thread(q,.014);
  float dist = fract(q+.5)-.5;
  float head = bell(delta*440.) * bell(dist*16.);
  float trail = smoothstep(-.001,.002,delta) * exp(-max(0.,delta)*34.);
  float halo = bell(delta*110.) * bell(dist*6.);
  return vec2(line*(.22+trail*1.45+wake)+head, halo*.37);
}
void main() {
  vec3 n = normalize(normal);
  float u = uv.x, v = uv.y;
  float depth = smoothstep(-106.,105.,position.z);
  float hue = smoothstep(-216.,220.,position.x + 40.*n.y);
  vec3 dye = mix(vec3(.23,.57,1.),vec3(.65,.39,1.),hue);
  dye += vec3(.07,.045,.12)*cos(tau*v*4.);
  vec3 pearl = mix(vec3(.59,.91,1.),vec3(.93,.81,1.),hue);
  float frame = pulse*1.08;
  float wake = bell((fract(u-frame+.5)-.5)*22.)*(1.-smoothstep(.72,1.,pulse));
  float flow = u - .052*time;
  float glint = bell((fract(3.*flow+.2*sin(tau*v*3.))-.5)*13.);
  float overpass = 1. - .82*(1.-depth)*bell(position.x/85.);
  float sunlight = clamp(dot(n,normalize(vec3(-.3,.86,.5))),0.,1.);
  float rim = pow(1.-abs(n.z),3.);
  float soft = .29 + .4*depth + .49*sunlight;
  float glimmer = pow(sunlight,12.)+.62*bell((n.y+.33)*6.);
  float shine = .52*glimmer+.46*rim+.3*glint+.58*wake;
  vec2 streak = signals(u,v,wake);
  float reveal = smoothstep(-.14,.14,scan*1.32-.16-(.5+position.x/565.));
  float sweep = 4.*reveal*(1.-reveal);
  if (layer == 3) {
    float fiber = thread(26.*v,.18);
    float data = bell((fract(7.*flow+.12*sin(tau*v*3.))-.5)*5.);
    vec3 beam = mix(dye,vec3(.38,1.,.98),.46);
    vec3 color = beam*(.3+fiber*.85) + pearl*(rim*.5+data*.72+wake+streak.x);
    vec3 ink = dye*.45 + pearl*(fiber*.45+data*.34+wake*.62+rim*.35);
    pixel = vec4(mix(color,ink,light),reveal*overpass);
  } else if (layer == 0) {
    float wires = thread(114.*v,.19);
    float seam = thread(12.*v,.038);
    float braid = .76+.24*cos(tau*(v*6.+.15*sin(tau*flow*3.)));
    vec3 base = dye*soft*braid + pearl*shine;
    vec3 color = (.2+.83*wires)*base + seam*(.15+.42*glimmer)*pearl;
    color += .13*pearl*rim+.17*glimmer*pearl+.18*wake*dye;
    color += (streak.x+streak.y)*pearl;
    color *= overpass;
    color = mix(color, .89 - .7*(1.-.8*dye)*(.48+soft)*(.48+wires) + .22*shine + .33*streak.x, light);
    pixel = vec4(color,1.);
    if (scan > 0.) {
      float rings = thread(u*42.,.026);
      float dots = thread(u*172.-time*2.,.14)*thread(v*52.,.14);
      vec3 lattice = mix(dye,pearl,.28+.58*glint);
      float opacity = (.044 + .62*rings + .92*dots + .29*seam + .28*rim + .8*streak.x + wake*.65)*overpass;
      color = mix(color, mix(lattice,.58*dye,light),reveal);
      pixel = vec4(color+sweep*pearl*.52,mix(1.,min(1.,opacity),reveal));
    }
  } else {
    float wires = thread(52.*v,.085);
    float fade = pow(abs(cos(tau*v)),5.);
    float energy = (.19+.43*depth+.22*opening)*overpass;
    vec3 color = dye*.78 + pearl*(shine+.14+streak.x);
    float alpha = (wires*fade*(.62-.32*reveal) + streak.x*1.65 + streak.y)*energy;
    pixel = vec4(mix(color,.49*dye,light),clamp(alpha,0.,1.));
  }
}`;

// A small, self-contained turntable for the product site. Build the mesh once
// and keep it on the GPU while the visitor changes views.
const TAU = 2 * Math.PI;
const rad = Math.PI / 180;
const vertex = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
layout(location=2) in float material;
uniform mat3 rotation;
uniform vec2 scale;
out vec3 n;
out vec3 p;
out vec3 objectPoint;
flat out int surface;
void main() {
  p = rotation * position;
  n = rotation * normal;
  surface = int(material);
  objectPoint = position + vec3(0.,.063,.34);
  float distance = 10.0-p.z;
  gl_Position = vec4(p.xy * scale * 10.0, -p.z*1.8, distance);
}`;

const fragment = `#version 300 es
precision highp float;
in vec3 n;
in vec3 p;
in vec3 objectPoint;
flat in int surface;
uniform bool lines;
uniform bool light;
out vec4 result;

float boxLight(vec3 ray, vec3 center, vec2 size, float blur) {
  vec3 z=normalize(center);
  vec3 x=normalize(cross(vec3(0.,1.,0.),z));
  vec3 y=cross(z,x);
  vec2 uv=vec2(dot(ray,x),dot(ray,y)) / max(.01,dot(ray,z));
  vec2 d=(abs(uv)-size);
  return 1.-smoothstep(-blur,blur,max(d.x,d.y));
}
void main() {
  vec3 N=normalize(n);
  vec3 V=normalize(vec3(0.,0.,10.)-p);
  if (lines) {
    result=vec4(mix(light ? vec3(.015,.12,.41) : vec3(.31,.65,1.),
                    light ? vec3(.05,.30,.67) : vec3(.87,.97,1.),max(0.,N.y)),1.);
    return;
  }
  vec3 R=reflect(-V,N);
  float rim=pow(1.-clamp(dot(V,N),0.,1.),3.);
  vec3 key=normalize(vec3(-.48,.84,.78));
  float k=dot(N,key);
  float fill=dot(N,normalize(vec3(.72,.05,.4)));
  float ao=1.;
  vec3 q=objectPoint;
  float lensRadius=length(q.xy-vec2(.14,-.11));
  if(q.z>.27 && q.z<.66) ao*=mix(.57,1.,smoothstep(.87,1.21,lensRadius));
  if(q.y>.96 && q.y<1.13) ao*=.68+.32*smoothstep(.27,.5,length(vec2(abs(q.x)-1.29,q.z)));
  vec3 albedo=vec3(.84,.764,.68);
  float gloss=.13;
  float spec=.12;
  bool metal=surface==3;
  if(surface==1) {albedo=vec3(1.,.142,.008);spec=.036;gloss=.21;}
  if(surface==2) {albedo=vec3(.022,.031,.052);spec=.135;gloss=.095;}
  if(metal) {albedo=vec3(.24,.31,.43);gloss=.054;spec=.86;}
  if(surface==4) {albedo=vec3(.003,.009,.024);spec=.055;gloss=.20;}
  if(surface==5) {albedo=vec3(.004,.022,.115);spec=.55;gloss=.025;}
  if(surface==6) {albedo=vec3(.015,.84,.66);spec=.55;gloss=.04;}
  if(surface==7) {albedo=vec3(.007,.012,.025);spec=.36;gloss=.04;}
  vec3 env=mix(vec3(.052,.089,.18),vec3(.83,.91,1.),smoothstep(.18,.88,R.y));
  env+=vec3(.43,.53,.8)*smoothstep(.52,1.,-R.y);
  env+=boxLight(R,vec3(-.63,.87,.58),vec2(.64,.24),gloss)*1.9;
  env+=boxLight(R,vec3(-1.,.18,-.65),vec2(.27,.79),gloss)*vec3(.96,1.25,1.8);
  env+=boxLight(R,vec3(.98,.55,-.07),vec2(.18,.83),gloss)*vec3(1.34,1.54,1.97);
  env+=boxLight(R,vec3(.05,.38,-.94),vec2(.82,.31),gloss)*1.8;
  vec3 diffuse=vec3(.46,.51,.6)+max(0.,k)*vec3(.84,.80,.73)+.28*max(0.,fill);
  diffuse*=.94+.06*N.y;
  if(surface==1) diffuse+=vec3(.33,.21,.06);
  vec3 color=albedo*diffuse + env*(spec+.22*rim);
  if(surface==5 && q.z>1.68){
    vec2 uv=q.xy-vec2(.14,-.11);
    color=mix(vec3(.002,.005,.028),vec3(.025,.11,.53),smoothstep(.16,.346,lensRadius));
    color+=env*vec3(.18,.33,.75)*.33;
    color+=vec3(.15,.6,.86)*exp(-42.*abs(lensRadius-.307))*.67;
    color+=vec3(.12,.06,.42)*max(0.,-R.y)*.26;
    color+=vec3(.27,.52,.66)*exp(-230.*dot(uv-vec2(-.12,.10),uv-vec2(-.12,.10)));
  }
  if (surface>=8) {
    // Cool earth bounce under the suit, a warm sun and a narrow blue edge light.
    ao=1.;
    vec3 sun=normalize(vec3(-.63,.78,.36));
    float lum=max(0.,dot(N,sun));
    vec3 sky=vec3(.12,.24,.55)*(.52+.38*N.y);
    vec3 bounce=vec3(.20,.36,.73)*pow(max(-N.y,0.),2.);
    vec3 edge=vec3(.24,.64,1.55)*pow(max(0.,dot(N,normalize(vec3(.8,.25,-.45)))),4.);
    vec3 lighting=sky+bounce+lum*vec3(1.12,1.05,.88)+vec3(.055,.06,.085);
    vec3 cloth=vec3(.93,.93,.91);
    if(surface==9) cloth=vec3(.014,.023,.041);
    if(surface==10) cloth=vec3(1.,.112,.007);
    if(surface==11) cloth=vec3(.015,.105,.85);
    if(surface==12) cloth=vec3(.23,.32,.45);
    color=cloth*lighting+.013*env+edge*.51+rim*vec3(.08,.23,.68);
    if(surface==10) color+=vec3(.32,.013,0.);
    if(surface==12) color+=env*.41;
    if(surface==13) color=vec3(.16,.85,1.6);
    if(surface==14) {
      // Concave reflections of the horizon on the convex, multilayer gold visor.
      float h=R.y+.24-.22*R.x*R.x;
      float horizon=exp(-abs(h)*26.);
      float haze=smoothstep(-.01,.016,h);
      float streak=pow(abs(sin(R.x*13.+.83*sin(R.x*17.)+R.y*62.)),6.);
      vec3 earth=vec3(.027,.01,.006)+vec3(.58,.088,.012)*exp(-abs(h)*3.)*(.77+.22*streak);
      vec3 space=mix(vec3(.52,.083,.006),vec3(.008,.003,.01),smoothstep(.0,.72,h));
      color=mix(earth,space,haze)+horizon*vec3(1.35,.7,.2);
      color+=vec3(.65,.14,.014)*pow(abs(R.x),5.);
      color+=boxLight(R,vec3(-.98,.76,-.06),vec2(.47,.10),.042)*vec3(2.,1.6,.9);
      color+=boxLight(R,vec3(.85,.52,.24),vec2(.15,.48),.09)*vec3(.58,.2,.027);
      color+=vec3(1.,.64,.23)*pow(max(0.,dot(R,sun)),64.)*3.;
      color+=vec3(.21,.41,.8)*rim*.74;
    }
    if (surface==15) {
      color=env*vec3(.94,.95,1.)+.022;
      color+=vec3(1.,.28,.055)*smoothstep(.12,.83,-R.x)*smoothstep(.25,1.,-R.y);
      color+=vec3(.02,.23,1.7)*pow(abs(R.x),6.);
    }
    if(surface<12){
      float noise=fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711,.00584))));
      color*=.936+noise*.128;
    }
  }
  if(surface==1 || surface==4) {
    // A restrained stipple on the rubber grip and orange body wrap.
    float grain=fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711,.00584))));
    color*=.93+grain*.14;
  }
  result=vec4(pow(max(color*ao,vec3(0.)),vec3(.4545)),1.);
}`;

// Positions in model space. +Z points out of the lens.
function geometry(model) {
  const vertices = [],
    triangles = [],
    edges = [];
  function grid(m, u, v, point) {
    const start = vertices.length / 7;
    for (let j = 0; j <= v; j++) {
      for (let i = 0; i <= u; i++) {
        const [x, y, z, nx, ny, nz] = point(i / u, j / v, i, j);
        vertices.push(x, y, z, nx, ny, nz, m);
        const a = start + j * (u + 1) + i,
          b = a + u + 1;
        if (i < u && j < v) triangles.push(a, b, a + 1, b, b + 1, a + 1);
        if (i < u) edges.push(a, a + 1);
        if (j < v) edges.push(a, b);
      }
    }
  }

  // Project a gridded cuboid onto a rounded inner shell.
  function box(w, h, d, r, m, x, y, z, angle = 0, steps = 4) {
    r = Math.min(r, w * 0.49, h * 0.49, d * 0.49);
    const half = [w / 2, h / 2, d / 2],
      c = Math.cos(angle),
      s = Math.sin(angle);
    const inner = half.map((a) => a - r);
    const size = steps * 2 + 1;
    for (let axis = 0; axis < 3; axis++)
      for (const sign of [-1, 1]) {
        grid(m, size, size, (_, __, i, j) => {
          const q = [0, 0, 0];
          q[axis] = half[axis] * sign;
          for (const [index, offset] of [
            [i, 1],
            [j, 2],
          ]) {
            const k = (axis + offset) % 3;
            q[k] = index <= steps ? -half[k] + (r * index) / steps : half[k] - (r * (size - index)) / steps;
          }
          const center = q.map((a, k) => Math.max(-inner[k], Math.min(a, inner[k])));
          const delta = q.map((a, k) => a - center[k]);
          const len = Math.hypot(...delta);
          const [nx, ny, nz] = delta.map((a) => a / len);
          const px = center[0] + r * nx,
            py = center[1] + r * ny;
          return [
            x + c * px - s * py,
            y + s * px + c * py,
            z + center[2] + r * nz,
            c * nx - s * ny,
            s * nx + c * ny,
            nz,
          ];
        });
      }
  }
  // Revolve the profile around the lens, top dial or strap attachment.
  function turn(profile, m, x, y, z, axis = "z", sides = 80) {
    grid(m, sides, profile.length - 1, (u, _, i, j) => {
      const [r, t, a, b] = profile[j];
      const c = Math.cos(TAU * u),
        s = Math.sin(TAU * u);
      if (axis === "y") return [x + c * r, y + t, z + s * r, c * a, b, s * a];
      if (axis === "x") return [x + t, y + c * r, z + s * r, b, c * a, s * a];
      return [x + c * r, y + s * r, z + t, c * a, s * a, b];
    });
  }
  function drum(r, d, m, x, y, z, axis = "z", sides = 80) {
    const t = d / 2,
      b = Math.min(0.012, t * 0.4, r * 0.1);
    turn(
      [
        [0, -t, 0, -1],
        [r - b, -t, 0, -1],
        [r, -t + b, 1, 0],
        [r, t - b, 1, 0],
        [r - b, t, 0, 1],
        [0, t, 0, 1],
      ],
      m,
      x,
      y,
      z,
      axis,
      sides,
    );
  }
  function ring(r, t, m, x, y, z) {
    turn(
      Array.from({ length: 11 }, (_, i) => {
        const a = (TAU * i) / 10;
        return [r + Math.cos(a) * t, t * Math.sin(a), Math.cos(a), Math.sin(a)];
      }),
      m,
      x,
      y,
      z,
    );
  }

  const mesh = { vertices, triangles, edges };
  if (model === "Aster") {
    astronaut(grid, box, drum, ring, vertices);
    return mesh;
  }
  if (model === "Flux") {
    knot(grid);
    return mesh;
  }
  box(3.5, 2.22, 1.24, 0.28, 0, 0, 0, 0);
  box(3.53, 1.61, 1.28, 0.21, 1, 0, -0.17, 0);
  box(3.08, 0.085, 0.98, 0.04, 3, 0, -1.1, 0);
  box(0.57, 1.63, 0.49, 0.18, 2, -1.4, -0.165, 0.55);
  for (let i = 0; i < 8; i++) box(0.027, 1.3, 0.07, 0.013, 4, -1.585 + i * 0.053, -0.165, 0.77, 0, 1);
  for (const x of [-1.29, 1.29]) {
    drum(0.326, 0.055, 2, x, 1.107, 0, "y");
    drum(0.293, 0.15, 3, x, 1.205, 0, "y");
    for (let j = 0; j < 40; j++) {
      const a = (j * TAU) / 40;
      drum(0.014, 0.112, 2, x + 0.291 * Math.cos(a), 1.205, 0.291 * Math.sin(a), "y", 6);
    }
    drum(0.245, 0.015, 2, x, 1.283, 0, "y");
    drum(0.193, 0.035, x < 0 ? 1 : 0, x, 1.3, 0, "y");
  }
  box(1.04, 0.21, 0.65, 0.07, 2, 0, 1.108, -0.08);
  box(0.8, 0.055, 0.62, 0.02, 3, 0, 1.22, -0.08);
  for (const x of [-0.295, 0.295]) box(0.17, 0.07, 0.63, 0.02, 2, x, 1.245, -0.08);
  box(0.64, 0.32, 0.1, 0.08, 2, 1.19, 0.847, 0.625);
  box(0.43, 0.205, 0.09, 0.06, 5, 1.19, 0.847, 0.66);
  box(0.89, 0.2, 0.08, 0.072, 3, -1.06, 0.835, 0.63);
  for (let i = 0; i < 18; i++) box(0.026, 0.135, 0.034, 0.012, 0, -1.422 + 0.043 * i, 0.835, 0.68, 0, 1);
  drum(0.087, 0.075, 2, 0.675, 0.836, 0.625);
  drum(0.054, 0.09, 6, 0.675, 0.836, 0.63);
  const x = 0.14,
    y = -0.11;
  for (const [r, d, m, z] of [
    [0.974, 0.135, 3, 0.68],
    [0.911, 0.22, 2, 0.8],
    [0.898, 0.18, 3, 0.997],
    [0.87, 0.42, 4, 1.282],
    [0.878, 0.16, 2, 1.535],
    [0.755, 0.04, 3, 1.613],
    [0.728, 0.05, 4, 1.633],
    [0.579, 0.022, 5, 1.657],
    [0.45, 0.024, 7, 1.68],
    [0.375, 0.046, 4, 1.71],
  ])
    drum(r, d, m, x, y, z);
  for (let i = 0; i < 112; i++) {
    const a = (i * TAU) / 112;
    box(0.027, 0.044, 0.312, 0.009, 2, x + 0.871 * Math.sin(a), y + 0.871 * Math.cos(a), 1.288, -a, 1);
  }
  for (const [r, t, m, z] of [
    [0.96, 0.024, 0, 0.727],
    [0.905, 0.025, 1, 0.93],
    [0.89, 0.018, 2, 1.007],
    [0.874, 0.012, 1, 1.505],
    [0.867, 0.015, 3, 1.607],
    [0.784, 0.012, 0, 1.62],
    [0.659, 0.025, 2, 1.653],
    [0.58, 0.015, 3, 1.669],
    [0.47, 0.015, 4, 1.68],
    [0.354, 0.01, 6, 1.73],
  ])
    ring(r, t, m, x, y, z);
  turn(
    Array.from({ length: 18 }, (_, i) => {
      const a = (Math.PI * 0.5 * i) / 17;
      return [0.34 * Math.sin(a), 0.098 * Math.cos(a), 0.29 * Math.sin(a), Math.cos(a)];
    }),
    5,
    x,
    y,
    1.717,
  );
  for (const side of [-1, 1]) {
    box(0.36, 0.24, 0.36, 0.108, 3, side * 1.74, 0.531, 0);
    drum(0.108, 0.08, 2, side * 1.907, 0.53, 0, "x", 32);
    drum(0.066, 0.09, 3, side * 1.91, 0.53, 0, "x", 32);
  }
  // Rear display, viewfinder and thumb controls are visible on rotation.
  box(2.38, 1.52, 0.14, 0.07, 2, 0.25, -0.16, -0.656);
  box(2.21, 1.35, 0.055, 0.023, 7, 0.25, -0.16, -0.721);
  box(0.64, 0.32, 0.12, 0.06, 2, 1.19, 0.847, -0.625);
  box(0.45, 0.2, 0.12, 0.046, 5, 1.19, 0.847, -0.642);
  drum(0.27, 0.094, 2, -1.295, -0.19, -0.661);
  drum(0.156, 0.115, 3, -1.295, -0.19, -0.691);
  for (const dx of [-0.15, 0.15]) drum(0.08, 0.1, 2, -1.295 + dx, 0.337, -0.659);
  for (let i = 0; i < vertices.length; i += 7) {
    vertices[i + 1] -= 0.063;
    vertices[i + 2] -= 0.34;
  }
  return mesh;
}

// Local transforms let each articulated part have its own pivot, including the suit seams.
function astronaut(grid, box, drum, ring, vertices) {
  const white = 8, black = 9, orange = 10, blue = 11, alloy = 12;
  function group(x, y, z, roll, tilt, yaw, build) {
    const start = vertices.length;
    build();
    const c = Math.cos(roll), s = Math.sin(roll), a = Math.cos(tilt), b = Math.sin(tilt);
    const f = Math.cos(yaw), g = Math.sin(yaw);
    for (let i = start; i < vertices.length; i += 7) {
      for (const j of [i, i + 3]) {
        const u = vertices[j], v = vertices[j + 1], w = vertices[j + 2];
        const h = a * v - b * w, k = b * v + a * w;
        const l = f * u + g * k;
        vertices[j] = c * l - s * h + (j === i ? x : 0);
        vertices[j + 1] = s * l + c * h + (j === i ? y : 0);
        vertices[j + 2] = f * k - g * u + (j === i ? z : 0);
      }
    }
  }
  function oval(x, y, z, rx, ry, rz, m, steps = 24) {
    grid(m, steps, steps / 2, (u, v) => {
      const p = TAU * u, q = Math.PI * (v - 0.5);
      const i = Math.cos(p) * Math.cos(q), j = Math.sin(q), k = Math.sin(p) * Math.cos(q);
      return [x + rx * i, y + ry * j, z + rz * k, i / rx, j / ry, k / rz];
    });
  }
  // Wrinkles run across each sleeve and turn around its axis.
  function fabric(r, length, m) {
    const folds = (t, a) => {
      const phi = t * 28 + 1.35 * Math.cos(3 * a + t * 6) + 0.6 * Math.sin(5 * a);
      return r * (0.88 + 0.14 * Math.sin(Math.PI * t) + 0.042 * Math.sin(phi) + 0.016 * Math.cos(phi * 1.8));
    };
    grid(m, 32, 36, (u, v) => {
      const angle = TAU * u, x = Math.cos(angle), z = Math.sin(angle);
      const radius = folds(v, angle);
      const slope = (folds(v + 0.001, angle) - folds(v - 0.001, angle)) / (length * 0.002);
      return [radius * x, -v * length, radius * z, x, slope, z];
    });
  }
  function band(r, h, y, m) {
    drum(r, h, m, 0, y, 0, "y", 40);
  }
  function pack() {
    box(0.94, 1.18, 0.47, 0.11, white, 0, 0.02, -0.43);
    box(0.91, 1.12, 0.17, 0.06, black, 0, 0.02, -0.626);
    box(0.86, 1.08, 0.19, 0.06, white, 0, 0.02, -0.65);
    box(0.87, 0.12, 0.2, 0.03, orange, 0, -0.25, -0.655);
    for (let i = 0; i < 6; i++) box(0.41, 0.024, 0.04, 0.01, black, 0, 0.12 + i * 0.047, -0.74, 0, 1);
    for (const side of [-1, 1]) {
      box(0.16, 0.83, 0.3, 0.055, alloy, 0.455 * side, 0, -0.46);
      box(0.18, 0.59, 0.31, 0.055, white, 0.46 * side, 0, -0.46);
    }
  }
  function helmet() {
    oval(0, 0, -0.035, 0.62, 0.601, 0.60, white, 72);
    // Share exact edge loops across materials so the curved visor has a clean rim.
    const shell = [
      [0, .762], [.22, .747], [.45, .692], [.65, .61], [.8, .522], [.9, .443],
      [.946, .39], [.953, .396], [.981, .38], [1, .339], [1.008, .324],
      [1.027, .314], [1.042, .245], [1.036, .131], [.93, -.028],
    ];
    function cap(from, to, material) {
      grid(material, 96, to - from, (u, _, i, j) => {
        const k = from + j, [r, depth] = shell[k];
        const [r0, z0] = shell[Math.max(0, k - 1)];
        const [r1, z1] = shell[Math.min(k + 1, shell.length - 1)];
        const x = Math.cos(TAU * u), y = Math.sin(TAU * u);
        const dz = k ? z0 - z1 : 0;
        return [x * r * .57, y * r * .493 - .024, depth, x * dz / .57, y * dz / .493, r1 - r0];
      });
    }
    cap(0, 6, 14);
    cap(6, 7, alloy);
    cap(7, 11, black);
    cap(11, 14, alloy);
    for (const side of [-1, 1]) {
      const x = side * 0.58;
      drum(0.196, 0.109, black, x, 0, -0.025, "x", 48);
      drum(0.164, 0.117, orange, x + side * 0.02, 0, -0.025, "x", 48);
      drum(0.134, 0.103, white, x + side * 0.052, 0, -0.025, "x", 48);
      drum(0.06, 0.02, alloy, x + side * 0.102, 0, -0.025, "x", 32);
      box(0.167, 0.173, 0.35, 0.05, white, x * 0.89, 0.267, 0.002, -side * 0.51);
      box(0.113, 0.105, 0.063, 0.026, black, x * 0.9, 0.267, 0.175, -side * 0.51);
      drum(0.033, 0.02, 13, x * 0.9, 0.267, 0.21, "z", 24);
    }
    box(0.3, 0.043, 0.221, 0.017, white, 0, 0.584, -0.041);
    box(0.17, 0.015, 0.099, 0.007, black, 0, 0.608, -0.05);
  }
  function arm(side) {
    oval(0, 0, 0, 0.222, 0.235, 0.24, white);
    fabric(0.199, 0.57, white);
    band(0.221, 0.062, -0.123, black);
    band(0.219, 0.025, -0.166, alloy);
    band(0.219, 0.094, -0.315, orange);
    band(0.213, 0.013, -0.394, black);
    box(0.156, 0.175, 0.038, 0.016, white, 0, -0.31, 0.2);
    box(0.119, 0.086, 0.024, 0.01, blue, 0, -0.306, 0.22);
    for (let i = 0; i < 3; i++) box(0.082, 0.009, 0.01, 0.003, white, 0, -0.287 - i * 0.022, 0.235, 0, 1);
    group(0, -0.53, 0, side * 0.38, -0.47, 0, () => {
      oval(0, 0, 0, 0.18, 0.19, 0.19, black);
      fabric(0.177, 0.464, white);
      band(0.185, 0.064, -0.417, black);
      band(0.185, 0.033, -0.459, orange);
      band(0.182, 0.042, -0.494, alloy);
      group(0, -0.518, 0, -side * 0.12, 0.38, -side * 0.31, () => {
        oval(0, -0.094, 0, 0.145, 0.148, 0.102, white);
        oval(0, -0.117, 0.061, 0.128, 0.122, 0.056, black);
        for (let i = 0; i < 4; i++) {
          group(-side * (i - 1.5) * 0.064, -0.169, 0, -side * (i - 1.5) * 0.13, -0.29, 0, () => {
            const h = [0.121, 0.132, 0.124, 0.098][i];
            oval(0, -h * 0.6, 0, 0.036, h, 0.049, white, 16);
            oval(0, -h * 1.42, 0.02, 0.034, 0.05, 0.042, black, 16);
          });
        }
        group(0.121 * side, -0.088, 0.045, side * 0.84, -0.44, 0, () => {
          oval(0, -0.04, 0, 0.055, 0.092, 0.061, white, 16);
          oval(0, -0.112, 0.022, 0.046, 0.045, 0.045, black, 16);
        });
      });
    });
  }
  function leg(side) {
    oval(0, 0, 0, 0.24, 0.254, 0.26, white);
    fabric(0.237, 0.55, white);
    band(0.255, 0.075, -0.149, black);
    band(0.258, 0.036, -0.203, orange);
    box(0.267, 0.254, 0.118, 0.047, white, side * 0.077, -0.316, 0.19);
    box(0.24, 0.052, 0.087, 0.025, alloy, side * 0.077, -0.254, 0.226);
    group(0, -0.55, 0, side * 0.07, side < 0 ? 0.81 : 1.26, 0, () => {
      oval(0, 0, 0, 0.21, 0.225, 0.233, black);
      box(0.308, 0.282, 0.175, 0.085, white, 0, 0.015, 0.197);
      fabric(0.209, 0.484, white);
      band(0.232, 0.047, -0.304, orange);
      band(0.228, 0.09, -0.401, black);
      box(0.42, 0.358, 0.567, 0.144, white, 0, -0.584, 0.065);
      box(0.443, 0.184, 0.62, 0.086, black, 0, -0.704, 0.072);
      box(0.442, 0.045, 0.586, 0.02, alloy, 0, -0.693, 0.069);
      for (let i = 0; i < 8; i++) box(0.364, 0.04, 0.047, 0.015, black, 0, -0.794, i * 0.067 - 0.168, 0, 1);
    });
  }
  group(0, 0.065, 0, -0.43, -0.06, 0, () => {
    pack();
    oval(0, -0.136, 0, 0.48, 0.69, 0.369, white);
    box(0.891, 0.868, 0.704, 0.258, white, 0, 0, 0);
    band(0.421, 0.11, 0.4, black);
    band(0.446, 0.042, 0.463, alloy);
    group(0, 0.948, 0, 0.08, -0.12, 0.24, helmet);
    box(0.91, 0.134, 0.665, 0.062, black, 0, -0.41, 0);
    box(0.547, 0.395, 0.123, 0.06, alloy, 0, 0.046, 0.351);
    box(0.51, 0.36, 0.144, 0.04, white, 0, 0.046, 0.381);
    box(0.422, 0.171, 0.037, 0.015, black, 0, 0.096, 0.456);
    box(0.127, 0.085, 0.024, 0.01, 13, -0.107, 0.096, 0.475);
    for (let i = 0; i < 4; i++) {
      box(0.062, 0.052, 0.026, 0.01, i < 2 ? orange : black, i * 0.091 - 0.137, -0.061, 0.456);
      box(0.118, 0.009, 0.012, 0.004, alloy, 0.107, 0.052 + i * 0.03, 0.475, 0, 1);
    }
    for (const side of [-1, 1]) {
      group(side * 0.449, 0.207, 0, side < 0 ? -1.23 : 1.94, -0.18, 0, () => arm(side));
      group(side * 0.231, -0.571, 0, side * (side < 0 ? 0.35 : 0.64), side < 0 ? -0.65 : -0.91, 0, () => leg(side));
      box(0.092, 0.442, 0.16, 0.037, black, side * 0.329, 0.116, 0.226, -side * 0.13);
      box(0.103, 0.089, 0.087, 0.018, alloy, side * 0.333, 0.11, 0.307);
      box(0.215, 0.177, 0.095, 0.027, white, side * 0.212, -0.39, 0.339);
      drum(0.076, 0.063, black, side * 0.212, -0.39, 0.401);
      ring(0.054, 0.012, side < 0 ? blue : orange, side * 0.212, -0.39, 0.438);
    }
  });
}

// A trefoil with a parallel cross section around the tube.
function knot(grid) {
  function path(t) {
    const r = 1.05 + 0.37 * Math.cos(3 * t);
    return [r * Math.cos(2 * t), r * Math.sin(2 * t), 0.56 * Math.sin(3 * t)];
  }
  grid(15, 240, 32, (u, v) => {
    const t = u * TAU;
    const center = path(t);
    const delta = path(t + 0.0001).map((x, i) => x - center[i]);
    const [x, y, z] = delta.map(d => d / Math.hypot(...delta));
    const a = Math.cos(v * TAU) / Math.hypot(x, y);
    const b = Math.sin(v * TAU) / Math.hypot(x, y);
    const n = [-y * a - z * x * b, x * a - z * y * b, (x * x + y * y) * b];
    return [...center.map((p, i) => p + 0.335 * n[i]), ...n];
  });
}

export function modelRenderer(canvas) {
  const gl = canvas.getContext("webgl2", { antialias: true, alpha: true });
  if (!gl) throw Error("WebGL 2 unavailable");
  const program = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  gl.enable(gl.DEPTH_TEST);
  let current, faces, segments;
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  for (const [index, size, offset] of [
    [0, 3, 0],
    [1, 3, 12],
    [2, 1, 24],
  ]) {
    gl.vertexAttribPointer(index, size, gl.FLOAT, false, 28, offset);
    gl.enableVertexAttribArray(index);
  }
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  function load(model) {
    const { vertices, triangles, edges } = geometry(model);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(triangles.concat(edges)), gl.STATIC_DRAW);
    faces = triangles.length;
    segments = edges.length;
    current = model;
  }
  const uniform = (name) => gl.getUniformLocation(program, name);
  const rotation = uniform("rotation"),
    scale = uniform("scale"),
    lines = uniform("lines"),
    light = uniform("light");
  return (model, yaw, pitch, wireFraction, bright) => {
    if (model !== current) load(model);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const c = Math.cos(yaw * rad),
      s = Math.sin(yaw * rad),
      a = Math.cos(pitch * rad),
      b = Math.sin(pitch * rad);
    gl.uniformMatrix3fv(rotation, false, [c, b * s, -a * s, 0, a, b, s, -b * c, a * c]);
    const unit = Math.min(canvas.width, canvas.height) / (model === "Aster" ? 4.48 : 4.64);
    gl.uniform2f(scale, (2 * unit) / canvas.width, (2 * unit) / canvas.height);
    gl.uniform1i(light, bright);
    // The optional wipe shares the geometry and camera across both halves.
    const cut = Math.round(canvas.width * wireFraction);
    if (cut > 0) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, cut, canvas.height);
      gl.uniform1i(lines, true);
      // Hide edges on the far side without filling the transparent background.
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(1, 1);
      gl.colorMask(false, false, false, false);
      gl.drawElements(gl.TRIANGLES, faces, gl.UNSIGNED_INT, 0);
      gl.colorMask(true, true, true, true);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.drawElements(gl.LINES, segments, gl.UNSIGNED_INT, faces * 4);
    }
    if (cut < canvas.width) {
      if (cut > 0) gl.scissor(cut, 0, canvas.width - cut, canvas.height);
      gl.uniform1i(lines, false);
      gl.drawElements(gl.TRIANGLES, faces, gl.UNSIGNED_INT, 0);
    }
    gl.disable(gl.SCISSOR_TEST);
  };
}

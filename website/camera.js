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
  p = rotation * (position - vec3(0.,.063,.34));
  n = rotation * normal;
  surface = int(material);
  objectPoint = position;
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
    result=vec4(mix(light ? vec3(.06,.27,.66) : vec3(.31,.65,1.),
                    light ? vec3(.15,.49,.95) : vec3(.87,.97,1.),max(0.,N.y)),1.);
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
  if(surface==1 || surface==4) {
    // A restrained stipple on the rubber grip and orange body wrap.
    float grain=fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711,.00584))));
    color*=.93+grain*.14;
  }
  result=vec4(pow(max(color*ao,vec3(0.)),vec3(.4545)),1.);
}`;

// Positions in model space. +Z points out of the lens.
function cameraGeometry() {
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
  return { vertices, triangles, edges };
}

export function cameraRenderer(canvas) {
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
  const { vertices, triangles, edges } = cameraGeometry();
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW);
  for (const [index, size, offset] of [
    [0, 3, 0],
    [1, 3, 12],
    [2, 1, 24],
  ]) {
    gl.vertexAttribPointer(index, size, gl.FLOAT, false, 28, offset);
    gl.enableVertexAttribArray(index);
  }
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(triangles.concat(edges)), gl.STATIC_DRAW);
  const uniform = (name) => gl.getUniformLocation(program, name);
  const rotation = uniform("rotation"),
    scale = uniform("scale"),
    lines = uniform("lines"),
    light = uniform("light");
  return (yaw, pitch, wire, bright) => {
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const c = Math.cos(yaw * rad),
      s = Math.sin(yaw * rad),
      a = Math.cos(pitch * rad),
      b = Math.sin(pitch * rad);
    gl.uniformMatrix3fv(rotation, false, [c, b * s, -a * s, 0, a, b, s, -b * c, a * c]);
    const unit = Math.min(canvas.width / 4.64, canvas.height / (4.08 + 0.95 * b * b));
    gl.uniform2f(scale, (2 * unit) / canvas.width, (2 * unit) / canvas.height);
    gl.uniform1i(lines, wire);
    gl.uniform1i(light, bright);
    if (wire) {
      // Hide edges on the far side without filling the transparent background.
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(1, 1);
      gl.colorMask(false, false, false, false);
      gl.drawElements(gl.TRIANGLES, triangles.length, gl.UNSIGNED_INT, 0);
      gl.colorMask(true, true, true, true);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.drawElements(gl.LINES, edges.length, gl.UNSIGNED_INT, triangles.length * 4);
    } else {
      gl.drawElements(gl.TRIANGLES, triangles.length, gl.UNSIGNED_INT, 0);
    }
  };
}

(() => {
  const root = document.documentElement;
  const motion = matchMedia("(prefers-reduced-motion: reduce)");

  // A coarse signed distance volume shapes the banks. Each updraft branches
  // into smaller lobes in depth as well as across the face of the cloud.
  function field(inner) {
    const grid = new Uint8Array(128 * 64 * 64);
    let seed = inner ? 912 : 581;
    function random() {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return seed / 4294967296;
    }
    function billow(x, y, z, r, level) {
      const radius = 64 * r;
      const margin = radius + (level === 2 ? 10 : 5);
      const cx = x * 128,
        cy = y * 64,
        cz = z * 64;
      const low = (c) => Math.max(0, Math.floor(c - margin));
      for (let k = low(cz); k < Math.min(64, cz + margin); k++) {
        for (let j = low(cy); j < Math.min(64, cy + margin); j++) {
          const yz = (k - cz) ** 2 + (j - cy) ** 2 * 1.15;
          for (let i = low(cx); i < Math.min(128, cx + margin); i++) {
            const d = radius - Math.sqrt((i - cx) ** 2 + yz);
            const index = 128 * (k * 64 + j) + i;
            grid[index] = Math.max(grid[index], Math.min(255, 128 + d * 12));
          }
        }
      }
      if (!level) return;
      for (let i = 0; i < 14; i++) {
        const theta = random() * Math.PI * 2,
          dy = random() * 1.6 - 1;
        const horizontal = Math.sqrt(1 - dy * dy) * r * 0.89;
        billow(
          x + Math.sin(theta) * horizontal * 0.5,
          y + dy * r * 0.9,
          z + Math.cos(theta) * horizontal,
          r * (0.3 + random() * 0.26),
          level - 1,
        );
      }
    }
    const banks = inner
      ? [
          [-0.01, 0.685, 0.53, 0.2],
          [0.12, 0.736, 0.55, 0.14],
          [0.197, 0.78, 0.34, 0.096],
          [0.29, 0.855, 0.78, 0.071],
          [0.058, 0.578, 0.59, 0.175],
          [0.17, 0.662, 0.67, 0.084],
          [0.737, 0.817, 0.72, 0.083],
          [0.82, 0.74, 0.65, 0.128],
          [0.975, 0.57, 0.54, 0.207],
          [0.939, 0.715, 0.39, 0.14],
          [1.017, 0.427, 0.72, 0.158],
          [0.378, 0.882, 0.83, 0.045],
          [0.628, 0.882, 0.78, 0.042],
          [0.34, 0.85, 0.72, 0.026],
          [0.243, 0.36, 0.91, 0.027],
          [0.272, 0.37, 0.91, 0.017],
          [0.224, 0.37, 0.9, 0.013],
        ]
      : [
          [-0.01, 0.463, 0.62, 0.165],
          [0.079, 0.462, 0.62, 0.125],
          [0.143, 0.56, 0.63, 0.106],
          [0.006, 0.645, 0.345, 0.145],
          [0.091, 0.681, 0.27, 0.116],
          [0.22, 0.65, 0.81, 0.084],
          [0.804, 0.55, 0.66, 0.09],
          [0.918, 0.43, 0.76, 0.12],
          [1.014, 0.366, 0.56, 0.179],
          [0.966, 0.565, 0.34, 0.156],
          [0.895, 0.669, 0.36, 0.098],
          [0.8, 0.721, 0.45, 0.068],
          [0.02, 0.381, 0.49, 0.101],
          [0.076, 0.313, 0.59, 0.093],
          [0.124, 0.36, 0.49, 0.054],
          [0.169, 0.402, 0.74, 0.031],
          [0.191, 0.423, 0.75, 0.018],
          [0.87, 0.34, 0.75, 0.058],
          [0.011, 0.242, 0.76, 0.069],
          [0.039, 0.296, 0.799, 0.06],
          [0.105, 0.454, 0.415, 0.078],
          [0.067, 0.535, 0.274, 0.076],
          [0.016, 0.592, 0.223, 0.064],
          [0.14, 0.507, 0.29, 0.043],
          [0.912, 0.334, 0.622, 0.079],
          [0.886, 0.55, 0.47, 0.069],
          [0.97, 0.618, 0.228, 0.106],
          [0.083, 0.74, 0.44, 0.08],
          [0.159, 0.732, 0.73, 0.057],
          [0.215, 0.71, 0.73, 0.048],
        ];
    for (const [x, y, z, r] of banks) billow(x, y, z, r, 2);
    return grid;
  }

  // Integrate extinction front to back. At occupied samples, trace a second
  // ray toward the light with progressively wider steps. The longer transport
  // lengths approximate the soft fill from multiple scattering.
  const fragment = `#version 300 es
    precision highp float;
    precision highp sampler3D;
    uniform sampler3D shape;
    uniform sampler3D turbulence;
    uniform vec2 size;
    uniform float clock;
    uniform float elevation;
    uniform float progress;
    uniform float inner;
    out vec4 color;

    float noise3(vec3 p) {
      return textureLod(turbulence, p / 64., 0.).r - .5;
    }
    float density(vec3 p, bool detail) {
      // Vertical shear and buoyancy advect the small eddies through each tower.
      p.x -= .019 * sin(clock * .15 + p.z * 4.) + .009 * sin(clock * .23 + p.y * 5.);
      vec3 q = p * vec3(2.,1.,1.) + vec3(-.007, .004, .006) * clock;
      if (p.y < 0. || p.y > 1. || p.z < 0. || p.z > 1.) return 0.;
      float d = textureLod(shape, p, 0.).r - .5;
      if (d < -.28) return 0.;
      float n = noise3(q * 16.) * .197 + noise3(q * 39.) * .116 + noise3(q * 86.) * .074;
      if (detail) n += noise3(q * 184.) * .042 + noise3(q * 383.) * .023;
      return smoothstep(-.045, .11, d + n);
    }
    float lighting(vec3 p, vec3 dir) {
      float optical = 0.;
      float stepSize = .016;
      for (int i=0; i<6; i++) {
        p += dir * stepSize;
        optical += density(p, false) * stepSize;
        stepSize *= 1.65;
      }
      return .57 * exp(-23. * optical) + .31 * exp(-6. * optical) + .12 * exp(-1.7 * optical);
    }
    float hash(vec2 p) {
      vec3 v = fract(p.xyx * vec3(.1031,.11369,.13787));
      v += dot(v, v.yzx + 19.19);
      return fract((v.x+v.y)*v.z);
    }
    void main() {
      vec2 uv = gl_FragCoord.xy / size;
      uv.y = 1. - uv.y;
      float dusk = 1. - smoothstep(0.,16.,elevation);
      float night = smoothstep(0.,12.,-elevation);
      float stars = smoothstep(3.,12.,-elevation);
      float warmth = smoothstep(-10.,-1.,elevation) * (1.-smoothstep(1.,18.,elevation));
      float side = progress*2.-1.;
      float altitude = clamp(elevation/60.,0.,1.);
      vec2 sun = vec2(.5+side*.267,.64-altitude*.52);
      vec2 moon = vec2(.28,.19);
      float ratio = size.x/size.y;
      vec2 aspect = vec2(ratio,1.);
      float radius = length((uv-sun)*aspect);
      vec3 top = mix(vec3(.593,.834,.995),vec3(.265,.247,.51),dusk);
      vec3 horizon = mix(vec3(.937,.982,1.),vec3(1.,.66,.42),dusk);
      top = mix(top,vec3(.023,.044,.143),night);
      horizon = mix(horizon,vec3(.314,.407,.68),night);
      vec3 sky = mix(top,horizon,smoothstep(-.09,.79,uv.y));
      sky += warmth * vec3(.24,.022,.008) * exp(-18.*pow(abs(uv.y-.44),2.));
      sky += vec3(1.,.625,.255)*warmth*.52*exp(-3.*radius);
      if (inner > .5) {
        float disc = 1.-smoothstep(.048,.053,radius);
        sky += smoothstep(-2.,1.,elevation) * dusk *
               (vec3(.87,.76,.59)*disc + vec3(1.,.73,.32)*exp(-12.*radius));
        vec2 m = (uv-moon)*aspect;
        float crescent = (1.-smoothstep(.044,.048,length(m))) * smoothstep(.04,.044,length(m-vec2(.018,-.014)));
        sky += stars*vec3(.8,.92,1.)*(crescent+.24*exp(-15.*length(m)));
      }
      vec2 star = uv*aspect*39.;
      float spark = hash(floor(star));
      vec2 center = .1 + .8*vec2(hash(floor(star)+.2),hash(floor(star)+.7));
      sky += stars * step(.934,spark) * (1.-smoothstep(0.,.047,length(fract(star)-center))) * .87;

      // Trace from the camera into the bank. The sun moves from east to west.
      vec3 light = normalize(vec3(side*.98,-.24-altitude,.28-.46*altitude));
      light = normalize(mix(light, vec3(-.6,-.7,.14),night));
      light.x *= .5;
      vec3 shade = mix(vec3(.596,.725,.91), vec3(.405,.26,.485),dusk);
      vec3 beam = mix(vec3(.38,.27,.11),vec3(.88,.495,.159),dusk);
      shade = mix(shade,vec3(.072,.138,.29),night);
      beam = mix(beam,vec3(.353,.407,.47),night);
      vec3 sum = vec3(0.);
      float transmission = 1.;
      float dz = 1./64.;
      float jitter = hash(gl_FragCoord.xy);
      float portrait = 1.-smoothstep(.7,1.95,ratio);
      float narrow = (1.-inner)*(1.-smoothstep(1.05,1.4,ratio));
      // Reframe the banks around the hero copy on narrow screens. Match the
      // 128x64 volume's voxel scale in both axes as the canvas gets taller.
      float span = mix(mix(1.,.935,portrait),.83,narrow);
      float height = mix(1.+portrait*.38,2.*span/ratio,narrow);
      vec2 anchor = vec2(.5,mix(.48,.66,inner));
      vec2 xy = anchor+(uv-anchor+vec2(0.,.06*narrow))*vec2(span,height);
      for(int i=0; i<64; i++) {
        float z = (float(i)+jitter)*dz;
        vec3 p = vec3(.5 + (xy-.5)*(1.+.12*(z-.5)),z);
        float rho = density(p,true);
        if (rho < .002) continue;
        float scatter = 1.-exp(-rho*dz*48.);
        float incident = lighting(p,light);
        float skylight = density(p + vec3(0.,-.075,0.), false);
        vec3 radiance = shade*(1.065-.115*skylight-.064*p.y) + beam*incident;
        radiance += warmth * vec3(.88,.215,.055) * exp(-2.6*radius) * (.1+incident);
        vec3 highlight = max(radiance - .89, vec3(0.));
        radiance -= highlight * highlight / (.15 + highlight);
        float haze = .075*z + smoothstep(.72,1.,z)*.44;
        radiance = mix(radiance,sky,haze);
        sum += transmission*scatter*radiance;
        transmission *= 1.-scatter;
        if (transmission < .009) break;
      }
      color = vec4(sum+sky*transmission,1.);
    }`;

  function renderer(gl, inner) {
    const canvas = gl.canvas;
    const program = gl.createProgram();
    function compile(stage, source) {
      const shader = gl.createShader(stage);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    compile(
      gl.VERTEX_SHADER,
      `#version 300 es
      void main() {
        vec2 vertex = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
        gl_Position = vec4(vertex * 2. - 1.,0.,1.);
      }`,
    );
    compile(gl.FRAGMENT_SHADER, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw Error(
        gl
          .getAttachedShaders(program)
          .map((s) => gl.getShaderInfoLog(s))
          .join(" ") + gl.getProgramInfoLog(program),
      );
    }
    gl.useProgram(program);
    const uniform = (name) => gl.getUniformLocation(program, name);
    function texture(name, unit, data, wrap) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_3D, gl.createTexture());
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8, data.length / 4096, 64, 64, 0, gl.RED, gl.UNSIGNED_BYTE, data);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      for (const param of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) {
        gl.texParameteri(gl.TEXTURE_3D, param, wrap);
      }
      gl.uniform1i(uniform(name), unit);
    }
    texture("shape", 0, field(inner), gl.CLAMP_TO_EDGE);
    let seed = 1091;
    const noise = new Uint8Array(64 ** 3);
    for (let i = 0; i < noise.length; i++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      noise[i] = seed >>> 24;
    }
    texture("turbulence", 1, noise, gl.REPEAT);
    gl.uniform1f(uniform("inner"), inner ? 1 : 0);
    const clock = uniform("clock"),
      size = uniform("size");
    const elevation = uniform("elevation"),
      progress = uniform("progress");
    let fence;
    return (time) => {
      if (fence) {
        if (gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED) return false;
        gl.deleteSync(fence);
      }
      const width = canvas.clientWidth,
        height = canvas.clientHeight;
      const scale = Math.min(devicePixelRatio, Math.sqrt((inner ? 480000 : 1500000) / (width * height)));
      const w = Math.round(width * scale),
        h = Math.round(height * scale);
      if (canvas.width !== w || canvas.height !== h || !fence) {
        canvas.width = w;
        canvas.height = h;
        gl.viewport(0, 0, w, h);
        gl.uniform2f(size, w, h);
      }
      gl.uniform1f(clock, time);
      gl.uniform1f(elevation, Number(canvas.dataset.elevation ?? root.style.getPropertyValue("--sky-altitude")));
      gl.uniform1f(progress, Number(canvas.dataset.progress ?? root.style.getPropertyValue("--sky-progress")));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      return true;
    };
  }

  function animate(canvas) {
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false });
    if (!gl) {
      canvas.hidden = true;
      return;
    }

    const inner = !!canvas.closest(".screen");
    let draw = renderer(gl, inner);
    let frame,
      timer,
      visible = true;
    let elapsed = 0,
      last = performance.now();

    function render() {
      frame = undefined;
      if (document.hidden || !visible || !canvas.clientWidth || gl.isContextLost()) return;
      const now = performance.now();
      const film = canvas.dataset.filmTime !== undefined;
      const next = elapsed + (motion.matches || film ? 0 : Math.min(now - last, 200) / 1000);
      // Only advance the clock when the GPU accepts the frame. A pending
      // frame must not cause another step after motion has been disabled.
      if (!draw(film ? Number(canvas.dataset.filmTime) : next)) return request();
      elapsed = next;
      last = now;
      if (!motion.matches && !film) timer = setTimeout(request, 70);
    }

    function request() {
      clearTimeout(timer);
      if (frame === undefined) frame = requestAnimationFrame(render);
    }

    canvas.addEventListener("webglcontextlost", (event) => event.preventDefault());
    canvas.addEventListener("webglcontextrestored", () => {
      draw = renderer(gl, inner);
      request();
    });
    canvas.addEventListener("filmframe", request);
    document.addEventListener("skychange", () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      render();
    });
    motion.addEventListener("change", request);
    new ResizeObserver(request).observe(canvas);
    new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      request();
    }).observe(canvas);
    render();
  }

  for (const canvas of document.querySelectorAll(".daylight canvas")) animate(canvas);
})();

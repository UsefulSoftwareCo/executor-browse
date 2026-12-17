(() => {
  const platform = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent;
  const os = /windows|win32|win64/i.test(platform) ? "Windows" :
    /linux/i.test(platform) && !/android/i.test(navigator.userAgent) ? "Linux" :
    /mac/i.test(platform) && navigator.maxTouchPoints < 2 ? "macOS" : "";
  const builds = [...document.querySelectorAll(".latest a")];
  const iphone = builds.find(link => link.dataset.platform === "iOS");
  // iPadOS Safari in desktop mode reports MacIntel with multiple touch points.
  const ios = /iPhone|iPad/i.test(platform) || /iPhone|iPad/i.test(navigator.userAgent) ||
    (/mac/i.test(platform) && navigator.maxTouchPoints > 1);
  const version = navigator.userAgent.match(/(?:CPU (?:iPhone )?OS |Version\/)(\d+)/);
  const offerBeta = iphone && ios && (!version || Number(version[1]) >= 17);
  if (offerBeta) {
    const action = iphone.cloneNode(true);
    action.className = "cta";
    const agent = document.getElementById("agent-start");
    agent.classList.remove("cta");
    agent.before(action);
  }
  const preferred = offerBeta ? "iOS" : os;
  if (builds.length > 1 && builds.some(link => link.dataset.platform === preferred)) {
    const platforms = document.querySelector(".platforms");
    platforms.hidden = false;
    for (const link of builds) {
      if (link.dataset.platform !== preferred) platforms.querySelector("div").append(link);
    }
  }
  for (const menu of document.querySelectorAll(".choice details")) {
    document.addEventListener("click", event => {
      if (!menu.contains(event.target) && !event.target.closest("#server-copy")) menu.open = false;
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && menu.open) {
        menu.open = false;
        menu.querySelector("summary").focus();
      }
    });
  }
  function visit() {
    if (location.hash === "#releases") document.getElementById("releases").open = true;
    if (!location.hash && /^\/browser\/(index\.html)?$/.test(location.pathname)) {
      document.getElementById("browser").scrollIntoView({ block: "center" });
    }
  }
  visit();
  window.addEventListener("hashchange", visit);

  const dialog = document.getElementById("chrome-setup");
  const steps = dialog.querySelectorAll("section");
  const progress = dialog.querySelectorAll(".setup-progress button");
  const system = dialog.querySelector(".setup-os");
  const count = document.getElementById("setup-count");
  const back = document.getElementById("setup-back");
  const next = document.getElementById("setup-next");
  let current = 0;

  function chooseSystem() {
    for (const part of dialog.querySelectorAll("[data-os]")) {
      part.hidden = !part.dataset.os.split(" ").includes(system.value);
    }
  }

  if (os) system.value = os;
  chooseSystem();
  system.addEventListener("change", chooseSystem);

  function showStep(index) {
    current = index;
    steps.forEach((step, i) => {
      step.hidden = i !== index;
      if (i === index) progress[i].setAttribute("aria-current", "step");
      else progress[i].removeAttribute("aria-current");
    });
    count.textContent = `Step ${index + 1} of ${steps.length}`;
    back.disabled = index === 0;
    next.textContent = index === steps.length - 1 ? "Done" : "Next";
    dialog.scrollTop = 0;
    if (dialog.open) steps[index].querySelector("h3:not([hidden])").focus({ preventScroll: true });
  }

  for (const trigger of document.querySelectorAll("#chrome-download, #setup-guide")) {
    trigger.addEventListener("click", () => {
      trigger.focus({ preventScroll: true });
      showStep(0);
      dialog.showModal();
    });
  }
  progress.forEach((button, i) => button.addEventListener("click", () => showStep(i)));
  back.addEventListener("click", () => showStep(current - 1));
  next.addEventListener("click", () => {
    if (current === steps.length - 1) dialog.close();
    else showStep(current + 1);
  });
  document.getElementById("setup-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", event => {
    if (event.target !== dialog) return;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) {
      dialog.close();
    }
  });
})();

(() => {
  const toy = document.getElementById("pip-toy");
  const canvas = toy.querySelector("canvas");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const gl = canvas.getContext("webgl2", { antialias: false, depth: false });
  const still = toy.querySelector("svg");

  still.style.display = "none";
  function showMark() {
    still.style.display = "block";
    toy.onclick = () => {
      if (!reduced.matches)
        still.animate([{ scale: "1.24 .68" }, { scale: ".89 1.16" }, { scale: "1" }], { duration: 370 });
    };
  }
  if (!gl) {
    showMark();
  } else {
    canvas.addEventListener("webglcontextlost", () => {
      showMark();
    });
    try {
      play();
    } catch (error) {
      showMark();
      console.error(error);
    }
  }

  function play() {
    const program = gl.createProgram();
    function attach(type, source) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source.trim());
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
    }
    attach(
      gl.VERTEX_SHADER,
      `#version 300 es
      void main() {
        vec2 corner = vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));
        gl_Position = vec4(corner*2.-1.,0.,1.);
      }`,
    );
    attach(gl.FRAGMENT_SHADER, `#version 300 es
      precision highp float;
      uniform vec2 resolution;

      uniform vec2 touch, pull, gaze, center;
      uniform vec3 finger0, finger1;
      uniform mat2 unwarp;
      uniform float squeeze, blink, viewWidth;
      out vec4 pixel;

      float blend(float a, float b, float k) {
        float h = max(k - abs(a - b), 0.) / k;
        return min(a, b) - h*h*k*.25;
      }

      float oval(vec3 p, vec3 size) {
        return (length(p/size)-1.) * min(size.x,min(size.y,size.z));
      }

      float dent(vec2 p, vec3 finger) {
        vec2 offset = p - finger.xy;
        return finger.z * exp(-7. * dot(offset, offset));
      }

      vec3 local(vec3 p) {
        p.z += .24 * (dent(p.xy, finger0) + dent(p.xy, finger1));
        p.xy = unwarp * (p.xy - center);
        // Spread out along the table as pressure compresses the toy.
        vec2 offset = p.xy - touch - pull*.77;
        float weight = exp(-2.25*dot(offset,offset));
        p.xy -= pull*(.18 + .87*weight);
        // A sideways pull takes up some of the spread from compression.
        p.x /= 1.+.16*squeeze*(1.-2.*abs(pull.x));
        p.y = (p.y+.83)/(1.-.29*squeeze)-.83;
        p.z += .51*squeeze*exp(-5.2*dot(offset,offset));
        p.xy -= gaze*p.z*.067;
        p.yz = mat2(.98, -.199, .199, .98)*p.yz;
        return p;
      }

      float surface(vec3 p) {
        p.x = sqrt(p.x*p.x+.005);
        float head = oval(p-vec3(0,.018,0),vec3(1.065,.92,.94));
        float front = oval(p-vec3(.385,-.57,.62),vec3(.37,.313,.39));
        float side = oval(p-vec3(.885,-.555,-.07),vec3(.36,.305,.42));
        return blend(blend(head,front,.245),side,.265);
      }

      float field(vec3 p) {return surface(local(p));}

      vec3 normal(vec3 p) {
        vec2 e = vec2(.003,0.);
        return normalize(vec3(field(p+e.xyy)-field(p-e.xyy),field(p+e.yxy)-field(p-e.yxy),field(p+e.yyx)-field(p-e.yyx)));
      }

      float spot(vec2 uv, vec2 size) {
        float d = length(uv/size);
        float aa = max(.018,fwidth(d)*.57);
        return 1.-smoothstep(1.-aa,1.+aa,d);
      }

      vec3 paint(vec3 q, vec3 base) {
        vec2 face = q.xy-gaze*.073;
        face.x=abs(face.x);
        vec2 eye = face - vec2(.388,.042);

        vec2 cheek = eye-vec2(.164,-.153);
        float blush = length(cheek/vec2(.175,.093));
        base=mix(base,vec3(1.,.47,.56),.85*exp(-blush*blush*1.33));
        vec3 ink=vec3(.16,.081,.095);
        eye.y -= blink*(.015-min(.075,eye.x*eye.x*6.));
        vec2 openEye=eye/mix(vec2(.081,.113),vec2(.092,.024),blink);
        float eyeMask = spot(openEye,vec2(1.));
        vec3 pupil = mix(ink,vec3(.34,.194,.16),.43*smoothstep(.55,1.,-openEye.y));
        pupil = mix(pupil,vec3(1.),spot(openEye-vec2(.24,.4),vec2(.225,.16)));
        base=mix(base,mix(pupil,ink,blink),eyeMask);
        vec2 smile=face-vec2(0,-.063);
        float mouth=length(smile/vec2(.127,.118));
        float edge = max(mouth-1.,smile.y*9.-.14);
        float aa = max(.014,fwidth(edge)*.5);
        vec3 inside=mix(ink,vec3(1.,.435,.47),spot(smile+vec2(0,.132),vec2(.093,.061)));
        return mix(base,inside,1.-smoothstep(-aa,aa,edge));
      }

      void main() {
        vec2 uv = (gl_FragCoord.xy-.5*resolution)*viewWidth/resolution.x;
        vec3 p = vec3(uv,1.6);
        for(int i=0; i<66; i++) {
          float d=field(p);
          if(d < .001 || p.z < -1.25) break;
          p.z-=d*.82;
        }
        if(p.z < -1.25 || field(p)>.004) {pixel=vec4(0);return;}
        vec3 q=local(p);
        vec3 n=normal(p);
        vec3 light=normalize(vec3(-.58,.88,.46));
        vec3 tint=vec3(.675,.50,.997);
        float key=dot(n,light);
        float rim=pow(1.-clamp(n.z,0.,1.),2.);
        float ao=clamp((field(p+n*.28)/.28)*1.38,.0,1.);
        vec3 candy=mix(tint*vec3(.61,.48,.76),tint,smoothstep(-.86,.36,key));
        candy=mix(candy,vec3(1.,.99,.986),.54*smoothstep(.19,1.1,key));
        candy+=vec3(.12,.064,.033)*smoothstep(.25,.92,-n.y);
        candy+=tint*vec3(.17,.22,.27)*smoothstep(.55,1.,n.x);
        candy*=.65+.35*ao;
        candy*=1.-.22*smoothstep(.62,1.,-p.y);
        vec3 color=paint(q,candy);
        vec3 halfDir = normalize(vec3(-.49,.69,.59));
        float shine=max(0.,dot(n,halfDir));
        float bounce=max(0.,dot(n,normalize(vec3(.87,.345,.32))));
        float gleam=pow(shine,15.)*.21+pow(shine,94.)*.5+pow(bounce,38.)*.44;
        color=mix(color,vec3(1.,.975,1.),(gleam+rim*.44)*ao);
        // Softbox reflections along the curved top and side of the gel.
        vec2 spec=vec2(n.x*.8+n.y*.6,n.x*-.6+n.y*.8);
        float keyLight=spot(spec-vec2(-.054,.779),vec2(.143,.049))*.74;
        keyLight+=spot(spec-vec2(-.255,.751),vec2(.039,.028))*.67;
        float strip=spot(n.xy-vec2(.923,.21),vec2(.017,.145))*.53;
        color=mix(color,vec3(1.),(keyLight+strip)*smoothstep(.0,.37,n.z)*ao);
        color+=vec3(.15,.068,.075)*smoothstep(.27,.91,-n.y)*ao;
        {
          vec2 cell=q.xy*8.;
          vec2 tile=floor(cell);
          float seed=fract(52.982*fract(dot(tile,vec2(.06711,.005837))));
          vec2 offset=fract(cell)-.5+.26*sin(tile.yx*35.);
          float bits=1.-smoothstep(.024+seed*.05,.069+seed*.073,length(offset));
          float fleck=pow(abs(offset.x),.55)+pow(abs(offset.y),.55);
          if(seed>.962) bits+=1.-smoothstep(.47,.55,fleck);
          float border=smoothstep(.56,.85,length(q.xy-vec2(0,.13)));
          color=mix(color,vec3(1.,.96,1.),bits*seed*.71*border);
        }
        float grain=fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711,.005837))));
        pixel=vec4(color+(grain-.5)*.041,1.);
      }
    `);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    const uniforms = [
      "resolution", "viewWidth", "squeeze", "blink", "touch", "pull",
      "gaze", "finger0", "finger1", "center", "unwarp",
    ];
    const locations = Object.fromEntries(uniforms.map((name) => [name, gl.getUniformLocation(program, name)]));

    const pointers = new Map();
    // The wider canvas leaves room for a stretched Pip without changing its resting size.
    const viewWidth = 5.04;
    let fingers = [[0, 0], [0, 0]];
    let origin = [0, 0];
    let initial;

    let frame;
    let last;
    const neutral = {
      pressure: 0, x: 0, y: 0, lookX: 0, lookY: 0,
      centerX: 0, centerY: 0, stretch: 0, twist: 0, dent: 0,
    };
    const target = { ...neutral };
    const state = { ...target };
    const speed = { ...target };
    const axes = Object.keys(target);

    function draw(width) {
      if (!width) return;
      const height = Math.round(width * canvas.clientHeight / canvas.clientWidth);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        gl.viewport(0, 0, width, height);
      }
      gl.uniform2f(locations.resolution, width, height);

      // Invert the twist and then undo the stretch in the original finger basis.
      const angle = initial?.angle ?? 0;
      const scale = 1 + state.stretch;
      const ax = Math.cos(angle) / scale, ay = Math.sin(angle) / scale;
      const bx = -Math.sin(angle) * Math.sqrt(scale), by = Math.cos(angle) * Math.sqrt(scale);
      const c = Math.cos(angle + state.twist), s = Math.sin(angle + state.twist);
      gl.uniformMatrix2fv(locations.unwarp, false, [
        ax * c - bx * s, ay * c - by * s,
        ax * s + bx * c, ay * s + by * c,
      ]);
      gl.uniform1f(locations.viewWidth, viewWidth);
      gl.uniform2f(locations.center, state.centerX, state.centerY);
      gl.uniform3f(locations.finger0, ...fingers[0], state.dent);
      gl.uniform3f(locations.finger1, ...fingers[1], state.dent);
      gl.uniform1f(locations.squeeze, state.pressure);
      gl.uniform1f(locations.blink, Math.min(1, Math.max(0, (state.pressure - 0.18) * 3)));
      gl.uniform2fv(locations.touch, origin);
      gl.uniform2f(locations.pull, state.x, state.y);
      gl.uniform2f(locations.gaze, state.lookX, state.lookY);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    function animate(now) {
      const dt = Math.min(Math.max(0, now - last) / 1000, 0.04);
      last = now;
      const spring = pointers.size ? 23 : 18;
      for (const i of axes) {
        const drag = pointers.size && target[i] !== 0 ? 1.65 : 1.03;
        for (let step = 0; step < 4; step++) {
          speed[i] += (((target[i] - state[i]) * spring * spring - drag * spring * speed[i]) * dt) / 4;
          state[i] += (speed[i] * dt) / 4;
        }
        if (reduced.matches || (Math.abs(state[i] - target[i]) < 0.001 && Math.abs(speed[i]) < 0.012)) {
          speed[i] = 0;
          state[i] = target[i];
        }
      }
      const moving = axes.some((i) => state[i] !== target[i] || speed[i] !== 0);

      const width = Math.min(moving ? 750 : 1400, Math.ceil(canvas.clientWidth * devicePixelRatio));
      draw(width);
      frame = moving ? requestAnimationFrame(animate) : null;
    }

    function wake() {
      if (frame) return;
      last = performance.now();
      frame = requestAnimationFrame(animate);
    }

    function point(event) {
      const rect = canvas.getBoundingClientRect();
      return [
        ((event.clientX - rect.left - rect.width / 2) * viewWidth) / rect.width,
        ((rect.top + rect.height / 2 - event.clientY) * viewWidth) / rect.width,
      ];
    }

    function pair() {
      const [[ax, ay], [bx, by]] = pointers.values();
      return {
        x: (ax + bx) / 2, y: (ay + by) / 2,
        distance: Math.hypot(bx - ax, by - ay),
        angle: Math.atan2(by - ay, bx - ax),
      };
    }

    function stretch() {
      const current = pair();
      const dx = current.x - initial.x, dy = current.y - initial.y;
      const travel = Math.hypot(dx, dy);
      const gain = travel ? 0.48 * Math.tanh(travel / 0.48) / travel : 1;
      target.centerX = dx * gain;
      target.centerY = dy * gain;
      const change = current.distance - initial.distance;
      target.stretch = (change < 0 ? 0.4 : 0.54) * Math.tanh(change);
      // Keep the angle continuous across ±π and ignore noise when the fingers coincide.
      if (current.distance > 0.06) {
        const delta = current.angle - initial.angle - target.twist;
        target.twist += Math.atan2(Math.sin(delta), Math.cos(delta));
      }
      fingers = [...pointers.values()];
    }

    function press(id, where) {
      pointers.set(id, where);
      Object.assign(target, neutral);
      if (pointers.size === 2) {
        initial = pair();
        target.dent = 1;
        stretch();
      } else {
        origin = where;
        target.pressure = 1;
        speed.pressure = 16 * (1 - state.pressure);
      }
      wake();
    }

    function release(id) {
      if (!pointers.delete(id)) return;
      Object.assign(target, neutral);
      // Take the short way home after a full turn. Re-anchor the surviving grab in place.
      state.twist = Math.atan2(Math.sin(state.twist), Math.cos(state.twist));
      if (pointers.size) {
        [origin] = pointers.values();
        target.pressure = 1;
      }
      wake();
    }

    toy.onpointerdown = (event) => {
      if (event.button !== 0 || pointers.size >= 2 || pointers.has("keyboard") || pointers.has("click")) return;
      if (event.isTrusted) toy.setPointerCapture(event.pointerId);
      press(event.pointerId, point(event));
    };
    toy.onpointermove = (event) => {
      if (!pointers.size && !reduced.matches && event.pointerType === "mouse") {
        const [x, y] = point(event);
        target.lookX = x * 0.64;
        target.lookY = y * 0.64;
        wake();
        return;
      }
      if (!pointers.has(event.pointerId)) return;
      const where = point(event);
      pointers.set(event.pointerId, where);
      if (pointers.size === 2) {
        stretch();
      } else {
        const dx = where[0] - origin[0], dy = where[1] - origin[1];
        const scale = 0.45 / (0.49 + Math.hypot(dx, dy));
        target.pressure = Math.min(1.16, Math.max(0.25, 1 - dy * 0.84));
        target.x = dx * scale;
        target.y = dy * scale * (dy < 0 ? 0.54 : 1);
      }
      wake();
    };
    toy.onpointerleave = () => {
      target.lookX = target.lookY = 0;
      wake();
    };
    toy.onlostpointercapture =
      toy.onpointerup =
      toy.onpointercancel =
        (event) => release(event.pointerId);
    toy.onkeydown = (event) => {
      if (event.key !== " " && event.key !== "Enter") return;
      event.preventDefault();
      if (!pointers.size && !event.repeat) press("keyboard", [0, 0]);
    };
    toy.onkeyup = (event) => {
      if (event.key === " " || event.key === "Enter") release("keyboard");
    };
    toy.onblur = () => release("keyboard");
    toy.onclick = (event) => {
      if (event.detail === 0 && !pointers.size) {
        press("click", [0, 0]);
        setTimeout(() => release("click"), 160);
      }
    };
    window.onblur = () => {
      for (const id of pointers.keys()) release(id);
    };
    new ResizeObserver(wake).observe(toy);
    draw(Math.min(1400, Math.ceil(canvas.clientWidth * devicePixelRatio)));
  }
})();

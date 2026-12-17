import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { devices, webkit } from "playwright";

function build(...options) {
  const root = mkdtempSync(join(tmpdir(), "squishy-daylight-"));
  try {
    mkdirSync(join(root, "builds"));
    execFileSync("python3", [join(import.meta.dirname, "build-site.py"), join(root, "builds"), join(root, "out"), ...options]);
    return readFileSync(join(root, "out/index.html"), "utf8")
      .replace("</head>", `<script>window.initialSun = document.documentElement.style.getPropertyValue("--sky-sun")</script></head>`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const home = build();

// Freeze only the solar clock. WebKit needs native animation frames to
// composite WebGL and apply changes to the reduced-motion media query.
async function setTime(page, time) {
  await page.evaluate(instant => {
    window.fixedTime = instant;
    if (!window.realDate) {
      window.realDate = Date;
      window.Date = class extends Date {
        constructor(...args) {
          super(...(args.length ? args : [window.fixedTime]));
        }
        static now() { return window.fixedTime; }
      };
    }
  }, Date.parse(time));
}

async function scene(t, timezoneId, time, coordinates = "", iphone = false) {
  const browser = await webkit.launch();
  t.after(() => browser.close());
  const userAgent = iphone ? devices["iPhone 15"].userAgent : undefined;
  const page = await browser.newPage({ timezoneId, userAgent });
  const html = iphone ? build("--testflight-url", "https://testflight.apple.com/join/Ab12Cd34") : home;
  const errors = [];
  page.on("request", request => errors.push(request.url()));
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await setTime(page, time);
  await page.setContent(html.replace('<html lang="en">', `<html lang="en" ${coordinates}>`));
  assert.equal(await page.evaluate(() => window.initialSun), String((await light(page)).sun));
  return page;
}

async function light(page, time) {
  if (time) {
    await setTime(page, time);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  }
  return page.evaluate(() => {
    const style = getComputedStyle(document.body);
    const value = key => style.getPropertyValue("--sky-" + key);
    return {
      x: parseFloat(value("x")), y: parseFloat(value("y")), sun: Number(value("sun")),
      stars: Number(value("stars")), ember: Number(value("ember")), top: value("top"), glow: value("glow"),
      header: getComputedStyle(document.querySelector("header")).color,
      title: getComputedStyle(document.querySelector("h1")).color,
      lead: getComputedStyle(document.querySelector(".lead")).color,
    };
  });
}

test("sun tracks the local clock, with warm horizons and a dark starry night", async t => {
  const page = await scene(t, "Asia/Kolkata", "2026-03-20T00:30:00Z");
  const sunrise = await light(page);
  const noon = await light(page, "2026-03-20T06:30:00Z");
  const sunset = await light(page, "2026-03-20T12:30:00Z");
  const night = await light(page, "2026-03-20T18:30:00Z");
  assert.ok(sunrise.x < 20 && sunset.x > 80);
  assert.ok(noon.x === 50 && noon.y < sunrise.y && noon.y < sunset.y);
  assert.equal(noon.sun, 1);
  assert.equal(noon.stars, 0);
  assert.equal(night.sun, 0);
  assert.equal(night.stars, 1);
  assert.notEqual(sunrise.glow, noon.glow);
  assert.notEqual(sunset.glow, noon.glow);
  assert.notEqual(night.top, noon.top);
  assert.equal(night.header, night.title);
  assert.notEqual(night.title, noon.title);
  assert.notEqual(night.lead, noon.lead);
});

test("season and daylight saving affect the sun without requesting location", async t => {
  const page = await scene(t, "America/Los_Angeles", "2026-06-21T20:00:00Z");
  assert.equal((await light(page)).x, 50);
  const summer = await light(page, "2026-06-22T02:00:00Z");
  const winter = await light(page, "2026-12-22T03:00:00Z");
  assert.equal(summer.sun, 1);
  assert.equal(winter.sun, 0);
});

test("regional sunset is set before body parsing, independent of the device time zone", async t => {
  // San Francisco, June solstice. The sun sets at about 03:35 UTC the following day.
  const page = await scene(t, "UTC", "2026-06-22T03:35:00Z",
    'data-sky-latitude="38" data-sky-longitude="-122"');
  const sunset = await light(page);
  assert.ok(sunset.x > 85 && sunset.ember > 0.9);
  assert.ok(sunset.sun > 0 && sunset.sun < 1);
  assert.equal((await light(page, "2026-06-22T05:30:00Z")).stars, 1);
  assert.equal((await light(page, "2026-06-22T20:00:00Z")).sun, 1);
});

test("polar day and night do not require a sunrise or sunset", async t => {
  const page = await scene(t, "UTC", "2026-06-21T00:00:00Z",
    'data-sky-latitude="-80" data-sky-longitude="0"');
  const winter = await light(page);
  const summer = await light(page, "2026-12-21T00:00:00Z");
  assert.ok(Number.isFinite(winter.x) && Number.isFinite(summer.x));
  assert.equal(winter.stars, 1);
  assert.equal(summer.sun, 1);
});

test("narrow hero skies project square cloud details without squeezing them", async t => {
  const page = await scene(t, "UTC", "2026-03-20T12:00:00Z");
  await page.emulateMedia({ reducedMotion: "reduce" });
  const canvas = page.locator("body > .daylight canvas");
  for (const [width, height] of [[390, 844], [678, 830], [820, 1004]]) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(w => document.querySelector("body > .daylight canvas").width === w, width);
    const [w, h] = await canvas.evaluate(canvas => {
      const gl = canvas.getContext("webgl2");
      const program = gl.getParameter(gl.CURRENT_PROGRAM);
      gl.activeTexture(gl.TEXTURE0 + gl.getUniform(program, gl.getUniformLocation(program, "shape")));
      gl.uniform1f(gl.getUniformLocation(program, "clock"), 0);
      const { width, height } = canvas;
      function render() {
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        const pixels = new Uint8Array(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return pixels;
      }
      // Place a thin square where the wind shear is minimal at time zero.
      gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 128, 64, 64, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(128 * 64 * 64));
      const sky = render();
      gl.texSubImage3D(gl.TEXTURE_3D, 0, 56, 12, 23, 16, 16, 2, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(16 * 16 * 2).fill(255));
      const cloud = render();
      let left = width, right = 0, top = height, bottom = 0;
      for (let i = 0; i < width * height; i++) {
        if (Math.abs(sky[i * 4] - cloud[i * 4]) < 10) continue;
        const x = i % width, y = Math.floor(i / width);
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
      return [right - left + 1, bottom - top + 1];
    });
    assert.ok(w > 0 && h > 0 && Math.abs(w / h - 1) < .08, `${width}px projected square was ${w}×${h}`);
  }
});

test("all three views trace cloud depth and relight stationary geometry from opposite sides", async t => {
  const page = await scene(t, "UTC", "2026-03-20T08:00:00Z");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator(".tabstrip .plus").click();
  await page.waitForFunction(() => [...document.querySelectorAll(".daylight canvas")].every(canvas =>
    canvas.clientWidth && Math.abs(canvas.clientWidth - canvas.width) < 2));
  // At 08:00 and 16:00 UTC the local clock model has identical elevation,
  // atmosphere and sky color. Only the direction of illumination changes.
  const stats = await page.evaluate(() => {
    const canvases = [...document.querySelectorAll(".daylight canvas")];
    const views = canvases.map(canvas => {
      const gl = canvas.getContext("webgl2");
      const program = gl.getParameter(gl.CURRENT_PROGRAM);
      const progress = gl.getUniformLocation(program, "progress");
      const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
      const pixels = new Uint8Array(width * height * 4);
      gl.activeTexture(gl.TEXTURE0 + gl.getUniform(program, gl.getUniformLocation(program, "shape")));
      const volume = gl.getParameter(gl.TEXTURE_BINDING_3D);
      function sample(direction) {
        gl.uniform1f(progress, direction);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return pixels.filter((_, i) => i % 4 === 0);
      }
      const morning = sample(1/6), evening = sample(5/6);
      const brighter = evening.filter((v,i) => v - morning[i] > 16).length;
      const darker = evening.filter((v,i) => morning[i] - v > 16).length;
      // Remove just the front half of the participating medium, then the back.
      // Both changes must alter the rendered result independently of the sun.
      function clear(z) {
        gl.bindTexture(gl.TEXTURE_3D, volume);
        gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, z, 128, 64, 32, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(128*64*32));
        return sample(5/6);
      }
      const rear = clear(0), empty = clear(32);
      const front = rear.filter((v,i) => Math.abs(v-evening[i]) > 8).length;
      const back = empty.filter((v,i) => Math.abs(v-rear[i]) > 8).length;
      return { brighter, darker, front, back, area: width*height, error: gl.getError() };
    });
    return views;
  });
  assert.equal(stats.length, 3);
  for (const { brighter, darker, front, back, area, error } of stats) {
    assert.equal(error, 0);
    assert.ok(brighter > area * .01 && darker > area * .01, JSON.stringify(stats));
    assert.ok(front > area * .01 && back > area * .01, JSON.stringify(stats));
  }
});

test("all three sky volumes evolve, pause in hidden tabs and respect reduced motion", async t => {
  const page = await scene(t, "UTC", "2026-03-20T12:00:00Z");
  await page.locator(".tabstrip .plus").click();
  await page.waitForFunction(() => [...document.querySelectorAll(".daylight canvas")].every(canvas =>
    canvas.clientWidth && Math.abs(canvas.clientWidth - canvas.width) < 2));
  const clocks = () => page.locator(".daylight canvas").evaluateAll(nodes => nodes.map(node => {
    const gl = node.getContext("webgl2");
    const program = gl.getParameter(gl.CURRENT_PROGRAM);
    return gl.getUniform(program, gl.getUniformLocation(program, "clock"));
  }));
  const waitFrames = () => page.evaluate(() => new Promise(resolve => {
    let count = 0;
    function step() {
      if (++count >= 10) resolve();
      else requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }));
  const running = async () => {
    const before = await clocks();
    await waitFrames();
    const after = await clocks();
    assert.equal(after.length, 3);
    assert.ok(after.every((value,i) => value > before[i]));
  };
  const paused = async () => {
    const before = await clocks();
    await waitFrames();
    assert.deepEqual(await clocks(), before);
  };
  await running();
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await paused();
  await setTime(page, "2026-03-21T00:00:00Z");
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  assert.equal((await light(page)).stars, 1);
  await running();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await waitFrames();
  await paused();
  await page.locator("#pip-toy").click({ trial: true, timeout: 2000 });
});

test("mobile twilight keeps header and lead text readable through the ink change", async t => {
  await checkTwilight(t, false);
});

test("iPhone beta keeps the secondary setup action readable at twilight", async t => {
  await checkTwilight(t, true);
});

async function checkTwilight(t, iphone) {
  const page = await scene(t, "UTC", "2026-03-20T17:24:00Z", "", iphone);
  assert.equal(await page.locator(".hero a.cta").isVisible(), iphone);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addStyleTag({ content: "header, .hero { visibility: hidden }" });
  for (const time of ["17:12", "17:13", "17:24", "17:25", "18:05", "00:00"]) {
    await light(page, `2026-03-20T${time}:00Z`);
    // Wait for the GPU to receive this minute's uniforms after resizing.
    await page.waitForFunction(() => {
      const canvas = document.querySelector("body > .daylight canvas");
      const gl = canvas.getContext("webgl2");
      const program = gl.getParameter(gl.CURRENT_PROGRAM);
      const rendered = gl.getUniform(program, gl.getUniformLocation(program, "elevation"));
      const requested = Number(document.documentElement.style.getPropertyValue("--sky-altitude"));
      return canvas.width === 390 && Math.abs(rendered - requested) < .001;
    }, null, { timeout: 3000 });
    const image = await page.screenshot({ clip: { x: 0, y: 0, width: 390, height: 440 } });
    const contrast = await page.evaluate(async png => {
      const sky = new Image();
      sky.src = "data:image/png;base64," + png;
      await sky.decode();
      const ctx = new OffscreenCanvas(sky.width, sky.height).getContext("2d");
      ctx.drawImage(sky, 0, 0);
      const luminance = rgb => {
        const [r, g, b] = rgb.map(c => c <= 10 ? c / 3294.6 : ((c / 255 + 0.055) / 1.055) ** 2.4);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
      };
      const selectors = ["header", ".lead", "#agent-hint"];
      if (document.querySelector(".hero a.cta")) selectors.push("#agent-start");
      return selectors.map(selector => {
        const node = document.querySelector(selector);
        const ink = luminance(getComputedStyle(node).color.match(/\d+/g).map(Number));
        const { x, y, width, height } = node.getBoundingClientRect();
        let minimum = Infinity;
        for (let i = x; i < x + width; i += 8) {
          const background = luminance([...ctx.getImageData(i, y + height / 2, 1, 1).data]);
          minimum = Math.min(minimum, Math.max(ink / background, background / ink));
        }
        return minimum;
      });
    }, image.toString("base64"));
    assert.ok(contrast.every(ratio => ratio >= 4.5), `${time} contrast was ${contrast}`);
  }
}

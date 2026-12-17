import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { chromium, webkit } from "playwright";

for (const engine of [chromium, webkit]) {
  test(`${engine.name()} Pip follows two fingers, then one, then returns to rest`, (t) => checkGestures(t, engine));
}

async function checkGestures(t, engine) {
  const root = mkdtempSync(join(tmpdir(), "squishy-pip-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "builds"));
  execFileSync("python3", [join(import.meta.dirname, "build-site.py"), join(root, "builds"), join(root, "out")]);
  const browser = await engine.launch(engine === chromium ? { args: ["--enable-unsafe-swiftshader"] } : {});
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.goto(pathToFileURL(join(root, "out/index.html")).href);
  const pip = page.locator("#pip-toy canvas");
  assert.equal(await pip.evaluate((canvas) => getComputedStyle(canvas).touchAction), "none");

  // Reduced motion settles each gesture on the next frame. Measure rendered pixels before compositing.
  const gesture = (...events) => pip.evaluate(async (canvas, events) => {
    const rect = canvas.getBoundingClientRect();
    for (const [type, pointerId, x, y] of events) {
      canvas.dispatchEvent(new PointerEvent("pointer" + type, {
        bubbles: true, pointerType: "touch", pointerId,
        clientX: rect.left + rect.width * (0.5 + x),
        clientY: rect.top + rect.height / 2 + rect.width * y,
      }));
    }
    await new Promise(requestAnimationFrame);
    const { width, height } = canvas;
    const ctx = new OffscreenCanvas(width, height).getContext("2d");
    ctx.drawImage(canvas, 0, 0);
    const { data } = ctx.getImageData(0, 0, width, height);
    let left = width, right = 0, top = height, bottom = 0;
    for (let i = 0; i < width * height; i++) {
      if (!data[i * 4 + 3]) continue;
      const x = i % width, y = Math.floor(i / width);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    return { width: right - left, height: bottom - top, x: (left + right) / 2 };
  }, events);

  const hold = await gesture(["down", 1, -0.12, 0], ["down", 2, 0.12, 0]);
  const shift = await gesture(["move", 1, -0.06, 0], ["move", 2, 0.18, 0]);
  const spread = await gesture(["move", 1, -0.32, 0], ["move", 2, 0.32, 0]);
  const pinch = await gesture(["move", 1, -0.04, 0], ["move", 2, 0.04, 0]);
  const twist = await gesture(["move", 1, 0.06, -0.3], ["move", 2, 0.06, 0.3]);
  const one = await gesture(["up", 1, 0.06, -0.3]);
  const drag = await gesture(["move", 2, -0.2, 0]);
  const rest = await gesture(["cancel", 2, -0.2, 0]);
  assert.deepEqual(errors, []);
  assert.ok(hold.width > 0);
  assert.ok(shift.x > hold.x + hold.width * 0.08);
  assert.ok(spread.width > hold.width * 1.15);
  assert.ok(pinch.width < hold.width * 0.9);
  assert.ok(twist.height > twist.width && twist.x > hold.x);
  assert.notDeepEqual(drag, one);
  assert.ok(rest.height > one.height);
  assert.deepEqual(rest, hold);
}

import { webkit } from "playwright";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
function build() {
  const root = mkdtempSync(join(tmpdir(), "squishy-demo-"));
  try {
    mkdirSync(join(root, "builds"));
    execFileSync("python3", [
      join(import.meta.dirname, "build-site.py"),
      join(root, "builds"),
      join(root, "out"),
    ]);
    return readFileSync(join(root, "out/index.html"), "utf8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const home = process.env.SQUISHY_TEST_URL ? null : build();
test("The browser demo keeps synced history separate from open tabs", async (t) => {
  const b = await webkit.launch();
  t.after(() => b.close());
  const url = process.env.SQUISHY_TEST_URL || "https://preview.test/";
  for (const width of [1280, 800, 390, 320]) {
    const p = await b.newPage({
      viewport: { width, height: 940 },
      reducedMotion: width === 1280 ? "no-preference" : "reduce",
    });
    p.setDefaultTimeout(10000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("response", (r) => {
      if (r.status() >= 400) errors.push(r.url() + " " + r.status());
    });
    if (!process.env.SQUISHY_TEST_URL)
      await p.route("https://preview.test/**", (r) => r.fulfill({ body: home, contentType: "text/html" }));
    await p.goto(url);
    const l = (x) => p.locator("#browser-demo " + x),
      click = (x) => l(x).click(),
      txt = (x) => l(x).textContent();
    const visits = () => l(".linux-history button").allTextContents();
    const top = await l(".window").boundingBox();
    const check = async (key) => {
      const domain = key === "home" ? "executor.sh/browse" : key + ".com";
      assert.equal(await txt(".url"), domain);
      assert.equal(await txt(".address span"), domain);
      if (key === "home") assert.equal(await l(".linux-history .current").count(), 0);
      else assert.equal(await txt(".linux-history .current"), domain);
      assert.equal(await l(".current [role=tab]").getAttribute("data-open"), key);
      assert.ok(await l("[data-panel=" + key + "]").isVisible());
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth), width);
      assert.equal((await l(".window").boundingBox()).height, top.height);
      assert.ok(await l(".stage .demo-mark").isVisible());
      assert.ok(await l(".mini-art .demo-mark").isVisible());
    };
    await check("amazon");
    assert.match(await txt(".termtext"), /\$ sq history/);
    assert.deepEqual(await visits(), ["amazon.com", "reddit.com", "youtube.com"]);
    assert.equal(await p.locator("#browser-demo [role=tab]").count(), 3);
    assert.equal(await txt(".tiny-title"), "Executor Logo Sticker");
    const edges = () => l(".demo-mark").evaluateAll(marks => marks.map(el => getComputedStyle(el).borderColor));
    assert.deepEqual(await edges(), Array(2).fill("rgb(185, 151, 255)"));
    await click('[data-color="1"]');
    assert.equal(await l('[data-color="1"]').getAttribute("aria-pressed"), "true");
    assert.deepEqual(await edges(), Array(2).fill("rgb(255, 165, 204)"));
    await click(".listing .add");
    assert.equal(await txt(".phone-action .add"), "Added ✓ (1)");
    await click(".phone-action .add");
    assert.equal(await txt(".qty"), "2");
    await click(".basket");
    assert.match(await txt(".contents"), /2 × Rose sticker · \$29\.98/);
    await click("[data-action=clear]");
    assert.equal(await txt(".qty"), "0");
    await click(".search-demo button");
    assert.match(await txt(".contents"), /Executor Logo Sticker/);
    await click(".contents [data-open=amazon]");
    await click(".synced");
    assert.equal(await txt(".contents strong"), "Synced history");
    assert.match(await txt(".contents"), /Linux box/);
    await p.keyboard.press("Escape");
    await click("#tab-reddit");
    await check("reddit");
    assert.deepEqual(await visits(), ["reddit.com", "amazon.com", "youtube.com"]);
    await click(".post-actions [data-action=vote]");
    assert.equal(await txt(".phone-action b"), "249");
    await click(".phone-action [data-action=vote]");
    assert.equal(await txt(".post-actions b"), "248");
    await click(".post-actions [data-action=comments]");
    await click(".dismiss");
    await click(".linux-history [data-open=youtube]");
    await check("youtube");

    assert.equal(await l(".video > button").count(), 0);
    await click(".controls-film [data-action=play]");
    await p.waitForFunction(() => document.querySelector(".controls-film input").valueAsNumber > 0.2);
    await click(".phone-action [data-action=play]");
    assert.equal(await l(".controls-film button").getAttribute("aria-label"), "Play film");
    await l(".controls-film input").evaluate((el) => {
      el.value = 17;
      el.dispatchEvent(new Event("input"));
    });
    assert.equal(await txt(".phone-action time"), "0:17");
    assert.equal(await p.locator("body > .daylight canvas[data-film-time]").count(), 0);
    assert.equal(await l('.daylight canvas[data-film-time="68"]').count(), 2);
    await click(".toolbar .back");
    await check("reddit");
    assert.equal(await l("[data-film-time]").count(), 0);
    await click(".phone-bar .forward");
    await check("youtube");
    await click(".reload");
    assert.equal(await txt(".phone-action time"), "0:00");
    const beforeNewTab = await visits();
    await click(".tabstrip .plus");
    await check("home");
    assert.deepEqual(await visits(), beforeNewTab);
    await click(".shortcuts [data-open=amazon]");
    await check("amazon");
    await click("#tab-amazon");
    await p.keyboard.press("ArrowRight");
    await check("reddit");
    const beforeClose = await visits();
    if (width > 720) await click("[data-close=reddit]");
    else await p.keyboard.press("Delete");
    assert.equal(await l("#tab-reddit").count(), 0);
    assert.deepEqual(await visits(), beforeClose);
    await click(".linux-history [data-open=reddit]");
    await check("reddit");
    assert.equal((await visits()).length, 3);
    await click(".phone-tabs");
    await click(".contents [data-open=reddit]");
    await check("reddit");
    await click(".address");
    await click(".contents [data-open=youtube]");
    await check("youtube");
    await p.reload();
    await check("youtube");
    await click(".phone-bar .plus");
    await check("home");
    assert.deepEqual(errors, []);
    await p.close();
  }
});

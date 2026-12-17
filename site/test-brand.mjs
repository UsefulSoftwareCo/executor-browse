import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium, webkit } from "playwright";

const home = "https://executor.sh/browse";
const privacy = home + "/privacy";

for (const engine of [chromium, webkit]) {
  test(`${engine.name()} shows a static Executor mark and keeps navigation on the right host`, async t => {
    const root = mkdtempSync(join(tmpdir(), "browse-brand-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "builds"));
    execFileSync("python3", [join(import.meta.dirname, "build-site.py"), join(root, "builds"), join(root, "out")]);
    const browser = await engine.launch();
    t.after(() => browser.close());
    for (const [url, width] of [[home, 320], ["https://squishy.software/", 390], [home, 1280]]) {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        isMobile: width < 500,
        hasTouch: width < 500,
        reducedMotion: "reduce",
      });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => {
        if (message.type() === "error") errors.push(message.text());
      });
      await page.route("**/*", route => {
        const dest = route.request().url().split("#")[0];
        if (![home, privacy, url].includes(dest)) return route.abort();
        return route.fulfill({ path: join(root, "out", dest === privacy ? "privacy.html" : "index.html") });
      });
      await page.goto(url);
      const checkHeader = async () => {
        assert.equal(await page.locator(".brand").innerText(), "Executor Browse");
        assert.ok(await page.getByRole("link", { name: "GitHub" }).isVisible());
        assert.ok(await page.evaluate(() => {
          const brand = document.querySelector(".brand").getBoundingClientRect();
          const nav = document.querySelector("nav").getBoundingClientRect();
          return brand.right < nav.left && document.documentElement.scrollWidth === innerWidth;
        }));
      };
      await checkHeader();
      const marks = page.locator(".demo-mark");
      assert.equal(await marks.count(), 2);
      assert.ok(await marks.evaluateAll(nodes => nodes.every(node => {
        const style = getComputedStyle(node);
        const box = node.getBoundingClientRect();
        return box.width > 0 && Math.abs(box.width - box.height) < 1 &&
          style.touchAction === "auto" && style.pointerEvents === "none" &&
          !node.closest("button, a, [tabindex]") && !node.getAnimations().length &&
          node.querySelector("use").getAttribute("href") === "#executor-mark";
      })));
      await page.click("nav a:first-child");
      assert.equal(page.url(), url + "#install");
      await page.getByRole("link", { name: "Privacy" }).click();
      await page.waitForURL(privacy);
      await checkHeader();
      assert.equal(await page.locator(".brand").getAttribute("href"), home);
      await page.getByRole("link", { name: "Versions" }).click();
      await page.waitForURL(home + "#releases");
      assert.ok(await page.locator("#releases[open]").isVisible());
      assert.deepEqual(errors, []);
      await page.close();
    }
  });
}

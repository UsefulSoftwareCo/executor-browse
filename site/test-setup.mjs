import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { devices, webkit } from "playwright";

const invite = "https://testflight.apple.com/join/Ab12Cd34";

async function setup(t, platform, width = 1280, { beta, userAgent, touch = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "squishy-setup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = join(root, "builds", "0.1.1");
  mkdirSync(release, { recursive: true });
  for (const name of ["Malleable.dmg", "malleable-browser-linux.tar.gz"]) {
    writeFileSync(join(release, name), "fixture");
  }
  execFileSync("python3", [
    join(import.meta.dirname, "build-site.py"), join(root, "builds"), join(root, "out"),
    ...(beta ? ["--testflight-url", invite] : []),
  ]);
  const browser = await webkit.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width, height: 900 }, reducedMotion: "reduce", userAgent, hasTouch: touch, isMobile: touch,
  });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(({ platform, touch }) => {
    Object.defineProperty(navigator, "maxTouchPoints", { value: touch ? 5 : 0 });
    Object.defineProperty(navigator, "platform", { value: platform });
    Object.defineProperty(navigator, "clipboard", {
      value: { async writeText(text) {
        if (window.deny) throw new Error("denied");
        window.copied = text;
      } },
    });
  }, { platform, touch });
  await page.goto(pathToFileURL(join(root, "out/index.html")).href);
  return page;
}

test("the agent prompt sits above the preview and the three aligned choices sit below it", async t => {
  const page = await setup(t, "MacIntel");
  const [prompt, hint, preview, chrome, browser, server] = await Promise.all(
    ["#agent-start", "#agent-hint", ".window", "#chrome", "#browser", "#headless"].map(selector =>
      page.locator(selector).boundingBox()));
  assert.ok(prompt.y + prompt.height <= hint.y);
  assert.ok(hint.y + hint.height <= preview.y);
  assert.ok(preview.y + preview.height <= chrome.y);
  assert.equal(chrome.y, browser.y);
  assert.equal(browser.y, server.y);
  const actions = await Promise.all(["#chrome-download", ".latest a", "#server-copy"].map(selector =>
    page.locator(selector).boundingBox()));
  for (const action of actions) {
    assert.equal(action.y, actions[0].y);
    assert.equal(action.height, actions[0].height);
  }
  assert.equal(await page.locator(".latest a").getAttribute("data-platform"), "macOS");
  assert.equal(await page.locator(".latest a").innerText(), "Download for Mac");
  assert.match(await page.locator(".latest a").getAttribute("title"), /Apple silicon/);
  await page.click(".platforms summary");
  assert.equal(await page.locator(".platforms a:visible").getAttribute("data-platform"), "Linux");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".platforms a").isVisible(), false);
  await page.click("#agent-start");
  assert.match(await page.evaluate(() => window.copied), /Walk me through setting up Squishy/);
  assert.equal(await page.locator("#agent-start.copied").count(), 1);
  await page.click("#server-copy");
  assert.match(await page.evaluate(() => window.copied), / --headless$/);
  await page.evaluate(() => location.hash = "#releases");
  await page.waitForSelector("#releases[open]");
});

test("clipboard denial reveals and selects the requested text on a narrow screen", async t => {
  const page = await setup(t, "Win32", 320);
  assert.equal(await page.locator(".latest a:visible").count(), 2);
  assert.equal(await page.locator(".platforms").isVisible(), false);
  const choices = await page.locator(".choice").evaluateAll(cards => cards.map(card => card.getBoundingClientRect()));
  assert.equal(choices.length, 3);
  assert.ok(choices[0].bottom <= choices[1].top && choices[1].bottom <= choices[2].top);
  const preview = page.locator(".window");
  const before = await preview.boundingBox();
  await page.click("#agent-start");
  assert.equal(await page.textContent("#agent-hint"), "Prompt copied. Paste it into your agent’s chat.");
  assert.deepEqual(await preview.boundingBox(), before);
  await page.evaluate(() => window.deny = true);
  for (const [button, text] of [["#agent-start", "#agent-prompt"], ["#server-copy", "#headless-install"]]) {
    await page.click(button);
    assert.ok(await page.locator(text).isVisible());
    assert.equal(await page.evaluate(() => getSelection().toString()), await page.textContent(text));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
});

test("the four Chrome steps copy platform-specific paths and keep navigation still", async t => {
  const page = await setup(t, "Linux x86_64");
  await page.click("#setup-guide");
  assert.equal(await page.inputValue(".setup-os"), "Linux");
  for (const [os, downloads] of [["macOS", "~/Downloads/"], ["Windows", "%USERPROFILE%\\Downloads\\"]]) {
    await page.selectOption(".setup-os", os);
    const next = page.locator("#setup-next");
    const start = await next.boundingBox();
    const folder = downloads + "squishy-chrome-extension";
    for (const value of [folder + ".zip", "chrome://extensions", folder, "curl -fsSL https://squishy.software/sq/install | bash"]) {
      await page.click("#chrome-setup [data-copy]:visible");
      assert.equal(await page.evaluate(() => window.copied), value);
      assert.deepEqual(await next.boundingBox(), start);
      await next.click();
    }
    assert.equal(await page.locator("dialog").isVisible(), false);
    await page.click("#setup-guide");
  }
  await page.setViewportSize({ width: 320, height: 640 });
  assert.ok(await page.locator("dialog").evaluate(node => node.scrollWidth <= node.clientWidth));
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("dialog").isVisible(), false);
});

const iphone = devices["iPhone 15"].userAgent;
for (const [name, platform, userAgent, width] of [
  ["iPhone", "iPhone", iphone, 320],
  ["iPad in desktop mode", "MacIntel", devices["Desktop Safari"].userAgent, 834],
]) {
  test(`${name} leads with the public beta and keeps agent setup and desktop downloads accessible`, async t => {
    const page = await setup(t, platform, width, { beta: true, userAgent, touch: true });
    const hero = page.locator(".hero .cta");
    assert.equal(await hero.getAttribute("href"), invite);
    assert.equal(await hero.innerText(), "Download for iPhone\nTestFlight Beta");
    assert.equal(await page.locator(".latest a").getAttribute("href"), invite);
    assert.equal(await page.inputValue(".setup-os"), "macOS");
    const agent = page.locator("#agent-start");
    const action = await hero.boundingBox();
    const prompt = await agent.boundingBox();
    assert.ok(action.height >= 44 && prompt.height >= 44 && action.y + action.height <= prompt.y);
    await agent.tap();
    assert.equal(await page.evaluate(() => window.copied), await page.textContent("#agent-prompt"));
    await page.evaluate(() => window.deny = true);
    await agent.tap();
    assert.equal(await page.evaluate(() => getSelection().toString()), await page.textContent("#agent-prompt"));
    await page.tap(".platforms summary");
    assert.deepEqual(await page.locator(".platforms a:visible").evaluateAll(links => links.map(a => a.dataset.platform)),
      ["macOS", "Linux"]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await page.route(invite, route => route.fulfill({ body: "Test destination" }));
    await hero.tap();
    await page.waitForURL(invite);
  });
}

for (const [name, platform, userAgent, touch, preferred, beta = true] of [
  ["iPhone before launch", "iPhone", iphone, true, null, false],
  ["iOS 16", "iPhone", iphone.replace(/iPhone OS [\d_]+/, "iPhone OS 16_7"), true, null],
  ["Android", "Linux armv8l", devices["Pixel 7"].userAgent, true, null],
  ["Mac", "MacIntel", devices["Desktop Safari"].userAgent, false, "macOS"],
  ["Linux", "Linux x86_64", undefined, false, "Linux"],
  ["Windows", "Win32", undefined, false, null],
]) {
  test(`${name} keeps agent setup primary and offers the published platforms`, async t => {
    const page = await setup(t, platform, touch ? 390 : 1280, { beta, userAgent, touch });
    assert.equal(await page.locator(".hero .cta").getAttribute("id"), "agent-start");
    assert.equal(await page.locator(".platforms").isVisible(), Boolean(preferred));
    if (preferred) {
      assert.equal(await page.locator(".latest a").getAttribute("data-platform"), preferred);
      await page.click(".platforms summary");
    }
    const links = page.locator("#browser a:visible");
    assert.equal(await links.count(), beta ? 3 : 2);
    assert.equal(await page.locator(`#browser a[href="${invite}"]:visible`).count(), beta ? 1 : 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });
}

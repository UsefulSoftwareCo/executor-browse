import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { webkit } from "playwright";

async function setup(t, platform, width = 1280, windowsBeta = false) {
  const root = mkdtempSync(join(tmpdir(), "squishy-setup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = join(root, "builds", "0.1.1");
  mkdirSync(release, { recursive: true });
  for (const name of ["Executor-Browse.dmg", "executor-browse-linux.tar.gz"]) {
    writeFileSync(join(release, name), "fixture");
  }
  if (windowsBeta) {
    const beta = join(root, "builds", "0.7.7");
    mkdirSync(beta);
    writeFileSync(join(beta, "Executor-Browse-Setup.exe"), "fixture");
  }
  execFileSync("python3", [join(import.meta.dirname, "build-site.py"), join(root, "builds"), join(root, "out")]);
  const browser = await webkit.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(platform => {
    Object.defineProperty(navigator, "platform", { value: platform });
    Object.defineProperty(navigator, "clipboard", {
      value: { async writeText(text) {
        if (window.deny) throw new Error("denied");
        window.copied = text;
      } },
    });
  }, platform);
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
  const promptText = await page.evaluate(() => window.copied);
  assert.match(promptText, /Walk me through setting up Executor Browse/);
  assert.match(promptText, /Chrome.*extension.*Executor Browse.*always-on sync server/);
  assert.match(promptText, /any combination, including all three/i);
  assert.match(promptText, /even if .*desktop, ask if I want the server/i);
  assert.equal(await page.locator("#agent-start.copied").count(), 1);
  await page.click("#server-copy");
  assert.match(await page.evaluate(() => window.copied), / --headless$/);
  await page.evaluate(() => location.hash = "#releases");
  await page.waitForSelector("#releases[open]");
});

test("the extension choice and copied prompt explain cross-browser sync", async t => {
  const page = await setup(t, "MacIntel");
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const card = page.locator("#chrome");
    assert.equal(await card.locator("p").innerText(), "Sync logins between your browsers.");
    assert.ok(await card.evaluate(node => node.scrollWidth <= node.clientWidth));
  }
  await page.click("#agent-start");
  const prompt = await page.evaluate(() => window.copied);
  assert.match(prompt, /Ask which browsers and devices I use/);
  assert.match(prompt, /supports Chrome extensions and can connect to the local companion/);
  assert.doesNotMatch(prompt, /Chrome, Brave, Arc, or Helium/);
});

test("visitors can inspect what a paired server keeps before setup", async t => {
  const page = await setup(t, "MacIntel", 320);
  const disclosure = page.locator("#sign-in-sync");
  const preview = await page.locator(".window").boundingBox();
  const section = await disclosure.boundingBox();
  assert.ok(preview.y + preview.height <= section.y);
  const body = disclosure.locator("div");
  assert.equal(await body.isVisible(), false);
  await disclosure.locator("summary").focus();
  await page.keyboard.press("Enter");
  assert.equal(await body.isVisible(), true);
  const text = await body.innerText();
  assert.ok(text.trim().split(/\s+/).length <= 60);
  assert.match(text, /cookies and site storage/i);
  assert.match(text, /no central/i);
  assert.match(text, /administrator/i);
  assert.match(text, /sign in again/i);
  assert.match(text, /keeps its copy/i);
  assert.equal(await body.locator("a").getAttribute("href"), "https://executor.sh/browse/privacy");
  assert.equal(await page.evaluate(() => window.copied), undefined);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.keyboard.press("Enter");
  assert.equal(await body.isVisible(), false);
  await page.click("#agent-start");
  assert.match(await page.evaluate(() => window.copied), /Before pairing, explain/);
});

test("a wrapping copy confirmation keeps the preview in place", async t => {
  const page = await setup(t, "MacIntel");
  await page.addStyleTag({ content: "#agent-hint { font-family: monospace; width: 41ch; }" });
  const preview = page.locator(".window");
  const before = await preview.boundingBox();
  await page.click("#agent-start");
  assert.equal(await page.textContent("#agent-hint"), "Prompt copied. Paste it into your agent’s chat.");
  assert.deepEqual(await preview.boundingBox(), before);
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
  const copiedPrompt = await page.evaluate(() => window.copied);
  await page.evaluate(() => window.deny = true);
  for (const [button, text] of [["#agent-start", "#agent-prompt"], ["#server-copy", "#headless-install"]]) {
    await page.click(button);
    assert.ok(await page.locator(text).isVisible());
    const selected = await page.evaluate(() => getSelection().toString());
    assert.equal(selected, await page.textContent(text));
    if (button === "#agent-start") assert.equal(selected, copiedPrompt);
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
    const folder = downloads + "executor-browse";
    for (const value of [folder + ".zip", "chrome://extensions", folder, "curl -fsSL https://executor.sh/browse/install | bash"]) {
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

test("Windows beta warnings follow the installer in the primary and alternative downloads", async t => {
  for (const [platform, width] of [["Win32", 1280], ["MacIntel", 1280], ["iPhone", 320]]) {
    const page = await setup(t, platform, width, true);
    const group = platform === "MacIntel" ? ".platforms" : ".latest";
    if (platform === "MacIntel") {
      assert.equal(await page.locator("#windows-beta-note").isVisible(), false);
      await page.click(".platforms summary");
    }
    const link = page.locator(group + ' a[data-platform="Windows"]');
    assert.equal(await link.isVisible(), true);
    assert.equal(await link.getAttribute("href"), "https://executor.sh/browse/releases/0.7.7/Executor-Browse-Setup.exe");
    assert.equal(await link.getAttribute("aria-describedby"), "windows-beta-note");
    const note = page.locator(group + " #windows-beta-note");
    assert.equal(await note.isVisible(), true);
    assert.match(await note.textContent(), /Windows 11 · x64 · Beta.*unsigned/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
});

test("alternative downloads align labels, build details and icons across platforms", async t => {
  for (const [platform, width] of [["MacIntel", 1280], ["Linux x86_64", 320], ["Win32", 960]]) {
    const page = await setup(t, platform, width, true);
    await page.click(".platforms summary");
    const rows = await page.locator(".platforms a").evaluateAll(links => links.map(link => {
      const label = link.querySelector("span");
      const icon = link.querySelector("svg").getBoundingClientRect();
      const box = link.getBoundingClientRect();
      return {
        text: link.innerText, x: label?.getBoundingClientRect().x, icon: icon.x, height: box.height,
        fits: box.left >= 0 && box.right <= innerWidth && link.scrollWidth <= link.clientWidth,
      };
    }));
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.match(row.text, /^Download for (Mac\nApple silicon|Linux\nx86-64|Windows\nWindows 11 · x64 · Beta)/);
      assert.ok(row.fits && row.height >= 44);
    }
    assert.equal(rows[0].x, rows[1].x);
    assert.equal(rows[0].icon, rows[1].icon);
    assert.equal(rows[0].height, rows[1].height);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".platforms summary").evaluate(node => node === document.activeElement), true);
  }
});

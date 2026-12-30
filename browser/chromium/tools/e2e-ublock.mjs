// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.
//
// Linux, Node 24, no network. Runs a packaged browser, or a build with
// `tools/ublock.py "$OUT/resources"` applied, headless with throwaway profiles.
// CHROME=/path/to/chrome node browser/chromium/tools/e2e-ublock.mjs
// OLD_CHROME=<an earlier release> also tests updating from it and going back.
// HELIUM=<Helium's binary> also tests importing from Helium. Build browser/shell
// first. SHOTS=<folder> saves pictures.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const id = "fkgkibajhfbepljeaefdnfnegdcjomkh";
const extension = "chrome-extension://" + id + "/";
const chrome = process.env.CHROME;
assert(chrome, "set CHROME");
const shellDist = fileURLToPath(new URL("../../shell/dist", import.meta.url));
const run = await mkdtemp(path.join(tmpdir(), "browse-ublock-"));
const config = path.join(run, "config");
const pinned = JSON.parse(await readFile(new URL("../ublock.json", import.meta.url), "utf8"));

// Every host is this server, so nothing leaves the machine.
const requests = [];
const server = createServer((request, response) => {
  requests.push(request.headers.host + request.url);
  if (request.url.endsWith(".js")) {
    response.setHeader("content-type", "text/javascript");
    response.end("window.loaded = [...(window.loaded ?? []), location.host + ' ' + document.currentScript.src]");
  } else {
    response.setHeader("content-type", "text/html");
    response.end(`<!doctype html><title>Site</title><h1>Article</h1>
      <div class="ad-banner-728x90" style="width:300px;height:90px;background:#fc0">Banner ad</div>
      <div id="promo">Promo</div>
      <script src="http://cdn.example.test/app.js"></script>
      <script src="http://securepubads.g.doubleclick.net/tag/js/gpt.js"></script>
      <script src="http://www.googletagmanager.com/gtm.js"></script>`);
  }
});
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
const port = server.address().port;

async function poll(what, check, seconds = 40) {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(150);
  }
  throw new Error(`Timed out: ${what} (${last instanceof Error ? last.message : JSON.stringify(last)})`);
}

async function launch(profile, { binary = chrome, args = ["--executor-ublock=on"], desktop = false } = {}) {
  const child = spawn(
    binary,
    [
      ...(desktop
        ? ["--ozone-platform=headless", "--malleable-shell-bundled-dir=" + shellDist]
        : ["--headless=new"]),
      "--no-first-run",
      "--disable-gpu",
      "--password-store=basic",
      "--squishy-no-sidecar",
      "--remote-debugging-port=0",
      "--window-size=1100,800",
      `--host-resolver-rules=MAP * 127.0.0.1:${port}`,
      "--user-data-dir=" + profile,
      ...(process.env.SQUISHY_E2E_NO_SANDBOX ? ["--no-sandbox"] : []),
      ...args,
      "about:blank",
    ],
    {
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        ...process.env,
        HOME: run,
        XDG_CONFIG_HOME: config,
        XDG_CACHE_HOME: path.join(run, "cache"),
        MALLEABLE_CONFIG: path.join(run, "none.json"),
      },
    },
  );
  let log = "";
  const address = await new Promise((resolve, reject) => {
    child.stderr.on("data", (chunk) => {
      log += chunk;
      const match = log.match(/DevTools listening on (ws:\S+)/);
      if (match) resolve(match[1]);
    });
    child.on("exit", () => reject(new Error("The browser exited: " + log.slice(-2000))));
  });
  const socket = new WebSocket(address);
  await new Promise((open) => socket.addEventListener("open", open));
  let next = 0;
  const waiting = new Map();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    const reply = waiting.get(message.id);
    if (!reply) return;
    waiting.delete(message.id);
    message.error ? reply.reject(new Error(message.error.message)) : reply.resolve(message.result);
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const number = ++next;
      waiting.set(number, { resolve, reject });
      socket.send(JSON.stringify({ id: number, method, params, sessionId }));
    });
  const attach = async (targetId) => {
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await send(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true, userGesture: true },
        sessionId,
      );
      if (exceptionDetails) {
        throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      }
      return result.value;
    };
    return {
      targetId,
      evaluate,
      send: (method, params) => send(method, params, sessionId),
      close: () => send("Target.closeTarget", { targetId }),
    };
  };
  const open = async (url, context) => {
    const { targetId } = await send("Target.createTarget", { url, browserContextId: context });
    const page = await attach(targetId);
    await poll("page " + url, () => page.evaluate("document.readyState === 'complete' && location.href !== 'about:blank'"));
    return page;
  };
  const targets = async () => (await send("Target.getTargets")).targetInfos;
  // The interface of the desktop window.
  const shell = async () => {
    const target = await poll("shell", async () =>
      (await targets()).find((t) => t.url.startsWith("squishy-shell://app/?win=") && !t.url.includes("layer=")),
    );
    const page = await attach(target.targetId);
    await poll("shell bridge", () => page.evaluate("typeof __malleableShell === 'object'"));
    return {
      ...page,
      invoke: (method, params = {}) =>
        page.evaluate(`__malleableShell.invoke(${JSON.stringify(method)}, ${JSON.stringify(params)})`),
    };
  };
  return {
    send,
    open,
    attach,
    shell,
    targets,
    log: () => log,
    ready: () =>
      poll("uBlock Origin", async () => (await targets()).some((target) => target.url.startsWith(extension + "background"))),
    // Asks uBlock Origin itself, the way its own settings page does.
    async ask(channel, message) {
      const page = await open(extension + "dashboard.html");
      try {
        await poll("uBlock Origin's messages", () => page.evaluate("typeof vAPI === 'object' && !!vAPI.messaging"));
        return await page.evaluate(`vAPI.messaging.send(${JSON.stringify(channel)}, ${JSON.stringify(message)})`);
      } finally {
        await page.close();
      }
    },
    async close() {
      const gone = new Promise((exit) => child.on("exit", exit));
      await send("Browser.close").catch(() => {});
      await Promise.race([gone, sleep(15_000).then(() => child.kill("SIGKILL"))]);
    },
  };
}

// Visits a page and says which scripts ran and what is visible.
let visit = 0;
async function site(browser, host = "news.example.test") {
  const page = await browser.open(`http://${host}/?${++visit}`);
  await sleep(400);
  const seen = await page.evaluate(`(() => {
    const shown = (selector) => document.querySelector(selector).getClientRects().length > 0;
    return { scripts: (window.loaded ?? []).map((entry) => new URL(entry.split(" ")[1]).host),
             ad: shown(".ad-banner-728x90"), promo: shown("#promo"), text: shown("h1") };
  })()`);
  await page.close();
  assert(seen.text && seen.scripts.includes("cdn.example.test"), "the site itself must work");
  return { ...seen, blocked: !seen.scripts.some((name) => /doubleclick|googletagmanager/.test(name)) };
}

const blocks = (browser, host) =>
  poll("ads blocked", async () => {
    const seen = await site(browser, host);
    return seen.blocked && !seen.ad && seen;
  });

async function shot(page, name) {
  if (!process.env.SHOTS) return;
  const { data } = await page.send("Page.captureScreenshot", { format: "png" });
  await writeFile(path.join(process.env.SHOTS, name + ".png"), Buffer.from(data, "base64"));
}

async function storage(browser, keys) {
  const page = await browser.open(extension + "dashboard.html");
  const values = await page.evaluate(`new Promise((done) => chrome.storage.local.get(${JSON.stringify(keys)}, done))`);
  await page.close();
  return values;
}

// Turns uBlock Origin off for a site the way a person does, in its popup.
async function clickPowerButton(browser, host, extension = `chrome-extension://${id}/`) {
  const page = await browser.open(`http://${host}/`);
  const popup = await browser.open(extension + "dashboard.html");
  const tab = await popup.evaluate(
    `new Promise((done) => chrome.tabs.query({ url: "http://${host}/*" }, ([tab]) => done(tab.id)))`,
  );
  await popup.send("Page.navigate", { url: extension + "popup-fenix.html?tabId=" + tab });
  await poll("popup", () => popup.evaluate("!document.body.classList.contains('loading') && !!document.querySelector('#switch')"));
  assert(!(await popup.evaluate("document.body.classList.contains('off')")));
  await popup.evaluate("document.querySelector('#switch').click()");
  await poll("switch", () => popup.evaluate("document.body.classList.contains('off')"));
  await shot(popup, "popup-off");
  await sleep(300);
  await popup.close();
  await page.close();
}

const details = async (browser) => {
  const page = await browser.open("chrome://extensions/?id=" + id);
  const info = await page.evaluate(`chrome.developerPrivate.getExtensionInfo(${JSON.stringify(id)}).catch(() => null)`);
  await page.close();
  return info;
};

async function setEnabled(browser, enabled) {
  const page = await browser.open("chrome://extensions/");
  await page.evaluate(`chrome.management.setEnabled(${JSON.stringify(id)}, ${enabled})`);
  await page.close();
}

const preferences = async (profile) => JSON.parse(await readFile(path.join(profile, "Default/Preferences"), "utf8"));

const profile = (name) => path.join(run, name);

const tests = {
  async "a new profile blocks ads, keeps its settings and can't lose it"() {
    const where = profile("new");
    let browser = await launch(where);
    await browser.ready();
    await blocks(browser);
    const info = await details(browser);
    assert.equal(info.version, pinned.version);
    assert.equal(info.state, "ENABLED");
    assert.equal(info.mustRemainInstalled, true);
    assert.equal(info.incognitoAccess.isActive, true);
    assert.equal(info.fileAccess.isActive, false);
    assert.equal(info.pinnedToToolbar, true);
    const { selectedFilterLists } = await storage(browser, ["selectedFilterLists"]);
    assert.deepEqual(new Set(selectedFilterLists), new Set(["user-filters", ...pinned.lists]));

    // Private windows. uBlock Origin starts a separate copy for them, so it can
    // miss the first page there, as in every Chromium browser.
    const { browserContextId } = await browser.send("Target.createBrowserContext");
    await poll("ads blocked in a private window", async () => {
      const page = await browser.open(`http://private.example.test/?${++visit}`, browserContextId);
      await sleep(400);
      const scripts = await page.evaluate("(window.loaded ?? []).join()");
      await page.close();
      return /cdn\.example/.test(scripts) && !/doubleclick|googletagmanager/.test(scripts);
    });

    // A custom filter and the switch for one site.
    await browser.ask("dashboard", {
      what: "writeUserFilters",
      content: "news.example.test###promo",
      enabled: true,
      trusted: false,
    });
    await browser.ask("dashboard", { what: "reloadAllFilters" });
    await poll("custom filter", async () => !(await site(browser)).promo);
    await clickPowerButton(browser, "trusted.example.test");
    await poll("trusted site", async () => !(await site(browser, "trusted.example.test")).blocked);
    assert((await site(browser)).blocked);
    await sleep(1500);
    await browser.close();

    browser = await launch(where);
    await browser.ready();
    await poll("settings after a restart", async () => {
      const seen = await site(browser);
      return seen.blocked && !seen.promo;
    });
    assert(!(await site(browser, "trusted.example.test")).blocked);

    // Off is off, also after a restart.
    await setEnabled(browser, false);
    await poll("switched off", async () => {
      const seen = await site(browser);
      return !seen.blocked && seen.ad && seen.promo;
    });
    assert(!(await browser.targets()).some((target) => target.url.startsWith(extension)));
    await sleep(1000);
    await browser.close();
    browser = await launch(where);
    await sleep(3000);
    assert.equal((await details(browser)).state, "DISABLED");
    assert(!(await site(browser)).blocked);
    await setEnabled(browser, true);
    await browser.ready();
    await poll("on again", async () => {
      const seen = await site(browser);
      return seen.blocked && !seen.promo;
    });
    await browser.close();
  },

  async "Chromium's updater leaves it alone"() {
    const browser = await launch(profile("updater"));
    await browser.ready();
    await blocks(browser);
    requests.length = 0;
    const page = await browser.open("chrome://extensions/");
    await page.evaluate("chrome.developerPrivate.autoUpdate()").catch(() => {});
    await sleep(2000);
    await page.close();
    assert.equal((await details(browser)).version, pinned.version);
    assert(!requests.some((request) => request.includes("update.xml")), requests.join("\n"));
    await browser.close();
  },

  async "the desktop window shows its button, and every Identity is covered"() {
    const browser = await launch(profile("desktop"), { desktop: true });
    await browser.ready();
    const shell = await browser.shell();
    const listed = await poll("extension in the interface", async () =>
      (await shell.invoke("extensions.list")).find((entry) => entry.id === id && entry.iconDataUrl),
    );
    assert.equal(listed.pinned, true);
    assert.equal(listed.enabled, true);
    await poll("toolbar button", () =>
      shell.evaluate(`!!document.querySelector('.extensions [aria-label*="uBlock"], .extensions [title*="uBlock"]')`),
    );
    await blocks(browser);
    // An Identity's tabs use their own storage partition.
    const context = "3d6c2f5e-9a41-4b7c-8d10-5f2e7a9b6c31";
    await shell.invoke("tabs.create", { url: "http://identity.example.test/", contextId: context });
    const target = await poll("Identity tab", async () =>
      (await browser.targets()).find((t) => t.url.startsWith("http://identity.example.test")),
    );
    const page = await browser.attach(target.targetId);
    const seen = await poll("Identity page", () =>
      page.evaluate(`window.loaded && ({
        scripts: window.loaded.join(), ad: document.querySelector(".ad-banner-728x90").getClientRects().length > 0 })`),
    );
    await sleep(500);
    assert(!/doubleclick|googletagmanager/.test(seen.scripts), seen.scripts);
    assert(!(await page.evaluate("document.querySelector('.ad-banner-728x90').getClientRects().length > 0")));
    await sleep(500);
    await shot(shell, "desktop");
    // It can't be removed, only turned off.
    await assert.rejects(shell.invoke("extensions.remove", { extensionId: id }));
    await browser.close();
  },

  async "agents' browsers don't get it unless asked"() {
    for (const args of [[], ["--executor-ublock=off"]]) {
      const where = profile("agent" + args.length);
      const browser = await launch(where, { args });
      await sleep(3000);
      assert(!(await browser.targets()).some((target) => target.url.startsWith(extension)));
      assert(!(await site(browser)).blocked);
      await browser.close();
      assert(!(await preferences(where)).extensions?.pinned_extensions?.includes(id));
    }
  },
};

if (process.env.OLD_CHROME) {
  tests["an update adds it to an existing profile, and going back keeps the profile"] = async () => {
    const where = profile("update");
    let browser = await launch(where, { binary: process.env.OLD_CHROME, args: [] });
    let page = await browser.open("http://news.example.test/");
    await page.evaluate("localStorage.setItem('kept', 'yes'); document.cookie = 'kept=yes; max-age=9999'");
    await sleep(1500);
    await browser.close();
    const kept = async () => {
      page = await browser.open("http://news.example.test/");
      assert.equal(await page.evaluate("localStorage.getItem('kept') + document.cookie"), "yeskept=yes");
      await page.close();
    };
    browser = await launch(where);
    await browser.ready();
    await blocks(browser);
    await kept();
    await browser.close();
    browser = await launch(where, { binary: process.env.OLD_CHROME, args: [] });
    await kept();
    await browser.close();
    browser = await launch(where);
    await browser.ready();
    await blocks(browser);
    await kept();
    await browser.close();
  };
}

if (process.env.HELIUM) {
  tests["settings come over from Helium, and extensions that can't are listed"] = async () => {
    const helium = "chrome-extension://blockjmkbacgjkknlgpkjjiijinjdanf/";
    const source = path.join(config, "net.imput.helium");
    let browser = await launch(source, { binary: process.env.HELIUM, args: [] });
    await poll("Helium's uBlock Origin", async () =>
      (await browser.targets()).some((target) => target.url.startsWith(helium + "background")),
    );
    await sleep(4000);
    await clickPowerButton(browser, "trusted.example.test", helium);
    const page = await browser.open(helium + "dashboard.html");
    await poll("messages", () => page.evaluate("typeof vAPI === 'object' && !!vAPI.messaging"));
    await page.evaluate(`vAPI.messaging.send("dashboard", { what: "writeUserFilters",
      content: "news.example.test###promo", enabled: true, trusted: false })`);
    await sleep(2500);
    const lists = await page.evaluate(
      `new Promise((done) => chrome.storage.local.get("selectedFilterLists", (all) => done(all.selectedFilterLists)))`,
    );
    await browser.close();

    browser = await launch(profile("import"), { desktop: true });
    await browser.ready();
    await blocks(browser);
    assert((await site(browser)).promo);
    const shell = await browser.shell();
    const [found] = await shell.invoke("browserImport.list");
    assert.equal(found.browser, "helium");
    // Everything Helium offers, so the settings travel with the other data.
    assert(found.kinds.includes("extensions") && found.kinds.includes("history"));
    const result = await shell.invoke("browserImport.run", { id: found.id, kinds: found.kinds });
    assert.equal(result.ublock, "imported");
    assert.deepEqual(result.items.filter((item) => item.error), []);
    assert(result.items.find((item) => item.kind === "history").imported > 0);
    assert(!result.leftOut.some((entry) => /uBlock/.test(entry.name)));
    await poll("imported settings", async () => {
      const news = await site(browser);
      return news.blocked && !news.promo && !(await site(browser, "trusted.example.test")).blocked;
    });
    const { selectedFilterLists } = await storage(browser, ["selectedFilterLists"]);
    assert.deepEqual(
      new Set(selectedFilterLists),
      new Set(lists.filter((list) => !list.startsWith("helium-") && !list.includes("helium"))),
    );
    // Importing again changes nothing.
    assert.equal((await shell.invoke("browserImport.run", { id: found.id, kinds: ["extensions"] })).ublock, "imported");
    await poll("the same again", async () => !(await site(browser)).promo);
    await browser.close();

    // Someone who had it off there gets their settings, and it stays off.
    for (const name of ["Preferences", "Secure Preferences"]) {
      const file = path.join(source, "Default", name);
      const preferences = JSON.parse(await readFile(file, "utf8"));
      const entry = preferences.extensions?.settings?.[new URL(helium).host];
      if (entry) {
        entry.disable_reasons = [1];
        await writeFile(file, JSON.stringify(preferences));
      }
    }
    browser = await launch(profile("import-off"), { desktop: true });
    await browser.ready();
    const quiet = await browser.shell();
    const off = await quiet.invoke("browserImport.run", { id: found.id, kinds: ["extensions"] });
    assert.deepEqual([off.ublock, off.ublockOff], ["imported", true]);
    await poll("switched off", async () => !(await site(browser)).blocked);
    await browser.close();
    browser = await launch(profile("import-off"), { desktop: true });
    await sleep(8000);
    assert(!(await site(browser)).blocked);
    await setEnabled(browser, true);
    await poll("imported settings once it is on", async () => {
      const news = await site(browser);
      return news.blocked && !news.promo;
    });
    await browser.close();
  };
}

let failed = 0;
for (const [name, test] of Object.entries(tests)) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) continue;
  const start = Date.now();
  try {
    await test();
    console.log(`ok   ${name} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n${error.stack}`);
  }
}
server.close();
server.closeAllConnections();
if (process.env.KEEP_RUN) console.log("Kept " + run);
else await rm(run, { recursive: true, force: true });
process.exit(failed ? 1 : 0);

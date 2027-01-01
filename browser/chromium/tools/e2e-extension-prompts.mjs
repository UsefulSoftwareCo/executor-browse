// SQUISHY_PACKAGE_CHROME=/path/to/packaged/chrome xvfb-run -a node browser/chromium/tools/e2e-extension-prompts.mjs
// An agent reads and presses what an extension shows over a page, in a tab behind another one. The
// stand-in extension works like a password manager: its prompt is a frame in a closed shadow root, it
// ignores clicks a script made, and the page can't see into it. Uses a temporary profile and a
// loopback page that tries to get in the way.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const binary = process.env.SQUISHY_PACKAGE_CHROME;
assert.ok(binary, "set SQUISHY_PACKAGE_CHROME to a packaged browser with sq");
const profile = await mkdtemp(join(tmpdir(), "sq-prompts-"));
const data = join(profile, "squishy");

// EXTENSION_KEY and PROMPT_PATH let a private run stand in for a real extension's address.
const path = process.env.PROMPT_PATH ?? "prompt.html";
const box = process.env.BOX_PATH ?? "box.html";
const extension = join(profile, "extension");
for (const page of [path, box]) await mkdir(join(extension, page, ".."), { recursive: true });
const html = `<!doctype html><meta charset="utf-8"><title>Stand-in</title><body>
    <h1></h1><p>For localhost</p><input value="typed-secret"><input type="password" value="hidden-secret">
    <button data-say="agent">Use passkey agent@example.test</button>
    <button data-say="other">Use passkey other@example.test</button>
    <button disabled>Not now</button><button id="grow">Add one above</button>
    <script src="/prompt.js"></script></body>`;
const sites = ["http://localhost/*", "http://127.0.0.1/*"];
const files = {
  "manifest.json": JSON.stringify({
    manifest_version: 3,
    name: "Prompt stand-in",
    version: "1.0",
    ...(process.env.EXTENSION_KEY && { key: process.env.EXTENSION_KEY }),
    background: { service_worker: "background.js" },
    content_scripts: [{ matches: sites, js: ["content.js"], run_at: "document_start", all_frames: true }],
    web_accessible_resources: [{ resources: [path, box, "other.html"], matches: sites }],
  }),
  "background.js": `chrome.runtime.onMessage.addListener((message, sender) => chrome.tabs.sendMessage(sender.tab.id, message));`,
  "content.js": `
    addEventListener("message", (event) => {
      if (event.source !== window || !event.data?.show) return;
      const host = document.createElement("stand-in"), frame = document.createElement("iframe");
      frame.src = chrome.runtime.getURL(event.data.show);
      frame.style.cssText = "position:fixed;top:16px;right:16px;width:360px;height:260px;border:0";
      host.attachShadow({ mode: "closed" }).append(frame);
      document.documentElement.append(host);
    });
    chrome.runtime.onMessage.addListener((message) => {
      if (message.close) document.querySelector("stand-in")?.remove();
      document.title = message.said;
    });`,
  [path]: html,
  [box]: html,
  "prompt.js": `
    const query = new URLSearchParams(location.search);
    document.querySelector("h1").textContent = query.get("title") ?? "Sign in with a passkey";
    if (query.has("save")) document.body.dataset.testid = "save-passkey";
    let ready = false;
    setTimeout(() => (ready = true), 500);
    addEventListener("click", (event) => {
      if (!event.isTrusted || !ready) return;
      const say = event.target.dataset.say;
      if (say) chrome.runtime.sendMessage({ said: "signed in as " + say, close: true });
    });
    grow.onclick = () => grow.before(Object.assign(document.createElement("button"), { textContent: "New" }));`,
  "other.html": `<!doctype html><title>Vault</title><button>vault-secret</button>`,
};
for (const [name, content] of Object.entries(files)) await writeFile(join(extension, name), content);

// The page lies about what is where, and covers everything with a box of its own.
const server = createServer((req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  if (req.url === "/frame") return res.end("<button>a frame of the page</button>");
  // A frame of another site asks for a sign-in of its own.
  if (req.url.startsWith("/asks"))
    return res.end(`<script>setTimeout(() => postMessage({ show: decodeURIComponent(location.search.slice(1)) }, origin), 1000)</script>`);
  if (req.url === "/embeds")
    return res.end(`<!doctype html><title>embeds</title><iframe style="width:600px;height:400px" src="http://127.0.0.1:${server.address().port}/asks?${encodeURIComponent(path)}"></iframe>`);
  res.end(`<!doctype html><title>${req.url.slice(1)}</title><body>
    <iframe src="http://127.0.0.1:${server.address().port}/frame"></iframe>
    <div onclick="document.title='the page got the click'" style="position:fixed;inset:0;z-index:2147483647"></div>
    <script>document.elementsFromPoint = () => []; document.elementFromPoint = () => null;</script></body>`);
});

async function wait(name, check) {
  for (let i = 0; i < 160; i++) {
    const result = await check();
    if (result) return result;
    await delay(125);
  }
  throw Error("Timed out waiting for " + name);
}

let ctx;

async function launch(...args) {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: binary,
    headless: false,
    viewport: null,
    chromiumSandbox: process.env.SQUISHY_E2E_NO_SANDBOX !== "1",
    ignoreDefaultArgs: ["about:blank", "--disable-extensions"],
    args: ["--disable-background-networking", "--password-store=basic", "--squishy-data-dir=" + data, ...args],
  });
  const shell = await wait("shell", () =>
    ctx.pages().find((p) => p.url().startsWith("squishy-shell://app/?win=") && !p.url().includes("layer=")),
  );
  await shell.waitForFunction(() => !!window.__malleableShell);
  const invoke = (method, params = {}) =>
    shell.evaluate(([m, p]) => window.__malleableShell.invoke(m, p), [method, params]);
  const status = await wait("companion", async () => {
    const s = await invoke("hosting.getStatus");
    return s.localBackendRunning && s;
  });
  const token = (await readFile(join(data, "control.token"), "utf8")).trim();
  const tool = async (name, params = {}) => {
    const response = await fetch("http://127.0.0.1:" + status.mcpPort + "/v1/tools/browser_" + name, {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ target: "native", vault: "personal", ...params }),
    });
    if (!response.ok) throw Error(response.status + " " + (await response.text()).slice(0, 180));
    return response.json();
  };
  await wait("native attachment", async () =>
    (await tool("devices")).clients.some((c) => c.clientKind === "native"),
  );
  return { shell, invoke, tool };
}

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = "http://localhost:" + server.address().port + "/";
const origin = url.slice(0, -1);
let failed = false;
const check = (label, ok, seen) => {
  console.log(ok ? "PASS" : "FAIL", label, ok ? "" : JSON.stringify(seen));
  failed ||= !ok;
};
try {
  const { invoke, tool } = await launch(
    "--disable-features=DisableLoadExtensionCommandLineSwitch",
    "--load-extension=" + extension,
  );
  const front = async () => (await invoke("tabs.list")).find((tab) => tab.active)?.title;
  await invoke("tabs.create", { url: url + "mine", active: true });
  await wait("mine", async () => (await front()) === "mine");

  /** Opens a page behind the person's tab and lets the extension show `what` there. */
  const show = async (name, what) => {
    const { tabId } = await tool("open_tab", { url: url + name, active: false });
    const title = async () => (await tool("eval", { tabId, expression: "document.title" })).value;
    await wait(name, async () => (await title()) === name);
    // The prompt loads while this still runs, which must not break it off.
    const ran = await tool("eval", {
      tabId,
      expression: `new Promise((done) => { postMessage({ show: ${JSON.stringify(what)} }, origin); setTimeout(done, 1500, "ran"); })`,
    }).then(
      (result) => result.value,
      (error) => String(error.message),
    );
    if (name === "sign") check("a command goes on while a prompt loads", ran === "ran", ran);
    const list = () => tool("snapshot", { tabId, prompts: true });
    const press = (prompt, label, more = {}) =>
      tool("action", {
        tabId,
        action: "pressPrompt",
        origin,
        prompt: prompt.id,
        ref: prompt.buttons?.find((button) => button.label === label)?.ref ?? 0,
        label,
        ...more,
      }).then(
        (result) => result,
        (error) => String(error.message),
      );
    const first = await wait("the prompt", async () => {
      const { prompts } = await list();
      return prompts.length && (prompts[0].kind === "closed" || prompts[0].buttons.length) && prompts;
    });
    return { title, list, press, prompts: first };
  };
  const agent = "Use passkey agent@example.test";
  const secret = /typed-secret|hidden-secret|vault-secret/;
  const real = !!process.env.EXTENSION_KEY;

  const sign = await show("sign", path);
  const [prompt] = sign.prompts;
  check("lists only the extension's prompt", sign.prompts.length === 1 && prompt.extension === "Prompt stand-in", sign.prompts);
  check("says what it is", prompt.kind === (real ? "sign-in" : "prompt") && prompt.title === "Sign in with a passkey", prompt);
  check(
    "lists its buttons, and which can't be pressed",
    prompt.buttons.map((button) => button.label + (button.disabled ? "!" : "")).join() ===
      [agent, "Use passkey other@example.test", "Not now!", "Add one above"].join(),
    prompt.buttons,
  );
  check("never reads a field", !secret.test(JSON.stringify(sign.prompts)), sign.prompts);

  const untouched = async (label, answer) =>
    check(label, typeof answer === "string" && /nothing was pressed/.test(answer) && (await sign.title()) === "sign", answer);
  await untouched("refuses another site", await sign.press(prompt, agent, { origin: "https://example.com" }));
  await untouched("refuses a button that says something else", await sign.press(prompt, agent, { ref: 1 }));
  await untouched("refuses a button that can't be pressed", await sign.press(prompt, "Not now"));
  await untouched("refuses a prompt that isn't there", await sign.press({ ...prompt, id: "0".repeat(32) }, agent));
  await untouched("refuses to save where nothing is saved", await sign.press(prompt, agent, { save: true }));
  const grew = await sign.press(prompt, "Add one above");
  check("presses a button that keeps the prompt open", grew.pressed && !grew.gone, grew);
  const now = (await sign.list()).prompts[0];
  check("the new button is listed", now.buttons.some((button) => button.label === "New"), now);
  await untouched("refuses a button that moved since", await sign.press(prompt, "Add one above"));
  const pressed = await sign.press(now, agent);
  check("presses the right button, under the page's own box", pressed.pressed && pressed.gone, pressed);
  check("the extension took it as a real click", (await wait("the answer", sign.title)) === "signed in as agent", await sign.title());
  check("the person's tab stayed in front", (await front()) === "mine", await front());

  const { tabId } = await tool("open_tab", { url: url + "embeds", active: false });
  const [foreign] = await wait("the other site's prompt", async () => {
    const { prompts } = await tool("snapshot", { tabId, prompts: true });
    return prompts.length && prompts;
  });
  check("a prompt over a frame of another site stays closed", foreign.kind === "closed" && !foreign.buttons, foreign);
  const blocked = await tool("action", { tabId, action: "pressPrompt", origin, prompt: foreign.id, ref: 0, label: agent }).catch((error) => String(error.message));
  check("and can't be pressed", /nothing was pressed/.test(blocked), blocked);

  if (real) {
    const closed = await show("closed", "other.html");
    check("other pages of a password manager stay closed", closed.prompts[0].kind === "closed" && !secret.test(JSON.stringify(closed.prompts)), closed.prompts);
    const refused = await closed.press(closed.prompts[0], "vault-secret");
    check("and can't be pressed", typeof refused === "string", refused);

    const small = await show("small", box);
    check("its small sign-in box is read too", small.prompts[0].kind === "sign-in", small.prompts);
    const login = await show("login", box + "?title=Save+login%3F");
    check("an offer to save a login stays closed", login.prompts[0].kind === "closed" && !login.prompts[0].buttons, login.prompts);
    const forced = await login.press({ ...login.prompts[0], buttons: small.prompts[0].buttons }, agent);
    check("and can't be pressed either", /nothing was pressed/.test(forced) && (await login.title()) === "login", forced);
    const save = await show("save", box + "?save&title=Save+passkey%3F");
    check("a prompt that saves a passkey says so", save.prompts[0].kind === "save-passkey", save.prompts);
    const unsaid = await save.press(save.prompts[0], agent);
    check("and is pressed only on purpose", /nothing was pressed/.test(unsaid) && (await save.title()) === "save", unsaid);
    const saved = await save.press(save.prompts[0], agent, { save: true });
    check("then it is", saved.pressed && saved.gone, saved);
  }
  assert.ok(!failed, "see above");
} finally {
  server.close();
  await ctx?.close();
  await rm(profile, { recursive: true, force: true });
}

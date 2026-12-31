// SQUISHY_PACKAGE_CHROME=/path/to/packaged/chrome xvfb-run -a node browser/chromium/tools/e2e-agent-passkey.mjs
// A passkey request an agent causes in its tab must not go looking for a phone: that uses Bluetooth,
// and macOS asks the person for it with a dialog that takes their keyboard. A request the person
// makes, in any tab, still offers their phone. Reads the browser's own log. Uses a temporary profile
// and a loopback page. The person's clicks are real X input (python3 and libXtst).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const binary = process.env.SQUISHY_PACKAGE_CHROME;
assert.ok(binary, "set SQUISHY_PACKAGE_CHROME to a packaged browser with sq");
const profile = await mkdtemp(join(tmpdir(), "sq-agent-passkey-"));
const data = join(profile, "squishy");
const log = join(profile, "browser.log");

const server = createServer((req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  const name = req.url.slice(1);
  if (name === "opens") {
    return res.end(`<!doctype html><title>opens</title><a id="link" target="_blank" href="/child">open</a>`);
  }
  res.end(`<!doctype html><title>${name}</title><body>
    <button id="ask" style="position:fixed;inset:0;width:100%" onclick="document.title+=' asked';navigator.credentials.get({publicKey:{
      challenge:new Uint8Array(32),rpId:'localhost',timeout:60000,allowCredentials:[]}}).catch(()=>{})">Sign in with a passkey</button>
    <script>if (document.title === "child") setTimeout(() => ask.onclick(), 1500)</script></body>`);
});

async function wait(name, check) {
  for (let i = 0; i < 160; i++) {
    const result = await check();
    if (result) return result;
    await delay(125);
  }
  throw Error("Timed out waiting for " + name);
}

/** A mouse click by the person, at a point of the screen. */
const realClick = (x, y) =>
  execFileSync("python3", [
    "-I",
    "-c",
    `import ctypes, sys, time
x11, xtst = ctypes.CDLL("libX11.so.6"), ctypes.CDLL("libXtst.so.6")
x11.XOpenDisplay.restype = ctypes.c_void_p
display = ctypes.c_void_p(x11.XOpenDisplay(None))
xtst.XTestFakeMotionEvent(display, -1, int(sys.argv[1]), int(sys.argv[2]), 0)
x11.XSync(display, 0)
time.sleep(0.05)
for down in (1, 0):
    xtst.XTestFakeButtonEvent(display, 1, down, 0)
    x11.XSync(display, 0)
    time.sleep(0.03)`,
    String(Math.round(x)),
    String(Math.round(y)),
  ]);

let ctx;

async function launch(...args) {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: binary,
    headless: false,
    viewport: null,
    chromiumSandbox: process.env.SQUISHY_E2E_NO_SANDBOX !== "1",
    ignoreDefaultArgs: ["about:blank"],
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
let failed = false;
const check = (label, ok) => {
  console.log(ok ? "PASS" : "FAIL", label);
  failed ||= !ok;
};
try {
  const { shell, invoke, tool } = await launch(
    "--enable-logging",
    "--log-file=" + log,
    "--vmodule=device_event_log_impl=1",
  );
  const tabs = () => invoke("tabs.list");
  const titled = (title) => wait(title, async () => (await tabs()).find((tab) => tab.title === title));
  const read = () => readFile(log, "utf8").catch(() => "");
  /** What the browser logs about passkeys after `ask` made the page called `name` request one. */
  const logged = async (name, ask) => {
    const before = (await read()).length;
    await ask();
    await titled(name + " asked");
    await wait("the request", async () => /FIDO/.test((await read()).slice(before)));
    await delay(3000);
    return (await read()).slice(before).split("\n").filter((line) => /FIDO/.test(line)).join("\n");
  };
  const phone = (lines) => /bluetooth|\bBLE\b/i.test(lines);
  /** The middle of the page of the tab in front, on the screen. */
  const middle = async () => {
    const box = await shell.evaluate(() => [screenX, screenY, innerWidth, innerHeight]);
    return [box[0] + box[2] * 0.65, box[1] + box[3] * 0.6];
  };

  await invoke("tabs.create", { url: url + "mine", active: true });
  await titled("mine");
  await delay(1000);
  const mine = await logged("mine", async () => realClick(...(await middle())));
  check("the person's own tab looks for a phone", phone(mine));

  const agent = await tool("open_tab", { url: url + "agent", active: false });
  await titled("agent");
  const theirs = await logged("agent", () =>
    tool("action", { tabId: agent.tabId, action: "click", selector: "#ask" }),
  );
  check("an agent's tab makes the request, and never looks for a phone", !phone(theirs));

  const shared = await tool("open_tab", { url: url + "shared", active: false });
  await invoke("tabs.focus", { tabId: (await titled("shared")).id });
  await delay(1000);
  const persons = await logged("shared", async () => realClick(...(await middle())));
  check("the person's own click in an agent's tab looks for a phone", phone(persons));
  await invoke("tabs.create", { url: url + "opens", active: true });
  await titled("opens");
  const opens = (await tool("list_tabs")).tabs.find((tab) => tab.url.endsWith("/opens"));
  const child = await logged("child", () =>
    tool("action", { tabId: opens.tabId, action: "click", selector: "#link" }),
  );
  check("a tab an agent opens from the person's tab never looks for a phone", !phone(child));
  if (process.env.SHOW_LOG) console.log("mine:\n" + mine + "\nagent:\n" + theirs + "\nshared:\n" + persons);
  assert.ok(!failed, "see above");
} finally {
  server.close();
  await ctx?.close();
  await rm(profile, { recursive: true, force: true });
}

// CHROME=/path/to/packaged/browser node browser/chromium/tools/e2e-headless-desktop.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { chromium } from "playwright";

assert.ok(process.env.CHROME, "set CHROME to the patched browser");
assert.equal(process.platform, "darwin", "run on macOS");
const system = (script, ...args) =>
  JSON.parse(
    execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, ...args], {
      encoding: "utf8",
    }),
  );
const server = createServer((request, response) =>
  response.setHeader("content-type", "text/html").end(request.headers["user-agent"]),
);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch({
  executablePath: process.env.CHROME,
  chromiumSandbox: true,
  headless: true,
  args: [
    "--executor-headless-desktop",
    "--squishy-no-sidecar",
    "--executor-disable-agent-server",
  ],
});
try {
  const page = await browser.newPage({ viewport: null });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const seen = await page.evaluate(async () => ({
    sent: document.body.textContent,
    userAgent: navigator.userAgent,
    details: await navigator.userAgentData.getHighEntropyValues(["fullVersionList", "architecture"]),
    screen: [screen.width, screen.height, screen.availHeight, devicePixelRatio],
    focused: document.hasFocus(),
    visibility: document.visibilityState,
  }));

  assert.equal(seen.sent, seen.userAgent);
  assert.doesNotMatch(seen.userAgent, /headless/iu);
  assert.ok(seen.details.architecture);
  assert.ok(
    seen.details.fullVersionList.some(({ version }) => version === browser.version()),
    JSON.stringify(seen.details),
  );

  const real = system(`ObjC.import("AppKit");
    const screen = $.NSScreen.screens.objectAtIndex(0);
    const { size } = screen.frame;
    JSON.stringify([size.width, size.height, screen.visibleFrame.size.height, screen.backingScaleFactor])`);
  assert.deepEqual([seen.screen[0], seen.screen[1], seen.screen[3]], [real[0], real[1], real[3]]);
  // The work area leaves out the menu bar and the Dock.
  assert.ok(Math.abs(seen.screen[2] - real[2]) <= 1, `${seen.screen[2]} ${real[2]}`);
  assert.deepEqual([seen.focused, seen.visibility], [true, "visible"]);

  await page.evaluate(() => void open("about:blank", "", "popup,width=300,height=200"));
  const client = await browser.newBrowserCDPSession();
  const { processInfo } = await client.send("SystemInfo.getProcessInfo");
  const { id } = processInfo.find(({ type }) => type === "browser");
  const shown = system(
    `ObjC.import("AppKit"); ObjC.import("CoreGraphics");
    function run([id]) {
      const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0)));
      return JSON.stringify({
        listed: windows.length,
        own: windows.filter((window) => window.kCGWindowOwnerPID === Number(id)).length,
        policy: Number($.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(id)).activationPolicy),
      });
    }`,
    String(id),
  );
  assert.ok(shown.listed > 0);
  assert.equal(shown.own, 0, "a window is on the screen");
  assert.notEqual(shown.policy, 0, "the browser is in the Dock");
  console.log("headless desktop checks passed");
} finally {
  await browser.close();
  server.close();
}

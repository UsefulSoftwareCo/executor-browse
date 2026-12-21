// CHROME=/path/to/packaged/browser node browser/chromium/tools/e2e-viewer-windows.mjs
//
// macOS. Starts the browser with a window server (not headless) and puts one
// window on screen for a moment.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";

assert.ok(process.env.CHROME, "set CHROME to the patched browser");
assert.equal(process.platform, "darwin", "viewer windows are macOS only");

// Windows of the process the window server has on screen: what a person
// sees, whatever the browser believes about its own windows.
const countScript = `
ObjC.import("CoreGraphics");
function run(argv) {
  const pid = Number(argv[0]);
  const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(
    $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0)));
  return String(list.filter((w) => w.kCGWindowOwnerPID === pid && w.kCGWindowLayer === 0).length);
}`;
const onScreen = (pid) =>
  Number(
    execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", countScript, String(pid)], {
      encoding: "utf8",
    }).trim(),
  );
const settle = async (pid, expected) => {
  for (let i = 0; i < 50 && onScreen(pid) !== expected; i++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(onScreen(pid), expected);
};

const launch = async (headless, viewer) => {
  const context = await chromium.launchPersistentContext("", {
    executablePath: process.env.CHROME,
    chromiumSandbox: true,
    headless,
    args: [
      "--squishy-no-sidecar",
      "--executor-disable-agent-server",
      ...(viewer ? ["--executor-viewer-windows"] : []),
    ],
  });
  context.setDefaultTimeout(10000);
  const cdp = await context.browser().newBrowserCDPSession();
  const { features } = await cdp.send("Executor.getInfo");
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  const pid = processInfo.find((info) => info.type === "browser").id;
  const sessionId = randomUUID();
  await cdp.send("Executor.upsertSession", { session: { sessionId, status: "working" } });
  const open = async (contextId) => {
    const url = "about:blank#" + randomUUID();
    const pending = context.waitForEvent("page", (page) => page.url() === url);
    const { targetId } = await cdp.send("Executor.createTab", {
      sessionId,
      url,
      ...(contextId ? { contextId } : {}),
    });
    return { targetId, page: await pending };
  };
  return { context, cdp, features, pid, open };
};

let running;
try {
  // Headless tool-only launches do not change, with or without the switch.
  for (const viewer of [false, true]) {
    running = await launch(true, viewer);
    assert.ok(!running.features.includes("viewer"));
    const contextId = randomUUID();
    const { targetId } = await running.open(contextId);
    await assert.rejects(
      running.cdp.send("Executor.presentTab", { targetId, contextId }),
      /Viewer windows need a browser started with/,
    );
    assert.equal(onScreen(running.pid), 0);
    await running.context.close();
  }

  running = await launch(false, true);
  const { context, cdp, features, pid, open } = running;
  assert.ok(features.includes("viewer"));
  // The startup window exists for the browser and for Playwright, off screen.
  assert.ok(context.pages().length >= 1);
  await settle(pid, 0);

  const contextId = randomUUID();
  const other = randomUUID();
  const shown = await open(contextId);
  const plain = await open();
  await settle(pid, 0);

  // Only a tab of the named context, opened by this client.
  for (const params of [
    { targetId: shown.targetId, contextId: other },
    { targetId: plain.targetId, contextId },
    { targetId: shown.targetId, contextId: "default" },
  ]) {
    await assert.rejects(cdp.send("Executor.presentTab", params));
  }
  const startup = await context.newCDPSession(context.pages()[0]);
  const { targetInfo } = await startup.send("Target.getTargetInfo");
  await assert.rejects(
    cdp.send("Executor.presentTab", { targetId: targetInfo.targetId, contextId }),
    /Only a tab this client opened/,
  );
  await settle(pid, 0);

  const { windowId } = await cdp.send("Executor.presentTab", {
    targetId: shown.targetId,
    contextId,
    title: "Viewer check",
    width: 900,
    height: 600,
  });
  await settle(pid, 1);
  const { windows } = await cdp.send("Executor.getWindows");
  const viewer = windows.find((window) => window.windowId === windowId);
  assert.equal(viewer.title, "Viewer check");
  // The size asked for, unless the screen's work area is smaller.
  assert.ok(viewer.bounds.width >= 320 && viewer.bounds.width <= 900);
  assert.ok(viewer.bounds.height >= 240 && viewer.bounds.height <= 600);
  // The same page, target and partition as before the move.
  const { windows: model } = await cdp.send("Executor.getTabModel", { windowId });
  assert.deepEqual(
    model[0].tabs.map((tab) => [tab.targetId, tab.contextId]),
    [[shown.targetId, contextId]],
  );
  await shown.page.evaluate(() => {
    document.title = "Spoofed";
  });
  assert.equal(
    (await cdp.send("Executor.getWindows")).windows.find((w) => w.windowId === windowId).title,
    "Viewer check",
  );
  assert.equal(
    (await cdp.send("Executor.presentTab", { targetId: shown.targetId, contextId })).windowId,
    windowId,
  );

  // What the person or a page can open from here stays off screen.
  await context.newPage();
  await open(other);
  // A command the window has disabled is refused, which is as good.
  for (const name of ["IDC_NEW_WINDOW", "IDC_NEW_TAB", "IDC_NEW_INCOGNITO_WINDOW"])
    await cdp.send("Executor.runCommand", { windowId, name }).catch(() => undefined);
  await shown.page.evaluate(() => {
    window.open("about:blank", "_blank", "noopener");
    window.open("about:blank", "popup", "width=300,height=200");
  });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await settle(pid, 1);
  assert.deepEqual(
    (await cdp.send("Executor.getTabModel", { windowId })).windows[0].tabs.map(
      (tab) => tab.targetId,
    ),
    [shown.targetId],
  );

  await shown.page.close();
  await settle(pid, 0);
} finally {
  await running?.context.close().catch(() => undefined);
}

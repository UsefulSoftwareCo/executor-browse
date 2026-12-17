// Live E2E: shell.setLayout's activePane and overlayFullWindow, and the shell
// pages' zoom lock, on a real X11 window (Xvfb) with real XTEST input.
//
//   - activePane: the active tab shows in the active pane on tabs.focus, on a
//     closing tab's successor and on window resize, with no shell.setLayout
//     after the first; hideOnBlank hides a blank tab and shows it the moment a
//     real URL starts loading; a tab in `panes` stays there; activePane: null
//     (or absent) is plain `panes` mode; Layer 2's shell.setLayout leaves it.
//   - overlayFullWindow: Layer 2 shows and takes every press with no
//     overlayRects; Layer 2 closes itself (false) in one call.
//   - zoom lock: a zoomed tab on the shell's own host, pinch, Ctrl+wheel and
//     Ctrl+= leave Layer 0 and Layer 2 at 100% and page scale 1; tabs zoom.
//   - native page prompts keep their input and action buttons in short windows.
//
// usage: CHROME=<out/Default/chrome> PYTHON=<python with python-xlib> \
//          node browser/chromium/tools/e2e-active-pane-x11.mjs
import { Array, Clock, Config, Effect, Equal, FileSystem, Option, Path } from "effect";
import os from "node:os";
import { encode, runHarness, sleep } from "./harness.mjs";
import { execute, log, shellRun, until, x11Shell } from "./shell-fixture.mjs";

// XTEST: click X Y, or key [MODIFIER...] KEYSYM.
const XTEST = `
import sys, time
from Xlib import X, XK, display
from Xlib.ext import xtest
d = display.Display()
def sync(): d.sync(); time.sleep(0.04)
if sys.argv[1] == "click":
    xtest.fake_input(d, X.MotionNotify, x=int(float(sys.argv[2])), y=int(float(sys.argv[3]))); sync()
    xtest.fake_input(d, X.ButtonPress, 1); sync()
    xtest.fake_input(d, X.ButtonRelease, 1); sync()
elif sys.argv[1] == "key":
    codes = [d.keysym_to_keycode(XK.string_to_keysym(k)) for k in sys.argv[2:]]
    for code in codes:
        xtest.fake_input(d, X.KeyPress, code); sync()
    for code in reversed(codes):
        xtest.fake_input(d, X.KeyRelease, code); sync()
elif sys.argv[1] == "new-and-copy":
    for chord in [["Control_L", "t"], ["Control_L", "Shift_L", "c"]]:
        codes = [d.keysym_to_keycode(XK.string_to_keysym(k)) for k in chord]
        for code in codes:
            xtest.fake_input(d, X.KeyPress, code)
        for code in reversed(codes):
            xtest.fake_input(d, X.KeyRelease, code)
        d.sync()
        time.sleep(float(sys.argv[2]) / 1000)
`;

// Shell pages and tabs report presses at /event. No shell page lays anything
// out by itself: every shell.setLayout below is the test's, and counted.
const background = { base: "#20304a", tab: "#e0e0e0", overlay: "rgba(0,0,0,0)" };

const page = (role) => `<!doctype html><meta charset="utf-8">
<body style="margin:0;height:100vh;background:${background[role]}">
<script>
const role = "${role}";
const send = (e) => fetch("/event", { method: "POST", body: JSON.stringify({ role, href: location.href, ...e }) });
addEventListener("pointerdown", (e) => send({ type: "pointerdown", x: e.clientX, y: e.clientY }));
if (role !== "tab") {
  const start = () => send({ type: "ready" });
  window.__malleableShell ? start() : addEventListener("malleableshellready", start, { once: true });
}
</script>`;

const program = Effect.gen(function* () {
  const { run, check, binary } = yield* shellRun("e2e-active-pane-x11", "mshell-active-pane-");
  const path = yield* Path.Path;
  const PYTHON = yield* Config.String("PYTHON").pipe(Config.withDefault("python3"));

  const { events, SHELL, DISPLAY, attachWhere, base, call, invoke, state, send, evaluate } = yield* x11Shell(
    binary,
    run,
    page,
  );

  const xtest = (...args) => execute(PYTHON, ["-c", XTEST, ...Array.map(args, String)], { DISPLAY });

  const overlay = yield* attachWhere(
    (t) => t.url.startsWith(SHELL + "/?") && t.url.includes("layer=overlay"),
  );

  // Every shell.setLayout of this test goes through here: counted.
  let setLayouts = 0;

  const setLayout = (session, params) => {
    setLayouts++;

    return call(session, "shell.setLayout", { panes: [], overlayRects: [], ...params });
  };

  const activeEntry = (s) => s?.visiblePanes?.find((p) => p.activePane);

  const view = () =>
    evaluate(base, "({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio, scale: visualViewport.scale })");

  const tabSession = (tabUrl) => attachWhere((t) => t.type === "page" && t.url === tabUrl);

  const tabView = (session) =>
    evaluate(
      session,
      "({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio, scale: visualViewport.scale, hidden: document.hidden })",
    );

  // Tabs A (active) and B.
  const urlA = SHELL + "/tab?a";
  const urlB = SHELL + "/tab?b";
  const tabA = (yield* invoke("tabs.create", { url: urlA })).r.id;
  const tabB = (yield* invoke("tabs.create", { url: urlB, active: false })).r.id;
  const sessionA = yield* tabSession(urlA);
  const sessionB = yield* tabSession(urlB);

  // activePane: the active tab, inset from the window's edges.
  const INSETS = { top: 40, left: 200, right: 10, bottom: 10 };
  const SLOT = { insets: INSETS, cornerRadius: 8 };

  const expected = (v) => ({
    x: INSETS.left,
    y: INSETS.top,
    width: v.w - INSETS.left - INSETS.right,
    height: v.h - INSETS.top - INSETS.bottom,
  });

  const sameRect = (a, b) =>
    Boolean(a) && Boolean(b) && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

  const laid = yield* setLayout(base, { activePane: SLOT });
  yield* check("activePane: shell.setLayout accepts it", laid.ok, laid);
  const v0 = yield* view();

  const s0 = yield* until(
    Effect.gen(function* () {
      const s = yield* state();
      const e = activeEntry(s);

      return s.activePaneMode === true &&
        e?.tabId === tabA &&
        e.visible === true &&
        e.contentsVisible === true &&
        sameRect(e.bounds, expected(v0))
        ? s
        : null;
    }),
  );

  yield* check(
    "activePane: shows the active tab within its insets (debug.state activePaneMode)",
    s0,
    s0 ?? (yield* state()),
  );

  const pageA = yield* until(
    Effect.gen(function* () {
      const t = yield* tabView(sessionA);

      return t.w === v0.w - INSETS.left - INSETS.right && t.h === v0.h - INSETS.top - INSETS.bottom
        ? t
        : null;
    }),
  );

  yield* check("activePane: the tab's page is the window minus the insets", pageA, { pageA, v0 });

  // A page fullscreen request must expand the pane before the window
  // transition finishes, without a shell.setLayout round trip.
  const verifyFullscreen = Effect.gen(function* () {
    const before = setLayouts;

    const entered = yield* send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          await document.body.requestFullscreen();
          return document.fullscreenElement === document.body;
        })()`,
        userGesture: true,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionA,
    );

    const full = yield* state();
    const viewport = full.shellBounds;
    const edge = activeEntry(full);
    yield* check(
      "tab fullscreen: the active page fills the window as soon as the request resolves",
      entered.result.value === true &&
        full.tabFullscreen &&
        edge?.tabId === tabA &&
        sameRect(edge.bounds, viewport) &&
        viewport.width > 0 &&
        viewport.height > 0 &&
        full.overlayVisible === false &&
        setLayouts === before,
      { entered, edge, viewport },
    );
    yield* execute("import", ["-display", DISPLAY, "-window", "root", path.join(run, "fullscreen.png")]);
    yield* evaluate(sessionA, "document.exitFullscreen()");
    const restored = yield* state();
    const normal = { w: restored.shellBounds.width, h: restored.shellBounds.height };
    yield* check(
      "tab fullscreen: exit restores the original pane and insets",
      restored.tabFullscreen === false &&
        activeEntry(restored)?.tabId === tabA &&
        sameRect(activeEntry(restored)?.bounds, expected(normal)) &&
        setLayouts === before,
      { pane: activeEntry(restored), normal },
    );
  });

  yield* verifyFullscreen;

  // Chromium may reserve an exclusive tab before policy rejects its
  // request. That pending owner must not hide the browser controls.
  const deniedFullscreen = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = path.join(run, "managed");
    const profile = path.join(dir, "profile", "Default");
    yield* fs.makeDirectory(profile, { recursive: true });

    const prefs = yield* encode({ fullscreen: { allowed: false } });
    yield* fs.writeFileString(path.join(profile, "Preferences"), prefs);

    const managed = yield* x11Shell(binary, dir, page);
    const url = managed.SHELL + "/tab?managed";
    const tab = (yield* managed.invoke("tabs.create", { url })).r.id;
    const session = yield* managed.attachWhere((t) => t.type === "page" && t.url === url);
    yield* managed.invoke("shell.setLayout", { panes: [], activePane: SLOT, overlayRects: [] });

    const initial = yield* Effect.map(managed.state(), activeEntry);

    const request = yield* managed.send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          const active = navigator.userActivation.isActive;
          document.body.requestFullscreen().catch(() => {});
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return active && document.fullscreenElement === null;
        })()`,
        userGesture: true,
        awaitPromise: true,
        returnByValue: true,
      },
      session,
    );

    const after = yield* managed.state();
    const current = activeEntry(after);
    yield* check(
      "tab fullscreen: a denied request leaves the shell and pane in place",
      request.result.value === true &&
        after.tabFullscreen === false &&
        initial?.tabId === tab &&
        current?.tabId === tab &&
        sameRect(current.bounds, initial.bounds),
      { request, initial, current },
    );
  });

  yield* Effect.scoped(deniedFullscreen);

  const bad = yield* setLayout(base, { activePane: { insets: { top: -1 } } });
  const bad2 = yield* setLayout(base, { activePane: { insets: { left: "x" } } });
  const bad3 = yield* setLayout(base, { activePane: { hideOnBlank: 1 } });
  const bad4 = yield* setLayout(base, { activePane: SLOT, overlayFullWindow: "yes" });
  const afterInvalid = yield* state();
  yield* check(
    "activePane: invalid insets, flags and overlayFullWindow are refused",
    bad.ok === false &&
      bad2.ok === false &&
      bad3.ok === false &&
      bad4.ok === false &&
      activeEntry(afterInvalid)?.tabId === tabA,
    [bad.e, bad2.e, bad3.e, bad4.e],
  );
  yield* setLayout(base, { activePane: SLOT });

  const verifySwitchAndClose = Effect.gen(function* () {
    // Tab switch: in the same task as tabs.focus, with no shell.setLayout.
    const layoutsBefore = setLayouts;

    const switched = yield* evaluate(
      base,
      `(async () => {
      const shell = window.__malleableShell;
      await shell.invoke("tabs.focus", { tabId: ${yield* encode(tabB)} });
      return shell.invoke("debug.state");
    })()`,
    );

    const sw = activeEntry(switched);
    yield* check(
      "activePane: tabs.focus shows the new tab at once (the next call sees it), no shell.setLayout",
      sw?.tabId === tabB &&
        sw.visible &&
        sw.contentsVisible &&
        switched.activeTabId === tabB &&
        setLayouts === layoutsBefore,
      { sw, active: switched.activeTabId, setLayouts: setLayouts - layoutsBefore },
    );
    yield* check(
      "activePane: the new tab's page has the focus at once",
      switched.focusedView === "tab" &&
        switched.focusedTabId === tabB &&
        switched.declaredFocusTarget === "tab",
      {
        focusedView: switched.focusedView,
        focusedTabId: switched.focusedTabId,
        declared: switched.declaredFocusTarget,
      },
    );

    const pageB = yield* until(
      Effect.gen(function* () {
        const t = yield* tabView(sessionB);

        return pageA !== null && t.hidden === false && t.w === pageA.w && t.h === pageA.h ? t : null;
      }),
    );

    yield* check("activePane: the new tab's page is visible at the pane's size", pageB, pageB);

    const hiddenA = yield* until(
      Effect.map(tabView(sessionA), (view) => view.hidden === true),
      5000,
    );

    yield* check("activePane: the previous tab's page is hidden", hiddenA, hiddenA);

    // A closing active tab: its successor shows in the same tab strip change.
    const urlC = SHELL + "/tab?c";
    const tabC = (yield* invoke("tabs.create", { url: urlC })).r.id;

    const closed = yield* evaluate(
      base,
      `(async () => {
      const shell = window.__malleableShell;
      await shell.invoke("tabs.close", { tabId: ${yield* encode(tabC)} });
      return shell.invoke("debug.state");
    })()`,
    );

    const cl = activeEntry(closed);
    yield* check(
      "activePane: closing the active tab shows its successor at once, no shell.setLayout",
      closed.tabIds.includes(tabC) === false &&
        cl?.tabId === closed.activeTabId &&
        cl.visible &&
        cl.contentsVisible &&
        setLayouts === layoutsBefore,
      { cl, active: closed.activeTabId },
    );
    yield* invoke("tabs.focus", { tabId: tabB });

    return layoutsBefore;
  });

  const layoutsBefore = yield* verifySwitchAndClose;

  const verifyResizeAndBlank = Effect.gen(function* () {
    // Native resize: the pane follows in Layout(), no shell.setLayout.
    const winState = (yield* invoke("window.getState")).r;

    const resized = yield* invoke("window.setBounds", {
      x: winState.bounds.x,
      y: winState.bounds.y,
      width: 820,
      height: 560,
    });

    const v1 = yield* until(
      Effect.gen(function* () {
        const v = yield* view();

        return v.w !== v0.w && v.h !== v0.h ? v : null;
      }),
    );

    const s1 = yield* until(
      Effect.gen(function* () {
        const s = yield* state();

        return v1 !== null && sameRect(activeEntry(s)?.bounds, expected(v1)) ? s : null;
      }),
    );

    yield* check(
      "activePane: a native window resize re-lays the pane out, no shell.setLayout",
      resized.ok && v1 && s1 && setLayouts === layoutsBefore,
      { resized, v0, v1, bounds: activeEntry(s1 ?? (yield* state()))?.bounds },
    );

    const pageB1 = yield* until(
      Effect.gen(function* () {
        const t = yield* tabView(sessionB);

        return v1 !== null &&
          t.w === v1.w - INSETS.left - INSETS.right &&
          t.h === v1.h - INSETS.top - INSETS.bottom
          ? t
          : null;
      }),
    );

    yield* check("activePane: the tab's page follows the resize", pageB1, { pageB1, v1 });

    const { bounds } = (yield* invoke("window.getState")).r;
    for (const width of [bounds.width, 380]) {
      const compact = { ...bounds, width, height: 300 };
      yield* invoke("window.setBounds", compact);
      const fits = yield* until(
        Effect.map(view(), (v) => v.w > 0 && v.w <= width && v.h > 0 && v.h <= compact.height),
      );
      yield* evaluate(
        sessionB,
        `setTimeout(() => send({ type: "prompt-${width}-" + prompt("Scrollable message. ".repeat(80), "") }), 0); true`,
      );
      const opened = yield* until(Effect.map(state(), (s) => s.focusedView !== "tab"), 2500);
      yield* xtest("key", "a");
      // Views ignores clicks too close to a dialog opening, even after focus moves.
      yield* sleep(600);
      // Hit the centered Linux dialog's OK button. Enter or DevTools would also
      // work with the entire button row offscreen.
      const ok = compact.x + Math.min(width / 2 + 160, width - 76);
      yield* xtest("click", ok, compact.y + compact.height - 52);
      const answer = yield* until(
        Effect.sync(() => events.find((e) => e.role === "tab" && e.type.startsWith("prompt-" + width + "-"))),
        2500,
      );
      if (!answer) {
        yield* xtest("key", "Escape");
      }
      yield* check(
        `X11: a long prompt accepts typed text by click at ${width}×${compact.height}`,
        fits && opened && answer?.type === "prompt-" + width + "-a",
        { compact, opened, answer },
      );
    }
    yield* invoke("window.setBounds", bounds);
    yield* until(Effect.map(view(), (v) => v.h === v1?.h));

    // hideOnBlank: a blank tab hides the pane; a real URL shows it at once.
    const blank = (yield* invoke("tabs.create", {})).r.id;
    const sb = yield* state();
    yield* check(
      "hideOnBlank: a New Tab hides the active pane",
      sb.activeTabId === blank && activeEntry(sb)?.tabId === blank && activeEntry(sb).visible === false,
      activeEntry(sb),
    );
    const urlD = SHELL + "/tab?d";

    const navigated = yield* evaluate(
      base,
      `(async () => {
      const shell = window.__malleableShell;
      await shell.invoke("tabs.navigate", { tabId: ${yield* encode(blank)}, url: ${yield* encode(urlD)} });
      return shell.invoke("debug.state");
    })()`,
    );

    yield* check(
      "hideOnBlank: navigating it to a real URL shows the pane as the navigation starts",
      activeEntry(navigated)?.tabId === blank &&
        activeEntry(navigated).visible === true &&
        setLayouts === layoutsBefore,
      activeEntry(navigated),
    );
    yield* until(
      Effect.map(invoke("tabs.list"), (reply) => reply.r.find((t) => t.id === blank && t.url === urlD)),
    );
    yield* invoke("tabs.navigate", { tabId: blank, url: "about:blank" });

    const sBack = yield* until(
      Effect.gen(function* () {
        const s = yield* state();

        return activeEntry(s)?.visible === false ? s : null;
      }),
    );

    yield* check(
      "hideOnBlank: navigating back to about:blank hides it again",
      sBack,
      activeEntry(sBack ?? (yield* state())),
    );
    yield* setLayout(base, { activePane: { ...SLOT, hideOnBlank: false } });
    const sShow = yield* state();
    yield* check(
      "hideOnBlank: false shows a blank tab",
      activeEntry(sShow)?.visible === true,
      activeEntry(sShow),
    );
    yield* invoke("tabs.close", { tabId: blank });
    yield* invoke("tabs.focus", { tabId: tabB });
    yield* setLayout(base, { activePane: SLOT });
  });

  yield* verifyResizeAndBlank;

  const isEmptyPane = (pane) => Boolean(pane?.tabId) === false && pane?.visible === false;

  const visibleAt = (pane, bounds) => pane?.visible && pane.contentsVisible && sameRect(pane.bounds, bounds);

  const verifySplitPane = Effect.gen(function* () {
    // A tab in `panes` stays there: the active pane lets go of it.
    const SPLIT = { x: 220, y: 60, width: 300, height: 200 };
    const split = yield* setLayout(base, { panes: [{ tabId: tabB, bounds: SPLIT }], activePane: SLOT });
    const ss = yield* state();
    const explicitB = ss.visiblePanes.find((p) => Boolean(p.activePane) === false && p.tabId === tabB);
    yield* check(
      "activePane + panes: the active tab in `panes` shows there; the active pane is empty and hidden",
      split.ok && visibleAt(explicitB, SPLIT) && isEmptyPane(activeEntry(ss)),
      ss.visiblePanes,
    );

    const toA = yield* evaluate(
      base,
      `(async () => {
      const shell = window.__malleableShell;
      await shell.invoke("tabs.focus", { tabId: ${yield* encode(tabA)} });
      return shell.invoke("debug.state");
    })()`,
    );

    yield* check(
      "activePane + panes: activating a tab not in `panes` shows it in the active pane",
      activeEntry(toA)?.tabId === tabA &&
        activeEntry(toA).visible &&
        toA.visiblePanes.find((p) => Boolean(p.activePane) === false)?.tabId === tabB,
      toA.visiblePanes,
    );

    // Layer 2's shell.setLayout never touches Layer 0's active pane.
    const fromOverlay = yield* setLayout(overlay, { overlayRects: [] });
    const sOverlay = yield* state();
    yield* check(
      "Layer 2 shell.setLayout keeps Layer 0's active pane and panes",
      fromOverlay.ok &&
        sOverlay.activePaneMode &&
        activeEntry(sOverlay)?.tabId === tabA &&
        sOverlay.visiblePanes.length === 2,
      sOverlay.visiblePanes,
    );
    const overlaySlot = yield* setLayout(overlay, { activePane: SLOT });
    yield* check(
      "Layer 2 shell.setLayout with an activePane is refused",
      overlaySlot.ok === false,
      overlaySlot,
    );
    const overlayNull = yield* setLayout(overlay, { activePane: null });
    yield* check(
      "Layer 2 shell.setLayout with activePane: null changes nothing",
      overlayNull.ok && (yield* state()).activePaneMode,
      overlayNull,
    );
  });

  yield* verifySplitPane;

  const verifyPlainLayout = Effect.gen(function* () {
    // activePane: null: plain `panes` mode, as before.
    const PANE = { x: 100, y: 80, width: 500, height: 360 };
    const plain = yield* setLayout(base, { panes: [{ tabId: tabA, bounds: PANE }], activePane: null });
    const sp = yield* state();
    yield* check(
      "activePane: null: only `panes` remain (activePaneMode false)",
      plain.ok &&
        sp.activePaneMode === false &&
        sp.visiblePanes.length === 1 &&
        activeEntry(sp) === undefined &&
        sp.visiblePanes[0].tabId === tabA &&
        sameRect(sp.visiblePanes[0].bounds, PANE),
      sp.visiblePanes,
    );
    yield* invoke("tabs.focus", { tabId: tabB });
    const sp2 = yield* state();
    yield* check(
      "activePane: null: a tab activation adds no pane",
      sp2.activeTabId === tabB && sp2.visiblePanes.length === 1 && sp2.visiblePanes[0].tabId === tabA,
      sp2.visiblePanes,
    );
    yield* setLayout(base, { panes: [{ tabId: tabA, bounds: PANE }] });
    yield* check("activePane absent: no active pane either", (yield* state()).activePaneMode === false);
  });

  yield* verifyPlainLayout;

  const verifyOverlay = Effect.gen(function* () {
    // overlayFullWindow: Layer 2 over all of the window, no overlayRects.
    yield* setLayout(base, { activePane: SLOT });
    yield* sleep(500);
    const wsState = (yield* invoke("window.getState")).r;

    const calibrate = () =>
      Effect.gen(function* () {
        // Layer 0's (0, 0) on the screen, from one press where only Layer 0 is.
        const probe = { x: 100, y: 200 };
        const t = yield* Clock.currentTimeMillis;
        yield* xtest("click", wsState.bounds.x + probe.x, wsState.bounds.y + probe.y);

        const e = yield* until(
          Effect.sync(() =>
            Option.getOrUndefined(Array.findFirst(events, (x) => x.at >= t && x.type === "pointerdown")),
          ),
          5000,
        );

        return e?.role === "base"
          ? { x: wsState.bounds.x + probe.x - e.x, y: wsState.bounds.y + probe.y - e.y }
          : null;
      });

    const origin = yield* calibrate();
    yield* check("X11: a press beside the active pane reaches Layer 0", origin, origin);

    const pressAt = (x, y) =>
      Effect.gen(function* () {
        const t = yield* Clock.currentTimeMillis;
        yield* xtest("click", origin.x + x, origin.y + y);
        yield* sleep(600);

        return Array.flatMap(events, (e) => (e.at >= t && e.type === "pointerdown" ? [e.role] : []));
      });

    const onlyPress = (events, role) => events.length === 1 && events[0] === role;
    const inPane = { x: INSETS.left + 100, y: INSETS.top + 100 };
    const before = yield* pressAt(inPane.x, inPane.y);
    yield* check("X11: a press in the active pane reaches its tab", onlyPress(before, "tab"), before);
    const opened = yield* setLayout(base, { activePane: SLOT, overlayFullWindow: true });
    const so = yield* state();
    yield* check(
      "overlayFullWindow: true from Layer 0 shows Layer 2 with no overlayRects",
      opened.ok &&
        so.overlayFullWindow &&
        so.overlayVisible &&
        so.overlayRectCount === 0 &&
        so.activePaneMode,
      {
        overlayFullWindow: so.overlayFullWindow,
        overlayVisible: so.overlayVisible,
        overlayRectCount: so.overlayRectCount,
      },
    );
    const over = yield* pressAt(inPane.x, inPane.y);
    const overBase = yield* pressAt(100, 200);
    yield* check(
      "overlayFullWindow: Layer 2 takes presses over the tab and over Layer 0",
      onlyPress(over, "overlay") && onlyPress(overBase, "overlay"),
      { over, overBase },
    );
    yield* invoke("shell.focusLayer", { layer: "overlay" });

    const focusedOverlay = yield* until(
      Effect.map(state(), (snapshot) => snapshot.focusedView === "overlay"),
      5000,
    );

    const closedOverlay = yield* evaluate(
      overlay,
      `(async () => {
      const shell = window.__malleableShell;
      await shell.invoke("shell.setLayout", { panes: [], overlayRects: [], overlayFullWindow: false });
      return shell.invoke("debug.state");
    })()`,
    );

    setLayouts++;
    yield* check(
      "overlayFullWindow: false from Layer 2 hides it at once (Layer 0's earlier true does not keep it open)",
      focusedOverlay &&
        closedOverlay.overlayFullWindow === false &&
        closedOverlay.overlayVisible === false &&
        closedOverlay.activePaneMode,
      {
        focusedOverlay,
        overlayFullWindow: closedOverlay.overlayFullWindow,
        overlayVisible: closedOverlay.overlayVisible,
      },
    );

    const sFocus = yield* until(
      Effect.gen(function* () {
        const s = yield* state();

        return s.focusedView === "tab" && s.declaredFocusTarget === "tab" ? s : null;
      }),
      5000,
    );

    yield* check(
      "overlayFullWindow: the focus Layer 2 held goes back to the active tab",
      sFocus,
      sFocus ?? (yield* state()),
    );
    const after = yield* pressAt(inPane.x, inPane.y);
    yield* check("overlayFullWindow: presses reach the tab again", onlyPress(after, "tab"), after);

    const rectsKeep = yield* setLayout(base, {
      activePane: SLOT,
      overlayRects: [{ x: 0, y: 0, width: 10, height: 10 }],
    });

    const sk = yield* state();
    yield* check(
      "overlayFullWindow: a shell.setLayout without the key leaves it as it is (false)",
      rectsKeep.ok && sk.overlayFullWindow === false && sk.overlayVisible && sk.overlayRectCount === 1,
      { overlayFullWindow: sk.overlayFullWindow, overlayVisible: sk.overlayVisible },
    );
    yield* setLayout(base, { activePane: SLOT });
  });

  yield* verifyOverlay;

  const verifyHostZoom = Effect.gen(function* () {
    // Zoom lock: the shell pages stay at 100% and page scale 1; tabs zoom.
    const z0 = yield* state();
    const baseView0 = yield* view();
    yield* check(
      "zoom lock: Layer 0, Layer 2 at zoom level 0 (debug.state shellZoomLevels)",
      z0.shellZoomLevels?.base === 0 &&
        z0.shellZoomLevels?.overlay === 0 &&
        baseView0.dpr === 1 &&
        baseView0.scale === 1,
      { levels: z0.shellZoomLevels, baseView0 },
    );
    // A tab on the shell's own host zoomed to 200% (a per-host zoom level).
    const urlZ = SHELL + "/tab?z";
    const tabZ = (yield* invoke("tabs.create", { url: urlZ })).r.id;
    const sessionZ = yield* tabSession(urlZ);
    // Set per-host zoom only after navigation has committed the test document.
    yield* until(
      evaluate(sessionZ, `location.href === ${yield* encode(urlZ)} && document.readyState === "complete"`),
    );
    const zoomed = yield* invoke("tabs.setZoom", { tabId: tabZ, zoomFactor: 2 });

    const tabZoomed = yield* until(
      Effect.gen(function* () {
        const t = yield* tabView(sessionZ);

        return t.dpr === 2 ? t : null;
      }),
      5000,
    );

    yield* sleep(300);
    const z1 = yield* state();
    const baseView1 = yield* view();

    const overlayView1 = yield* evaluate(overlay, "({ dpr: devicePixelRatio, scale: visualViewport.scale })");

    yield* check(
      "zoom lock: a tab on the shell's host zoomed to 200% leaves the shell pages at 100%",
      zoomed.ok &&
        tabZoomed &&
        z1.shellZoomLevels.base === 0 &&
        z1.shellZoomLevels.overlay === 0 &&
        baseView1.dpr === 1 &&
        overlayView1.dpr === 1,
      { tabZoomed, levels: z1.shellZoomLevels, baseView1, overlayView1 },
    );
    // A fresh document of the shell's host (Layer 2 reloads) is locked too.
    yield* evaluate(overlay, "location.reload(), true");
    yield* sleep(1500);

    const overlay2 = yield* attachWhere(
      (t) => t.url.startsWith(SHELL + "/?") && t.url.includes("layer=overlay"),
    );

    const overlayView2 = yield* until(
      evaluate(overlay2, "({ dpr: devicePixelRatio, scale: visualViewport.scale })"),
      5000,
    );

    yield* check(
      "zoom lock: a reloaded shell page is at 100% too",
      overlayView2?.dpr === 1 && (yield* state()).shellZoomLevels.overlay === 0,
      overlayView2,
    );

    return { tabZ, sessionZ };
  });

  const { tabZ, sessionZ } = yield* verifyHostZoom;

  const verifyZoomGestures = Effect.gen(function* () {
    // Pinch (a trackpad's: mouse source) over Layer 0 does nothing; over a tab
    // it zooms the tab.
    const pinchBase = yield* send(
      "Input.synthesizePinchGesture",
      { x: 100, y: 300, scaleFactor: 2.5, gestureSourceType: "mouse" },
      base,
    ).pipe(Effect.match({ onSuccess: () => "done", onFailure: (e) => e.message }));

    yield* sleep(300);
    const baseView2 = yield* view();

    const pinchTab = yield* send(
      "Input.synthesizePinchGesture",
      { x: 200, y: 200, scaleFactor: 2.5, gestureSourceType: "mouse" },
      sessionZ,
    ).pipe(Effect.match({ onSuccess: () => "done", onFailure: (e) => e.message }));

    const tabPinched = yield* until(
      Effect.gen(function* () {
        const t = yield* tabView(sessionZ);

        return t.scale > 1.5 ? t : null;
      }),
      5000,
    );

    yield* check(
      "zoom lock: a trackpad pinch over Layer 0 leaves it at page scale 1",
      pinchBase === "done" &&
        baseView2.scale === 1 &&
        baseView2.dpr === 1 &&
        (yield* state()).shellZoomLevels.base === 0,
      { pinchBase, baseView2 },
    );
    yield* check("zoom lock: the same pinch over a tab zooms the tab", pinchTab === "done" && tabPinched, {
      pinchTab,
      tabPinched,
    });

    // Ctrl+wheel over Layer 0 zooms nothing.
    const wheel = (session) =>
      send(
        "Input.dispatchMouseEvent",
        { type: "mouseWheel", x: 100, y: 300, deltaX: 0, deltaY: -120, modifiers: 2 },
        session,
      ).pipe(Effect.match({ onSuccess: () => "done", onFailure: (e) => e.message }));

    const wheelBase = yield* wheel(base);
    yield* sleep(300);
    const z2 = yield* state();
    const baseView3 = yield* view();
    yield* check(
      "zoom lock: Ctrl+wheel over Layer 0 leaves it at 100%",
      wheelBase === "done" && z2.shellZoomLevels.base === 0 && baseView3.dpr === 1,
      { wheelBase, levels: z2.shellZoomLevels, baseView3 },
    );
    // Ctrl+= (IDC_ZOOM_PLUS) with Layer 0 focused zooms the active tab only.
    yield* invoke("tabs.setZoom", { tabId: tabZ, zoomFactor: 1 });
    yield* invoke("shell.focusLayer", { layer: "base" });
    yield* until(
      Effect.map(state(), (snapshot) => snapshot.focusedView === "base"),
      5000,
    );
    yield* xtest("key", "Control_L", "equal");

    const tabKeyZoom = yield* until(
      Effect.gen(function* () {
        const t = yield* tabView(sessionZ);

        return t.dpr > 1 ? t : null;
      }),
      5000,
    );

    const z3 = yield* state();
    const baseView4 = yield* view();
    yield* check(
      "zoom lock: Ctrl+= with Layer 0 focused zooms the active tab, not Layer 0",
      tabKeyZoom && z3.shellZoomLevels.base === 0 && baseView4.dpr === 1,
      { tabKeyZoom, levels: z3.shellZoomLevels, baseView4 },
    );
  });

  yield* verifyZoomGestures;

  // A delayed shell must see every selection in key order. A native selection
  // here would overtake an earlier Ctrl+Tab still waiting in the renderer.
  yield* evaluate(
    base,
    'window.keys = []; __malleableShell.subscribe(e => { if (e._tag === "Accelerator") keys.push(e.id) }); true',
  );

  const selections = [
    ["nextTab", "Ctrl+Tab", "Control_L", "Tab"],
    ["tab1", "CmdOrCtrl+1", "Control_L", "1"],
    ["lastTab", "CmdOrCtrl+9", "Control_L", "9"],
    ["tab2", "CmdOrCtrl+2", "Control_L", "2"],
    ["space2", "Alt+2", "Alt_L", "2"],
    ["copyUrl", "CmdOrCtrl+Shift+C", "Control_L", "Shift_L", "c"],
    ["downloads", "CmdOrCtrl+Shift+J", "Control_L", "Shift_L", "j"],
  ];

  for (const [id, accelerator] of selections) {
    const registration = yield* invoke("shortcuts.register", { id, accelerator });
    yield* check("register " + accelerator, registration.ok, registration);
  }

  for (const focus of ["base", "tab"]) {
    if (focus === "tab") {
      yield* invoke("tabs.focus", { tabId: tabZ });
    } else {
      yield* invoke("shell.focusLayer", { layer: "base" });
    }

    const focused = yield* until(
      Effect.map(state(), (snapshot) => snapshot.focusedView === focus),
      5000,
    );

    yield* check("focus " + focus + " for tab shortcuts", focused, { focus });
    yield* evaluate(base, "keys.length = 0");

    for (const [, , ...keys] of selections) {
      yield* xtest("key", ...keys);
    }

    const received = yield* evaluate(base, "keys");
    const afterKeys = yield* state();

    yield* check(
      "tab shortcuts reach the shell once in order with focus on " + focus,
      Equal.equals(
        received,
        Array.map(selections, ([id]) => id),
      ) && afterKeys.activeTabId === tabZ,
      { received, active: afterKeys.activeTabId, tabZ },
    );
  }

  // Recreate the interval between hiding the page and showing the editor.
  // The same chord is Chromium's Inspect Element shortcut during that handoff.
  const registered = yield* invoke("shortcuts.register", { id: "newTab", accelerator: "CmdOrCtrl+T" });
  yield* check("register New Tab for focus transitions", registered.ok, registered);
  yield* evaluate(
    base,
    `__malleableShell.subscribe(e => {
      if (e._tag === "Accelerator" && e.id === "newTab") {
        window.created = __malleableShell.invoke("tabs.create", {
          url: "about:blank", active: true, focus: false, focusTarget: "overlay"
        });
      }
    }); true`,
  );

  /** @param {number} gap */
  const verifyHandoff = (gap) =>
    Effect.gen(function* () {
      yield* invoke("tabs.focus", { tabId: tabZ });

      const focused = yield* until(
        Effect.map(state(), (snapshot) => snapshot.focusedView === "tab"),
        5000,
      );

      yield* evaluate(base, "keys.length = 0; window.created = null");
      yield* xtest("new-and-copy", gap);
      const received = yield* until(evaluate(base, "keys.length >= 2 && keys"), 2000);
      const created = yield* evaluate(base, "window.created");
      const correct = focused && Equal.equals(received, ["newTab", "copyUrl"]) && created?.id !== undefined;
      yield* check("Copy URL follows New Tab during focus transfer at " + gap + " ms", correct, {
        focused,
        received,
      });

      if (created?.id !== undefined) {
        yield* invoke("tabs.close", { tabId: created.id, nextTabId: tabZ });
      }
    });

  yield* Effect.forEach([0, 1, 2, 3, 4, 6, 8, 12], verifyHandoff, { concurrency: 1 });

  const shot = path.join(os.tmpdir(), "e2e-active-pane-x11.png");
  yield* execute("import", ["-display", DISPLAY, "-window", "root", shot]);
  log("screenshot", shot);
});

runHarness(program);

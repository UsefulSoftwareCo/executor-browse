// Live E2E: a shell window behaves as a native browser window by default
// (headless Linux, a real chrome binary).
//
//   - The warm titlebar pool is lazy: a window (startup or window.create)
//     creates no titlebar WebContents until its shell lays out a pane with a
//     chromeUrl; from then on two warm ones stay ready.
//   - Closing a normal window's last tab closes the window (stock
//     Browser::TabStripEmpty()): from the window's own Layer 0 (tabs.close,
//     answered before the window goes), from another window's Layer 0, and
//     through a stock path (CDP Target.closeTarget). The browser lives on.
//   - An OS Mode window (window.setOsMode) stays open with no tabs.
//
// usage: CHROME=<out/Default/chrome> node browser/chromium/tools/e2e-native-browser-defaults.mjs
import { Duration, Effect, Fiber, FileSystem, Option, Path, Stream, String as Str } from "effect";
import { HttpServerRequest } from "effect/http";
import { encode, HarnessError, launchBrowser, listenLocal, poll, runHarness, sleep } from "./harness.mjs";
import { html, log, shellRun } from "./shell-fixture.mjs";

/** @template A, E, R
 * @param {Effect.Effect<A, E, R>} probe
 */
const until = (probe, ms = 15000, every = 150) => poll(probe, ms, every);

// The shell: Layer 0 (/), Layer 2 (/?layer=overlay) and a titlebar
// (/chrome/window), each with the bridge; /tab is a plain page.
const shellPage = `<!doctype html><meta charset="utf-8"><title>shell</title>
<body style="margin:0;background:transparent">
<script>
window.__events = [];
const ready = () => window.__malleableShell.subscribe((e) => window.__events.push(e));
if (window.__malleableShell) ready();
else addEventListener("malleableshellready", ready, { once: true });
</script>`;

const program = Effect.gen(function* () {
  const { run, check, binary } = yield* shellRun("e2e-native-browser-defaults", "mshell-native-defaults-");
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;

  const SHELL = yield* listenLocal(
    Effect.map(HttpServerRequest.HttpServerRequest, (req) =>
      html(new URL(req.url, "http://x").pathname === "/tab" ? "<!doctype html>tab" : shellPage),
    ),
  );

  const { cdp, browser, logFile, logWriter } = yield* launchBrowser(
    binary,
    run,
    ["--headless=new", "--no-sandbox", `--malleable-shell=${SHELL}`],
    { MALLEABLE_CONFIG: path.join(run, "no-config.json") },
  );

  log("chrome", binary, "run dir", run);

  // Prewarmed titlebars already have a bridge attached but have never
  // navigated. Chromium reports their initial document with an empty URL.
  const warmPool = () =>
    Effect.gen(function* () {
      return (yield* cdp.targets()).filter((t) => t.type === "other" && t.attached === true && t.url === "");
    });

  // A window's Layer 0 (its URL carries ?win=<windowId>), or any first one.
  const layer0 = (windowId) =>
    Effect.gen(function* () {
      const t = yield* until(
        Effect.gen(function* () {
          return (yield* cdp.targets()).find((t) => {
            if (
              !Str.startsWith(t.url, SHELL + "/") ||
              Str.includes(t.url, "/chrome/window") ||
              Str.includes(t.url, "/tab")
            ) {
              return false;
            }

            const u = new URL(t.url);

            return (
              u.searchParams.get("layer") !== "overlay" &&
              (windowId === undefined || u.searchParams.get("win") === windowId)
            );
          });
        }),
      );

      if (t === null) {
        return yield* Effect.fail(HarnessError.make({ message: "no Layer 0 for window " + windowId }));
      }

      const session = yield* cdp.attach(t.targetId);
      yield* until(cdp.evaluate(session, "!!window.__malleableShell"));
      // Meet the shell's startup deadline during the two pool observations.
      // A layout without chromeUrl must not start warming titlebars.
      const layout = yield* invoke(session, "shell.setLayout", { panes: [], overlayRects: [] });
      yield* check("window accepts its initial layout without titlebars", layout.ok, layout);

      return { targetId: t.targetId, session };
    });

  const invoke = (session, method, params = {}) =>
    Effect.gen(function* () {
      return yield* cdp.evaluate(
        session,
        `window.__malleableShell.invoke(${yield* encode(method)}, ${yield* encode(params)})` +
          `.then((result) => ({ ok: true, result }), (error) => ({ ok: false, error: String(error && error.message) }))`,
      );
    });

  const windows = (session) => Effect.map(invoke(session, "window.list"), (reply) => reply.result ?? []);

  const newWindow = (session) =>
    Effect.gen(function* () {
      const created = yield* invoke(session, "window.create");
      const id = created.result?.windowId;

      if (Boolean(id) === false) {
        return yield* Effect.fail(
          HarnessError.make({ message: "window.create: " + (yield* encode(created)) }),
        );
      }

      const l0 = yield* layer0(id);

      const tab = yield* until(Effect.map(invoke(l0.session, "tabs.list"), (reply) => reply.result?.[0]?.id));

      return { id, ...l0, tab };
    });

  const gone = (session, id) =>
    until(
      Effect.map(windows(session), (list) => list.some((w) => w.windowId === id) === false),
      10000,
    );

  // 1. The warm titlebar pool is lazy.
  const main = yield* layer0();
  const mainId = (yield* invoke(main.session, "window.getState")).result?.windowId;
  yield* sleep(2000); // Layer 0 booted long ago: the old eager pool would be full.
  const bootPool = yield* warmPool();
  yield* check(
    "lazy pool: a startup window has 0 warm titlebars at boot",
    bootPool.length === 0,
    bootPool.map((t) => t.url),
  );
  const plain = yield* newWindow(main.session);
  yield* sleep(2000);
  const plainPool = yield* warmPool();
  yield* check(
    "lazy pool: a window.create window adds 0 warm titlebars",
    plainPool.length === 0,
    plainPool.map((t) => t.url),
  );

  const pageTab = (yield* invoke(main.session, "tabs.create", { url: SHELL + "/tab?n=1" })).result?.id;

  const laid = yield* invoke(main.session, "shell.setLayout", {
    panes: [
      {
        tabId: pageTab,
        bounds: { x: 40, y: 50, width: 600, height: 400 },
        chromeUrl: "/chrome/window",
        contentInsets: { top: 32, left: 0, right: 0, bottom: 0 },
      },
    ],
    overlayRects: [],
  });

  const titlebar = yield* until(
    Effect.map(cdp.targets(), (targets) => targets.find((t) => t.url.startsWith(SHELL + "/chrome/window"))),
  );

  const warmed = yield* until(Effect.map(warmPool(), (pool) => pool.length === 2));

  yield* check(
    "lazy pool: the first chromeUrl pane gets its titlebar, then the pool warms to 2",
    laid.ok && titlebar && warmed,
    laid,
  );
  yield* sleep(1000);
  yield* check("lazy pool: the pool stays at 2 (no runaway top-up)", (yield* warmPool()).length === 2);

  // 2. A normal window closes with its last tab.
  //    a. From its own Layer 0: the answer comes before the window goes.
  const selfClosed = yield* invoke(plain.session, "tabs.close", { tabId: plain.tab }).pipe(
    Effect.catch((e) =>
      Effect.succeed({
        ok: false,
        error: e.message,
      }),
    ),
  );

  const selfGone = yield* gone(main.session, plain.id);
  yield* check(
    "normal window: tabs.close of its last tab (own Layer 0) answers ok, then the window closes",
    selfClosed.ok && selfGone,
    selfClosed,
  );
  //    b. From another window's Layer 0.
  const other = yield* newWindow(main.session);
  const crossClosed = yield* invoke(main.session, "tabs.close", { tabId: other.tab });
  yield* check(
    "normal window: tabs.close of its last tab from another window closes it",
    crossClosed.ok && (yield* gone(main.session, other.id)),
    crossClosed,
  );
  //    c. A stock path: the page itself closes (CDP Target.closeTarget).
  const stock = yield* newWindow(main.session);
  const stockUrl = SHELL + "/tab?stock=1";
  yield* invoke(stock.session, "tabs.navigate", { tabId: stock.tab, url: stockUrl });

  const stockTab = yield* until(
    Effect.map(cdp.targets(), (targets) => targets.find((t) => t.type === "page" && t.url === stockUrl)),
  );

  if (stockTab !== null) {
    yield* cdp.send("Target.closeTarget", { targetId: stockTab.targetId });
  }

  yield* check(
    "normal window: closing its last tab through stock chrome (Target.closeTarget) closes it",
    stockTab && (yield* gone(main.session, stock.id)),
    stockTab?.url,
  );

  const verifyDesktop = Effect.gen(function* () {
    // 3. An OS Mode window stays open with no tabs.
    const desk = yield* newWindow(main.session);
    const osOn = yield* invoke(desk.session, "window.setOsMode", { enabled: true });

    const inOs = yield* until(
      Effect.map(invoke(desk.session, "window.getState"), (reply) => reply.result?.osMode === true),
    );

    const deskClosed = yield* invoke(desk.session, "tabs.close", { tabId: desk.tab });
    yield* sleep(1500);
    const deskWindow = (yield* windows(main.session)).find((w) => w.windowId === desk.id);
    const deskState = yield* invoke(desk.session, "window.getState");
    yield* check(
      "OS Mode window: closing its last tab keeps it open, empty, with a live shell",
      osOn.ok &&
        inOs &&
        deskClosed.ok &&
        deskWindow?.tabCount === 0 &&
        deskState.ok &&
        deskState.result?.osMode === true,
      { deskWindow, deskState },
    );
    const reopened = yield* invoke(desk.session, "tabs.create", { url: SHELL + "/tab?n=2" });
    yield* check(
      "OS Mode window: an empty desktop opens a tab again",
      reopened.ok && reopened.result?.id,
      reopened,
    );
  });

  yield* verifyDesktop;

  // 4. The browser lived through every close.
  const mainState = yield* invoke(main.session, "window.getState");
  yield* check(
    "browser: the first window still answers, the process is alive",
    mainState.ok && mainState.result?.windowId === mainId && (yield* browser.isRunning),
  );

  // Finish the stream before checking the log, including shutdown failures.
  yield* Effect.result(cdp.send("Browser.close"));
  yield* Fiber.join(logWriter).pipe(Effect.timeout(Duration.seconds(6)));

  const crash = yield* fs.stream(logFile).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((line) =>
      /Received signal|Check failed|use-after-free|Executor Browse shell .* failed/i.test(line),
    ),
    Stream.runHead,
  );

  yield* check("browser: no crash, check failure or shell failure in its log", Option.isNone(crash));
});

runHarness(program);

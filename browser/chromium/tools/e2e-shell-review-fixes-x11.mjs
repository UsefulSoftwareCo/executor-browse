// Live E2E: the shell bridges' Space (StoragePartition) and safety fixes, on
// a real X11 window (Xvfb).
//
//   - siteInfo.clearData clears the site's cookies and storage only in the
//     tab's Space; the default Space's stay. A stale `origin` is refused.
//   - downloads.action clearCompleted removes complete downloads only:
//     cancelled and interrupted ones stay, with the interrupted one's partial
//     file on disk.
//   - downloads.action retry fetches a non-default Space's download with that
//     Space's cookies, and refuses when no tab of that Space is open.
//   - window.runCommand copyUrl copies the active tab's URL, even while the
//     shell has the stock accelerator (Ctrl+Shift+C) registered.
//   - activePane insets as large as an int (or larger) give an empty pane,
//     never an overflowed one.
//
// usage: CHROME=<out/Default/chrome> node browser/chromium/tools/e2e-shell-review-fixes-x11.mjs
import { NodeHttpServerRequest } from "@effect/platform-node";
import { Array, Duration, Effect, FileSystem, Option, Path, Stream, String as Str } from "effect";
import { SecureRandom } from "effect/crypto";
import { HttpServerResponse } from "effect/http";
import { encode, runHarness, sleep } from "./harness.mjs";
import { execute, log, shellRun, until, x11Shell } from "./shell-fixture.mjs";

const background = { base: "#20304a", tab: "#e0e0e0", overlay: "rgba(0,0,0,0)" };

const page = (role) => `<!doctype html><meta charset="utf-8">
<body style="margin:0;height:100vh;background:${background[role]}">
<script>
const role = "${role}";
if (role !== "tab") {
  const start = () => fetch("/event", { method: "POST", body: JSON.stringify({ role, type: "ready" }) });
  window.__malleableShell ? start() : addEventListener("malleableshellready", start, { once: true });
}
</script>`;

// Every download request, with the cookies it carried.

const requests = [];

const serveDownload = (req, url) => {
  requests.push({
    path: url.pathname + url.search,
    cookie: req.headers.cookie ?? "",
    range: req.headers.range,
  });
  const name = url.pathname.slice(4) + "-" + url.search.slice(1) + ".txt";

  const headers = {
    "content-type": "text/plain",
    "content-disposition": `attachment; filename="${name}"`,
    "cache-control": "no-store",
  };

  if (url.pathname === "/dl/complete") {
    return HttpServerResponse.text("complete\n", { headers });
  }

  // Write past MIME sniffing (1024 bytes), but leave the body open until cancellation.
  if (url.pathname === "/dl/hold") {
    return HttpServerResponse.stream(Stream.concat(Stream.make(Buffer.alloc(65536, "x")), Stream.never), {
      headers,
      contentLength: 10000000,
    });
  }

  if (url.pathname === "/dl/broken") {
    // A strong validator makes this resumable. Break the socket on every attempt.
    const socket = NodeHttpServerRequest.toIncomingMessage(req).socket;

    if (req.headers.range !== undefined) {
      socket.destroy();

      return HttpServerResponse.empty();
    }

    const interrupt = Effect.gen(function* () {
      yield* sleep(300);
      socket.destroy();
    });

    return HttpServerResponse.stream(
      Stream.concat(Stream.make(Buffer.alloc(65536, "y")), interrupt.pipe(Stream.fromEffect, Stream.drain)),
      {
        headers: {
          ...headers,
          etag: '"broken-1"',
          "last-modified": "Mon, 01 Jan 2024 00:00:00 GMT",
          "accept-ranges": "bytes",
        },
        contentLength: 1000000,
      },
    );
  }

  return HttpServerResponse.empty({ status: 404 });
};

const program = Effect.gen(function* () {
  const { run, check, binary } = yield* shellRun("e2e-shell-review-fixes-x11", "mshell-review-fixes-");
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const DOWNLOADS = path.join(run, "downloads");
  const profile = path.join(run, "profile");
  yield* fs.makeDirectory(path.join(profile, "Default"), { recursive: true });
  yield* fs.makeDirectory(DOWNLOADS);

  const prefs = yield* encode({
    download: { default_directory: DOWNLOADS, prompt_for_download: false, directory_upgrade: true },
    // A tab's second download is not held for the multiple-downloads prompt.
    profile: { default_content_setting_values: { automatic_downloads: 1 } },
  });

  yield* fs.writeFileString(path.join(profile, "Default", "Preferences"), prefs);

  const { SHELL, DISPLAY, attachWhere, invoke, state, evaluate } = yield* x11Shell(
    binary,
    run,
    page,
    serveDownload,
  );

  const clipboard = () =>
    execute("xsel", ["--clipboard", "--output"], { DISPLAY }).pipe(Effect.timeout(Duration.seconds(3)));

  const downloads = () => Effect.map(invoke("downloads.list"), (reply) => reply.r ?? []);

  const download = (pred) => Effect.map(downloads(), (items) => items.find(pred));

  const fileOf = (p) => (d) => d.url === SHELL + p;

  // Tabs D (the default Space) and W (another Space), on the same site.
  const SPACE = SecureRandom.uuidV4Unsafe();
  const urlD = SHELL + "/tab?d";
  const urlW = SHELL + "/tab?w";
  const tabD = (yield* invoke("tabs.create", { url: urlD })).r.id;
  const created = yield* invoke("tabs.create", { url: urlW, contextId: SPACE, active: false });
  const tabW = created.r?.id;
  const sessionD = yield* attachWhere((t) => t.type === "page" && t.url === urlD);
  const sessionW = yield* attachWhere((t) => t.type === "page" && t.url === urlW);
  // Each page committed (not the initial empty document).
  yield* Effect.forEach(
    [
      [sessionD, urlD],
      [sessionW, urlW],
    ],
    ([session, url]) =>
      Effect.gen(function* () {
        yield* until(
          evaluate(session, `location.href === ${yield* encode(url)} && document.readyState === "complete"`),
        );
      }),
    { concurrency: 1, discard: true },
  );

  const remember = (session, who) =>
    evaluate(
      session,
      `document.cookie = "who=${who}; max-age=3600; path=/"; localStorage.setItem("who", "${who}"); document.cookie`,
    );

  const recall = (session) =>
    evaluate(session, `({ cookie: document.cookie, local: localStorage.getItem("who") })`);

  yield* remember(sessionD, "default");
  yield* remember(sessionW, "work");
  const d0 = yield* recall(sessionD);
  const w0 = yield* recall(sessionW);
  yield* check(
    "setup: the two Spaces keep their own cookies and storage for one site",
    created.ok &&
      d0.cookie === "who=default" &&
      w0.cookie === "who=work" &&
      d0.local === "default" &&
      w0.local === "work",
    { created, d0, w0 },
  );

  const verifyDownloads = Effect.gen(function* () {
    // Downloads: a complete one, cancelled ones in each Space, an interrupted one.
    const startDownload = (session, p) =>
      Effect.gen(function* () {
        log("download", p);

        return yield* evaluate(session, `location.href = ${yield* encode(p)}; true`);
      });

    yield* startDownload(sessionD, "/dl/complete?d");

    const complete = yield* until(
      Effect.gen(function* () {
        const d = yield* download(fileOf("/dl/complete?d"));

        return d?.state === "complete" ? d : null;
      }),
    );

    yield* check("downloads: a complete download", complete, complete);

    const holdAndCancel = (session, p) =>
      Effect.gen(function* () {
        yield* startDownload(session, p);

        const item = yield* until(
          Effect.gen(function* () {
            const d = yield* download((d) => fileOf(p)(d) && d.state === "inProgress");

            return d?.receivedBytes > 0 ? d : null;
          }),
        );

        if (item === null) {
          const all = yield* downloads();
          const detail = yield* encode(all);
          log("no download in progress for", p, Str.slice(detail, 0, 800));

          return null;
        }

        yield* invoke("downloads.action", { id: item.id, action: "cancel" });

        return yield* until(
          Effect.gen(function* () {
            const d = yield* download((d) => d.id === item.id);

            return d?.state === "cancelled" ? d : null;
          }),
        );
      });

    const cancelledW = yield* holdAndCancel(sessionW, "/dl/hold?w");
    const cancelledD = yield* holdAndCancel(sessionD, "/dl/hold?d");
    const firstW = Option.getOrUndefined(Array.findFirst(requests, (r) => r.path === "/dl/hold?w"));
    yield* check(
      "downloads: cancelled downloads in each Space (W's request had W's cookies)",
      cancelledW && cancelledD && firstW?.cookie === "who=work",
      { cancelledW: cancelledW?.state, cancelledD: cancelledD?.state, firstW },
    );

    yield* startDownload(sessionD, "/dl/broken");

    const interrupted = yield* until(
      Effect.gen(function* () {
        const d = yield* download(fileOf("/dl/broken"));

        if (d?.state !== "interrupted") {
          return null;
        }

        yield* sleep(1500);
        const again = yield* download(fileOf("/dl/broken"));

        return again?.state === "interrupted" ? again : null;
      }),
      30000,
      300,
    );

    const partials = () =>
      Effect.map(fs.readDirectory(DOWNLOADS), (files) =>
        Array.filter(files, (f) => Str.endsWith(f, ".crdownload")),
      );

    const partialBefore = yield* partials();
    yield* check(
      "downloads: an interrupted, resumable download with its partial file on disk",
      interrupted?.canResume && partialBefore.length === 1,
      { interrupted, partialBefore },
    );

    return { cancelledD, cancelledW, interrupted, partials, partialBefore };
  });

  const { cancelledD, cancelledW, interrupted, partials, partialBefore } = yield* verifyDownloads;

  const holds = (p) => Array.filter(requests, (r) => r.path === p);

  const verifyRetries = Effect.gen(function* () {
    // Retry of a cancelled download: in its own Space, with its own cookies.

    const retriedW = yield* invoke("downloads.action", { id: cancelledW?.id, action: "retry" });
    const retryW = yield* until(Effect.sync(() => holds("/dl/hold?w")[1]));
    yield* check(
      "retry: a non-default Space's download is fetched with that Space's cookies",
      retriedW.ok && retryW?.cookie === "who=work",
      { retriedW, retryW },
    );
    const retriedD = yield* invoke("downloads.action", { id: cancelledD?.id, action: "retry" });
    const retryD = yield* until(Effect.sync(() => holds("/dl/hold?d")[1]));
    yield* check(
      "retry: a default Space's download is fetched with the default Space's cookies",
      retriedD.ok && retryD && !Str.includes(retryD.cookie, "who=work") && retryD.cookie === "who=default",
      { retriedD, retryD },
    );
    // The retries are cancelled too.
    yield* Effect.forEach(
      ["/dl/hold?w", "/dl/hold?d"],
      (p) =>
        Effect.gen(function* () {
          const again = yield* until(download((d) => fileOf(p)(d) && d.state === "inProgress"));

          if (again !== null) {
            yield* invoke("downloads.action", { id: again.id, action: "cancel" });
          }
        }),
      { concurrency: 1, discard: true },
    );

    const cancelled = yield* until(
      Effect.map(
        downloads(),
        (items) =>
          items.every((d) => d.state !== "inProgress") &&
          Array.filter(items, (d) => d.state === "cancelled").length === 4,
      ),
    );

    yield* check("retry: both retries and both original downloads are cancelled", cancelled);

    const cleaned = yield* until(
      Effect.map(partials(), (files) => files.length === 1 && files[0] === partialBefore[0]),
    );

    yield* check("retry: cancelled transfers remove their partial files before clearing", cleaned);
  });

  yield* verifyRetries;

  const verifyClearCompleted = Effect.gen(function* () {
    // clearCompleted: only complete downloads go.
    const cleared = yield* invoke("downloads.action", { action: "clearCompleted" });
    const after = yield* downloads();
    const states = after.map((d) => d.state).sort();
    yield* check(
      "clearCompleted: complete downloads leave; cancelled and interrupted ones stay",
      cleared.ok &&
        after.some((d) => d.state === "complete") === false &&
        after.some((d) => d.id === interrupted?.id && d.state === "interrupted") &&
        after.some((d) => d.id === cancelledW?.id) &&
        after.some((d) => d.id === cancelledD?.id),
      { cleared, states },
    );
    const partialAfter = yield* partials();
    yield* check(
      "clearCompleted: the interrupted download's partial file is still on disk",
      partialAfter.length === 1 && partialAfter[0] === partialBefore[0],
      { before: partialBefore, after: partialAfter },
    );
  });

  yield* verifyClearCompleted;

  const verifyClearData = Effect.gen(function* () {
    // siteInfo.clearData: the tab's Space only.
    const stale = yield* invoke("siteInfo.clearData", { tabId: tabW, origin: "http://example.com" });
    const w1 = yield* recall(sessionW);
    yield* check(
      "clearData: an origin the tab is no longer on is refused",
      stale.ok === false && w1.cookie === "who=work",
      {
        stale,
        w1,
      },
    );
    const clearedW = yield* invoke("siteInfo.clearData", { tabId: tabW, origin: SHELL });
    yield* invoke("tabs.reload", { tabId: tabW });
    yield* invoke("tabs.reload", { tabId: tabD });
    yield* sleep(500);
    const w2 = yield* until(recall(sessionW));
    const d2 = yield* until(recall(sessionD));
    yield* check(
      "clearData: W's cookies and storage for the site are gone",
      clearedW.ok && clearedW.r?.site === "127.0.0.1" && w2?.cookie === "" && w2?.local === null,
      { clearedW, w2 },
    );
    yield* check(
      "clearData: the default Space's cookies and storage for the same site stay",
      d2?.cookie === "who=default" && d2?.local === "default",
      d2,
    );
  });

  yield* verifyClearData;

  const verifyRefusalAndClipboard = Effect.gen(function* () {
    yield* invoke("tabs.focus", { tabId: tabD });
    const background = yield* invoke("window.runCommand", { command: "copyUrl", tabId: tabW });
    const copiedOther = yield* until(Effect.map(clipboard(), (text) => (text === urlW ? text : null)));
    const focused = (yield* state()).activeTabId;
    yield* check(
      "copyUrl: copying a background tab keeps the active tab focused",
      background.ok && copiedOther === urlW && focused === tabD,
      { background, copiedOther, focused },
    );

    // Retry without any tab of the download's Space open: refused.
    const requestsBefore = holds("/dl/hold?w").length;
    yield* invoke("tabs.close", { tabId: tabW });
    yield* until(Effect.map(state(), (snapshot) => snapshot.tabIds.includes(tabW) === false));
    const gone = yield* invoke("window.runCommand", { command: "copyUrl", tabId: tabW });
    yield* check(
      "copyUrl: a closed tab cannot redirect a copy to the active tab",
      gone.ok === false && (yield* clipboard()) === urlW,
      gone,
    );
    const refused = yield* invoke("downloads.action", { id: cancelledW?.id, action: "retry" });
    yield* sleep(1000);
    yield* check(
      "retry: refused with no tab of the download's Space open (no default-Space fetch)",
      refused.ok === false &&
        /another Space/.test(refused.e) &&
        holds("/dl/hold?w").length === requestsBefore,
      { refused, requests: holds("/dl/hold?w").length - requestsBefore },
    );

    // copyUrl, with the stock accelerator registered as the shell's own.
    yield* invoke("tabs.focus", { tabId: tabD });

    const shortcut = yield* invoke("shortcuts.register", {
      id: "copy-url",
      accelerator: "CmdOrCtrl+Shift+C",
    });

    yield* execute("xsel", ["--clipboard", "--input"], { DISPLAY }, "sentinel");
    const copied = yield* invoke("window.runCommand", { command: "copyUrl" });

    const text = yield* until(
      Effect.gen(function* () {
        const t = yield* clipboard();

        return t === urlD ? t : null;
      }),
      5000,
    );

    yield* check(
      "copyUrl: window.runCommand copies the active tab's URL",
      shortcut.ok && copied.ok && text === urlD,
      {
        shortcut,
        copied,
        clipboard: text ?? (yield* clipboard()),
      },
    );
    const unknown = yield* invoke("window.runCommand", { command: "nope" });
    yield* check(
      "copyUrl: listed in runCommand's error",
      unknown.ok === false && unknown.e.includes("copyUrl"),
      unknown,
    );
  });

  yield* verifyRefusalAndClipboard;

  const verifyInsets = Effect.gen(function* () {
    // activePane insets beyond the window, as large as an int and larger.
    const activeEntry = (s) => s?.visiblePanes?.find((p) => p.activePane);

    const paneFor = (insets) =>
      Effect.gen(function* () {
        const laid = yield* invoke("shell.setLayout", {
          panes: [],
          overlayRects: [],
          activePane: { insets },
        });

        const s = yield* state();

        return { laid: laid.ok, bounds: activeEntry(s)?.bounds };
      });

    const huge = yield* paneFor({ top: 1e300, left: 1e300, right: 1e300, bottom: 1e300 });
    const intMax = yield* paneFor({ top: 0, left: 2147483647, right: 2147483647, bottom: 0 });
    const max = yield* paneFor({ top: Number.MAX_VALUE, left: 0, right: 0, bottom: Number.MAX_VALUE });
    // Each side fits an int but the two together do not: 32-bit subtraction
    // wraps to a large positive size, which gfx::Rect only trims to its origin.
    const wrap = yield* paneFor({ top: 1.5e9, left: 1.5e9, right: 1.5e9, bottom: 1.5e9 });
    const empty = (pane) => pane.laid && pane.bounds?.width === 0 && pane.bounds?.height === 0;
    yield* check(
      "activePane: huge finite insets clamp to an empty pane, no overflow",
      empty(huge) &&
        intMax.laid &&
        intMax.bounds?.width === 0 &&
        max.laid &&
        max.bounds?.height === 0 &&
        empty(wrap),
      { huge, intMax, max, wrap },
    );
    const normal = yield* paneFor({ top: 40, left: 200, right: 10, bottom: 10 });
    yield* check(
      "activePane: normal insets lay out again afterwards",
      normal.laid && normal.bounds?.width > 0 && normal.bounds?.height > 0,
      normal,
    );
  });

  yield* verifyInsets;
});

runHarness(program);

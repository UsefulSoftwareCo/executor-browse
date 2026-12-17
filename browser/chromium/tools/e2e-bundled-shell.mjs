// CHROME=/path/to/chrome SHELL_DIST=/path/to/browser/shell/dist node browser/chromium/tools/e2e-bundled-shell.mjs
// Runs the real shell from its bundled assets: windows, storage, UI overrides, the
// hosting settings proxied to the `sq` sidecar and sync against a local fixture hub.
import {
  Array,
  Clock,
  Config,
  Data,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Predicate,
  Result,
  Scope,
  String as Str,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import {
  browserBinary,
  decode,
  encode,
  launchBrowser,
  listenLocal,
  poll,
  report,
  runHarness,
} from "./harness.mjs";

const serverMessages = Data.taggedEnum();

/** @template A, E, R
 * @param {Effect.Effect<A, E, R>} probe
 */
const until = (name, probe, ms = 15000) => poll(probe, ms, 80, name);

const program = Effect.gen(function* () {
  const binary = yield* browserBinary;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const stockDir = yield* Config.String("SHELL_DIST").pipe(
    Config.withDefault(path.join(import.meta.dirname, "../../shell/dist")),
  );

  const stock = path.resolve(stockDir);
  const built = yield* fs.exists(path.join(stock, "index.html"));
  assert(built, "build browser/shell first");

  const noSandbox = yield* Config.String("SQUISHY_E2E_NO_SANDBOX").pipe(Config.withDefault(""));
  const chromeNoSandbox = yield* Config.String("CHROME_NO_SANDBOX").pipe(Config.withDefault(""));
  const keep = yield* Config.String("KEEP_RUN").pipe(Config.withDefault(""));
  const run = yield* fs.makeTempDirectory({ prefix: "squishy-bundled-shell-" });
  const profile = path.join(run, "profile");
  const override = path.join(profile, "shell-override");
  const marker = SecureRandom.uuidV4Unsafe();
  const space = { id: SecureRandom.uuidV4Unsafe(), label: "Test space", color: "#143541" };
  const offline = { ...space, id: SecureRandom.uuidV4Unsafe(), label: "Offline edit" };
  const spacesFile = path.join(profile, "squishy-spaces.json");
  const syncFile = path.join(profile, "Default/malleable-sync-state.json");
  const hostingFile = path.join(profile, "squishy-host-config.json");
  const read = (file) => Effect.flatMap(fs.readFileString(file), decode);
  const pending = () => Effect.map(read(spacesFile), (data) => data.pendingSync[offline.id]);
  const config = path.join(run, "config.json");
  let launcherPort;

  const prefs = {
    theme: "dark",
    sidebarWidth: 314,
    sidebarCollapsed: false,
    bookmarksBarMode: "new-tab",
    pinnedExtensions: {},
    spaces: [],
    localSpaceIds: [],
    activeSpaceId: "default",
    updatedAt: yield* Clock.currentTimeMillis,
  };

  yield* fs.makeDirectory(override, { recursive: true });

  const legacy = yield* encode({
    ...prefs,
    sidebarWidth: 245,
    spaces: [{ id: SecureRandom.uuidV4Unsafe(), label: "Legacy", color: "#333333" }],
  });

  const oldFile = path.join(profile, "workspace.json");
  yield* fs.writeFileString(oldFile, legacy);

  yield* fs.writeFileString(
    path.join(override, "index.html"),
    `<!doctype html><title>custom</title><script>
window.addEventListener("load",()=>__malleableShell.invoke("shell.setLayout",{panes:[]}));
</script>`,
  );

  yield* fs.writeFileString(
    path.join(override, "probe.js"),
    'self.onconnect=e=>e.ports[0].postMessage("shared")',
  );

  const outside = path.join(run, "outside.js");
  yield* fs.writeFileString(outside, "export {}");
  yield* fs.symlink(outside, path.join(override, "outside.js"));

  /** @typedef {Effect.Success<ReturnType<typeof launchBrowser>>} Launch */
  /** @type {Launch["browser"]} */
  let browser;
  /** @type {Launch["cdp"]} */
  let cdp;
  /** @type {Scope.Closeable} */
  let sessionScope;
  const scope = yield* Effect.scope;

  const launch = (...args) =>
    Effect.gen(function* () {
      if (noSandbox === "1" || chromeNoSandbox === "1") {
        args.push("--no-sandbox");
      }

      sessionScope = yield* Scope.fork(scope);

      const launched = yield* launchBrowser(
        binary,
        run,
        [
          "--ozone-platform=headless",
          "--window-size=1100,820",
          "--malleable-shell-capabilities=cdp",
          "--disable-gpu",
          "--disable-background-networking",
          "--malleable-shell-bundled-dir=" + stock,
          ...args,
        ],
        {
          MALLEABLE_CONFIG: config,
          SQUISHY_HOST_URL: "http://127.0.0.1:47582/",
          SQUISHY_HOST_SECRET: marker,
          SQUISHY_CONTROL_TOKEN: launcherPort === undefined ? "" : marker,
          SQUISHY_MCP_PORT: launcherPort?.toString() ?? "",
        },
        15000,
      ).pipe(Scope.provide(sessionScope));

      browser = launched.browser;
      cdp = launched.cdp;
    });

  const quit = () =>
    Effect.gen(function* () {
      if (yield* browser.isRunning) {
        // Browser.close can close its socket before the reply reaches us.
        yield* Effect.result(cdp.send("Browser.close"));
        yield* browser.exitStatus.pipe(Effect.timeout(Duration.seconds(6)));
      }

      yield* Scope.close(sessionScope, Exit.void);
      cdp = undefined;
    });

  const closeWindows = () =>
    Effect.gen(function* () {
      const targets = yield* cdp.targets();
      yield* Effect.forEach(
        targets,
        (t) =>
          t.type === "page" && t.url.startsWith("squishy-shell:") === false
            ? cdp.send("Target.closeTarget", { targetId: t.targetId })
            : Effect.void,
        { concurrency: 1, discard: true },
      );
    });

  const evaluate = (session, expression) => cdp.evaluate(session, expression);

  const invoke = (session, method, params = {}) =>
    Effect.gen(function* () {
      return yield* evaluate(
        session,
        `__malleableShell.invoke(${yield* encode(method)},${yield* encode(params)})`,
      );
    });

  const target = (name, test) =>
    until(
      name,
      Effect.map(cdp.targets(), (targets) => targets.find(test)),
    );

  const shell = (origin = "app", win) =>
    Effect.gen(function* () {
      const t = yield* target(
        origin,
        (t) =>
          t.url.startsWith("squishy-shell://" + origin + "/?win=") &&
          t.url.includes("layer=") === false &&
          (win === undefined || new URL(t.url).searchParams.get("win") === win),
      );

      const session = yield* cdp.attach(t.targetId);
      yield* until("bridge", evaluate(session, "!!window.__malleableShell"));

      return session;
    });

  const listen = (s) => evaluate(s, "window.events=[]; __malleableShell.subscribe(e=>events.push(e));true");

  const received = (s, tag, filter = "true") =>
    Effect.gen(function* () {
      return yield* until(tag, evaluate(s, `events.find(e=>e._tag===${yield* encode(tag)} && (${filter}))`));
    });

  const status = (s) => invoke(s, "hosting.getStatus");

  const verifyStockToggle = (session) =>
    Effect.gen(function* () {
      const tab = yield* invoke(session, "tabs.create", {
        url: "data:text/html,<title>Stock toggle</title>",
        active: true,
      });

      const paneReady = Effect.map(invoke(session, "debug.state"), (state) =>
        state.visiblePanes.some((pane) => pane.tabId === tab.id && pane.contentsVisible),
      );

      yield* until("visible tab before stock chrome", paneReady);
      yield* invoke(session, "window.toggleStockChrome", { enabled: true });
      yield* until(
        "stock chrome owns the tabs",
        Effect.map(
          invoke(session, "debug.state"),
          (state) => state.shellUiActive === false && state.visiblePanes.length === 0,
        ),
      );
      yield* invoke(session, "window.toggleStockChrome", { enabled: false });
      yield* until("visible tab after stock chrome", paneReady);
      const restored = yield* invoke(session, "debug.state");
      assert.equal(restored.shellUiActive, true);
      assert.equal(restored.activeTabId, tab.id);
      yield* invoke(session, "tabs.close", { tabId: tab.id });
      report("PASS stock chrome round trip restores the same tab with unchanged bounds");
    });

  const switchUi = (s, dir) =>
    Effect.gen(function* () {
      const res = yield* invoke(
        s,
        dir !== null ? "shell.setUiOverride" : "shell.resetToStockUi",
        dir !== null ? { dir } : {},
      );

      assert.equal(res.ok, true);

      return yield* shell(dir !== null ? "override" : "app");
    });

  const verifyStoppedSettings = (session) =>
    Effect.gen(function* () {
      const overlay = yield* cdp.attach(
        (yield* target("overlay", (t) => t.url.includes("layer=overlay"))).targetId,
      );

      yield* until("overlay mounted", evaluate(overlay, "!!document.querySelector('.overlay-layer')"));
      yield* until("More menu", evaluate(session, "!!document.querySelector('.more-button')"));
      yield* evaluate(session, "document.querySelector('.more-button').click()");
      yield* until(
        "Settings item",
        evaluate(
          overlay,
          `(() => {
    const item = [...document.querySelectorAll(".chrome-item")].find(item=>item.innerText==="Executor Browse Settings");
    item?.click();
    return !!item;
  })()`,
        ),
      );
      yield* until(
        "sync settings",
        evaluate(session, "!!document.querySelector('.settings-page .sync-section .host-state')"),
      );
      yield* until(
        "local MCP status",
        evaluate(session, "document.querySelector('.settings-page .setup-status')?.innerText === 'Local MCP ready'"),
      );
      const sync = yield* evaluate(
        session,
        `(() => {
    const section = document.querySelector(".settings-page .sync-section");
    const toggle = section.querySelector('[role="switch"][aria-label="Sync on this device"]');
    return {
      state: section.querySelector(".host-state").innerText,
      checked: toggle?.getAttribute("aria-checked"),
      invitation: !!section.querySelector(".sync-invitation"),
    };
  })()`,
      );
      assert.deepEqual(sync, { state: "Off", checked: "false", invitation: false });
      yield* until(
        "visible sync status",
        evaluate(
          session,
          `(() => {
    const status = document.querySelector(".settings-page .host-state");
    status.scrollIntoView({block:"center"});
    const {top, left, bottom, right, height} = status.getBoundingClientRect();
    return height>0 && top>=0 && left>=0 && bottom<=innerHeight && right<=innerWidth;
  })()`,
        ),
      );
      const screenshot = yield* cdp.send("Page.captureScreenshot", { format: "png" }, session);
      yield* fs.writeFile(path.join(run, "settings.png"), Buffer.from(screenshot.data, "base64"));
      report("PASS Settings shows sync Off with local MCP ready and no pairing");
    });

  const verifySettingsReview = (session) =>
    Effect.gen(function* () {
      const settings = yield* invoke(session, "tabs.create", {
        url: "about:blank#squishy-settings",
        active: true,
      });

      yield* until(
        "pending access in Settings",
        evaluate(session, "!!document.querySelector('.settings-page .request button')"),
      );
      yield* evaluate(session, "document.querySelector('.settings-page .request button').click()");
      yield* until(
        "request review ready",
        evaluate(session, "document.querySelector('.consent button.primary')?.disabled === false"),
      );

      const reachable = yield* evaluate(
        session,
        `(() => {
        const dialog = document.querySelector(".consent");
        const box = dialog.getBoundingClientRect();
        return dialog.innerText.includes("Test editor") && box.width > 0 && box.height > 0 &&
          box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight &&
          [...dialog.querySelectorAll("button")].every(button => {
            const rect = button.getBoundingClientRect();
            return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
          });
      })()`,
      );

      assert.equal(reachable, true);
      yield* evaluate(session, "document.querySelector('.consent [aria-label=\"Close request\"]').click()");
      yield* until("request review closed", evaluate(session, "!document.querySelector('.consent')"));
      yield* invoke(session, "tabs.close", { tabId: settings.id });
      report("PASS Settings review is on screen with clickable controls");
    });

  const verifySync = () =>
    Effect.gen(function* () {
      const messages = [];
      const releasePage = yield* Deferred.make();
      const requestedPage = yield* Deferred.make();

      const grant = {
        id: "test-grant",
        name: "Test editor",
        kind: "interactive",
        scope: "full",
        createdAt: 1_800_000_000_000,
        expiresAt: 1_800_000_060_000,
      };

      /** @type {Socket.Writer} */
      let writer;

      const origin =
        (yield* listenLocal(
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const url = new URL(request.url, "http://x");

            if (url.pathname === "/opening") {
              yield* Deferred.succeed(requestedPage, undefined);
              yield* Deferred.await(releasePage).pipe(Effect.timeout("12 seconds"));
            }

            if (url.pathname === "/v1/agent-access/clients") {
              assert.equal(request.headers.authorization, "Bearer " + marker);

              if (url.searchParams.get("offset") === "100") {
                assert.equal(url.searchParams.get("activeOnly"), "true");

                return HttpServerResponse.jsonUnsafe({
                  clients: [{ ...grant, token: "private" }],
                  pending: [],
                  offset: 100,
                  total: 101,
                  hasMore: false,
                  token: "private",
                });
              }

              const pending =
                url.searchParams.get("activeOnly") === "true"
                  ? [{ requestId: "editor-review", clientName: grant.name, requestedAt: grant.createdAt }]
                  : [];

              return HttpServerResponse.jsonUnsafe({ clients: [], pending });
            }

            if (url.pathname === "/v1/sync") {
              const socket = yield* request.upgrade;
              const pull = yield* Socket.readerString(socket);
              writer = yield* socket.writer;

              return yield* pull.pipe(
                Effect.flatMap((frames) =>
                  Effect.forEach(
                    frames,
                    (frame) => Effect.map(decode(frame), (message) => messages.push(message)),
                    { concurrency: 1, discard: true },
                  ),
                ),
                Effect.forever,
              );
            }

            return HttpServerResponse.text(
              `<title>HTTP fixture</title><p>HTTP fixture</p>
              <textarea style="position:fixed;top:0;left:0;width:200px;height:80px"></textarea>
              <script>
                window.events = [];
                for (const type of ["click", "keydown", "keyup"]) {
                  document.querySelector("textarea").addEventListener(type, event => {
                    if (event.isTrusted) events.push([event.type, event.key ?? event.button]);
                  });
                }
              </script>`,
              { contentType: "text/html" },
            );
          }).pipe(Effect.scoped),
        )) + "/";

      launcherPort = Number(new URL(origin).port);
      const settings = yield* encode({ mcpPort: 8101 });
      yield* fs.writeFileString(config, settings);

      const baseline = yield* encode({
        bookmarksRev: 50,
        historyRev: 60,
        indexedDb: { rev: 70 },
        revisions: { default: { cookieRev: 30, storageRev: 40 } },
      });

      yield* fs.writeFileString(syncFile, baseline);
      const first = SecureRandom.uuidV4Unsafe();
      const second = SecureRandom.uuidV4Unsafe();

      const send = (tag, fields) =>
        Effect.flatMap(encode(serverMessages[tag](fields)), (text) => writer.write(text));

      const receivedMessage = (tag, match = () => true) =>
        until(
          tag,
          Effect.sync(() =>
            Option.getOrUndefined(Array.findFirst(messages, (m) => Predicate.isTagged(m, tag) && match(m))),
          ),
        );

      const command = (method, params = {}) =>
        Effect.gen(function* () {
          const requestId = SecureRandom.uuidV4Unsafe();
          yield* send("CommandRequest", { requestId, method, params });

          return yield* receivedMessage("CommandResponse", (m) => m.requestId === requestId);
        });

      const verifyAgentAccess = () =>
        Effect.gen(function* () {
          const file = path.join(run, "local.html");
          yield* fs.writeFileString(file, "<title>Local fixture</title><p>Local fixture</p>");
          const fileUrl = pathToFileURL(file).href;

          yield* Effect.forEach(
            [
              fileUrl,
              "chrome://version",
              "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
              "chrome-untrusted://test/",
              "squishy-shell://app/",
              "javascript:void(0)",
              "data:text/plain,test",
              "blob:https://example.org/id",
              "view-source:" + origin,
              "about:blank#fragment",
            ],
            (url) =>
              Effect.gen(function* () {
                const result = yield* command("openTab", { url });
                assert.equal(result.ok, false, url);
                assert.match(result.error, /HTTP or HTTPS/);
              }),
            { concurrency: 1, discard: true },
          );

          assert.equal((yield* command("openTab", { url: fileUrl, contextId: offline.id })).ok, false);
          assert.equal((yield* command("contextFetch", { url: fileUrl, contextId: "default" })).ok, false);
          const blank = yield* command("openTab", { url: "about:blank" });
          assert.equal(blank.ok, true);
          // An ordinary user can already have a local document open in this profile.
          yield* cdp.send("Target.createTarget", { url: fileUrl });

          const local = yield* until(
            "committed file tab",
            Effect.gen(function* () {
              return (yield* command("listTabs")).result.tabs.find(
                (t) => t.url === fileUrl && t.title === "Local fixture",
              );
            }),
          );

          yield* Effect.forEach(
            [blank.result, local],
            ({ targetId }) =>
              Effect.forEach(
                ["eval", "snapshot", "pageAction"],
                (method) =>
                  Effect.gen(function* () {
                    const response = yield* command(method, {
                      targetId,
                      expression: "document.title",
                      action: "screenshot",
                    });

                    assert.equal(response.ok, false);
                    assert.match(response.error, /HTTP or HTTPS/);
                  }),
                { concurrency: 1, discard: true },
              ),
            { concurrency: 1, discard: true },
          );

          const opening = yield* command("openTab", { url: origin + "opening", active: false });
          assert.equal(opening.ok, true, opening.error);
          const pendingTab = opening.result.targetId;
          yield* Deferred.await(requestedPage).pipe(Effect.timeout("5 seconds"));
          const pendingSnapshot = SecureRandom.uuidV4Unsafe();
          yield* send("CommandRequest", {
            requestId: pendingSnapshot,
            method: "snapshot",
            params: { targetId: pendingTab },
          });
          const tooEarly = yield* command("eval", { targetId: pendingTab, expression: "document.title" });
          assert.equal(tooEarly.ok, false);
          assert.match(tooEarly.error, /still opening/);
          yield* Deferred.succeed(releasePage, undefined);
          const firstRead = yield* receivedMessage("CommandResponse", (m) => m.requestId === pendingSnapshot);
          assert.equal(firstRead.ok, true, firstRead.error);
          assert.match(firstRead.result.text, /HTTP fixture/);
          assert.equal((yield* command("closeTab", { targetId: pendingTab })).ok, true);
          report("PASS a snapshot waits for the new page while early script execution is refused");

          const web = yield* command("openTab", { url: origin, active: false });
          assert.equal(web.ok, true);
          const { targetId } = web.result;
          yield* until(
            "committed HTTP tab",
            Effect.gen(function* () {
              return (yield* command("listTabs")).result.tabs.some(
                (t) => t.targetId === targetId && t.title === "HTTP fixture",
              );
            }),
          );
          const evaluated = yield* command("eval", { targetId, expression: "document.title" });
          assert.equal(evaluated.ok, true, evaluated.error);
          assert.equal(evaluated.result.value, "HTTP fixture");
          const snapshot = yield* command("snapshot", { targetId });
          assert.equal(snapshot.ok, true, snapshot.error);
          assert.match(snapshot.result.text, /HTTP fixture/);

          const act = (action, params = {}) =>
            Effect.map(command("pageAction", { targetId, action, ...params }), (response) => {
              assert.equal(response.ok, true, response.error);

              if (action !== "screenshot") {
                assert.deepEqual(response.result, {});
              }

              return response.result;
            });

          yield* Effect.forEach(
            [
              { action: "Page.navigate", url: origin },
              { action: "click", x: 10 },
              { action: "click", x: -1, y: 10 },
              { action: "press", key: "NotAKey" },
              { action: "insertText", text: 42 },
            ],
            (params) =>
              Effect.map(command("pageAction", { targetId, ...params }), (response) =>
                assert.equal(response.ok, false),
              ),
            { concurrency: 1, discard: true },
          );

          const active = () =>
            Effect.map(command("listTabs"), (response) =>
              response.result.tabs.some((tab) => tab.targetId === targetId && tab.active),
            );

          const wasActive = yield* active();
          assert.equal(wasActive, false);
          yield* act("attention", { text: "Please sign in" });
          yield* until("foreground HTTP tab", active());
          const screenshot = yield* act("screenshot");
          const png = Buffer.from(screenshot.data, "base64");
          assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
          assert(png.readUInt32BE(16) > 0 && png.readUInt32BE(20) > 0);
          yield* act("click", { x: 20.5, y: 20 });
          yield* act("insertText", { text: "Executor Browse 🍋!" });
          yield* act("press", { key: "Backspace" });
          yield* act("press", { key: "Enter" });

          const state = yield* command("eval", {
            targetId,
            expression: "[document.activeElement.value, window.events]",
          });

          assert.equal(state.ok, true, state.error);
          assert.deepEqual(state.result.value, [
            "Executor Browse 🍋\n",
            [
              ["click", 0],
              ["keydown", "Backspace"],
              ["keyup", "Backspace"],
              ["keydown", "Enter"],
              ["keyup", "Enter"],
            ],
          ]);
          report("PASS sync rejects local pages and runs guarded inspection and input on HTTP");
        });

      const edit = () => receivedMessage("ContextMetadata", (m) => m.contextId === offline.id);
      const ack = (mutationId) => send("ContextMetadataApplied", { contextId: offline.id, mutationId });

      const remote = (label) =>
        send("ContextMetadata", { contextId: offline.id, label, color: offline.color });

      const connect = (hubId, rev, title) =>
        Effect.gen(function* () {
          messages.length = 0;
          yield* launch(
            "--malleable-sync-url=" + origin,
            "--squishy-local-backend",
            "--squishy-host-mode=disabled",
          );
          const hello = yield* receivedMessage("Hello");
          assert.equal(hello.hubId, hubId === first ? undefined : first);
          assert.equal(hello.bookmarksRev, hubId === first ? 0 : 8);

          if (hubId === first) {
            assert.equal(hello.historyRev, 0);
            assert.equal(hello.indexedDbRev, 0);
            assert.deepEqual(hello.revisions, {});
          }

          yield* send("Welcome", { hubId });
          yield* remote("Stale remote copy");
          yield* send("BookmarksSync", {
            revision: rev,
            roots: [
              {
                id: "bookmark_bar",
                title: "Bar",
                children: [{ id: SecureRandom.uuidV4Unsafe(), title, url: "https://example.org/" + rev }],
              },
            ],
          });
          // The first hub advertises a newer tree that was not delivered.
          yield* send("CaughtUp", {
            bookmarksRev: hubId === first ? rev + 1 : rev,
            historyRev: rev,
            indexedDbRev: rev,
            revisions: { default: { cookieRev: rev, storageRev: rev } },
          });
          const session = yield* shell();
          yield* until(
            "remote bookmark applied",
            Effect.gen(function* () {
              const tree = yield* invoke(session, "bookmarks.tree");
              const text = yield* encode(tree);

              return Str.includes(text, title);
            }),
          );
          assert.deepEqual(
            (yield* invoke(session, "spaces.list")).spaces.find((s) => s.id === offline.id),
            offline,
          );
          assert.equal((yield* edit()).label, offline.label);
          const mutation = yield* edit();
          const pendingId = yield* pending();
          assert.equal(mutation.mutationId, pendingId);

          return session;
        });

      let session = yield* connect(first, 8, "First hub");
      const mutation = yield* pending();
      assert(mutation);
      assert.equal((yield* status(session)).mcpPort, launcherPort);
      const clients = yield* invoke(session, "agentAccess.listClients");
      assert.deepEqual(clients, { clients: [], pending: [] });
      report("PASS custom launcher control port");
      const page = yield* invoke(session, "agentAccess.listClients", { offset: 100, activeOnly: true });
      assert.deepEqual(page, { clients: [grant], pending: [], offset: 100, total: 101, hasMore: false });
      yield* rejected(session, "agentAccess.listClients", { offset: -1 }, /Invalid client list parameters/);
      report("PASS agent client pagination and expiry without forwarding credentials");
      yield* verifySettingsReview(session);
      yield* invoke(session, "bookmarks.create", { title: "Local edit", url: "https://example.org/local" });
      yield* verifyAgentAccess();
      yield* quit();
      assert.equal((yield* read(syncFile)).hubId, first);
      assert.equal((yield* read(syncFile)).bookmarksRev, 8);
      assert.equal(Array.some(messages, Predicate.isTagged("BookmarksSnapshot")), false);
      const pendingAfterQuit = yield* pending();
      assert.equal(pendingAfterQuit, mutation);
      session = yield* connect(second, 1, "New hub");
      assert.equal((yield* edit()).mutationId, mutation);
      const newer = { ...offline, label: "Newer edit" };
      yield* invoke(session, "spaces.put", newer);
      const latest = yield* receivedMessage("ContextMetadata", (m) => m.label === newer.label);
      assert.notEqual(latest.mutationId, mutation);
      yield* ack(mutation);
      yield* remote("Late remote copy");
      yield* command("listTabs");
      assert.deepEqual(
        (yield* invoke(session, "spaces.list")).spaces.find((s) => s.id === offline.id),
        newer,
      );
      const pendingAfterStaleAck = yield* pending();
      assert.equal(pendingAfterStaleAck, latest.mutationId);
      yield* ack(latest.mutationId);
      yield* until(
        "matching ack persisted",
        Effect.map(pending(), (mutation) => mutation === undefined),
      );
      yield* remote("Accepted remote copy");
      yield* until(
        "remote update after ack",
        Effect.gen(function* () {
          return (yield* invoke(session, "spaces.list")).spaces.some(
            (s) => s.id === offline.id && s.label === "Accepted remote copy",
          );
        }),
      );
      yield* quit();
      const state = yield* read(syncFile);
      assert.equal(state.hubId, second);
      assert.equal(state.bookmarksRev, 1);
      assert.equal(state.historyRev, 1);
      assert.equal(state.indexedDb.rev, 1);
      assert.deepEqual(state.revisions.default, { cookieRev: 1, storageRev: 1 });
      report(
        "PASS new hub baseline, skipped bookmark revision, offline Space replay and matching ack across restarts",
      );

      launcherPort = undefined;
      yield* fs.remove(config, { force: true });
    });

  const rejected = (session, method, params, pattern) =>
    Effect.gen(function* () {
      const outcome = yield* Effect.result(invoke(session, method, params));
      assert(Result.isFailure(outcome), method + " should be refused");
      assert.match(outcome.failure.message, pattern);
    });

  const verify = () =>
    Effect.gen(function* () {
      yield* launch();
      let a = yield* shell();
      yield* until(
        "rendered shell with module and CSS",
        evaluate(
          a,
          'isSecureContext && !!document.querySelector("#browser > *") && [...document.styleSheets].some(s=>s.href?.includes("/assets/") && s.cssRules.length>0)',
        ),
      );
      assert.equal((yield* invoke(a, "shell.getUiSource")).mode, "bundled");
      assert.equal((yield* invoke(a, "window.getState")).shellSource, "bundled");
      assert.equal((yield* status(a)).running, false);
      yield* rejected(a, "shell.setUiOverride", { dir: run }, /index.html/);
      report("PASS real bundled shell, CSS and modules, hosting off by default, rejects missing index");
      yield* verifyStockToggle(a);
      assert.equal((yield* invoke(a, "shellStorage.loadPrefs")).sidebarWidth, 245);
      const originalFile = yield* fs.readFileString(oldFile);
      assert.equal(originalFile, legacy);
      const win = (yield* invoke(a, "window.create")).windowId;
      const b = yield* shell("app", win);
      yield* until("second rendered window", evaluate(b, '!!document.querySelector("#browser > *")'));
      prefs.spaces = (yield* invoke(a, "shellStorage.loadPrefs")).spaces;
      yield* listen(a);
      yield* listen(b);
      yield* evaluate(
        a,
        'localStorage.test="persist"; window.channel=new BroadcastChannel("test");channel.onmessage=e=>window.message=e.data',
      );
      yield* evaluate(b, 'new BroadcastChannel("test").postMessage("ok")');
      yield* until("broadcast", evaluate(a, 'window.message==="ok"'));
      const sharedStorage = yield* evaluate(b, "localStorage.test");
      assert.equal(sharedStorage, "persist");
      assert.equal((yield* invoke(a, "spaces.put", space)).ok, true);

      yield* Effect.forEach(
        [a, b],
        (s) =>
          Effect.gen(function* () {
            assert(
              (yield* received(s, "SpacesChanged", `e.spaces.some(x=>x.id==="${space.id}")`)).spaces.some(
                (x) => x.id === space.id,
              ),
            );
          }),
        { concurrency: 1, discard: true },
      );

      // Save the complete workspace after the space edit. Otherwise a window
      // can reconcile the stale snapshot between the save and the restart.
      prefs.spaces = [...prefs.spaces, space];

      // Use the same lock as LoadWorkspace so a concurrent startup cannot
      // write back its earlier snapshot over this one.
      const saved = yield* evaluate(
        a,
        `navigator.locks.request("shell.preferences", async () => {
          const prefs = ${yield* encode(prefs)};
          prefs.updatedAt = Date.now();
          const result = await __malleableShell.invoke("shellStorage.savePrefs", { prefs });
          return { ok: result.ok, updatedAt: prefs.updatedAt };
        })`,
      );

      assert.equal(saved.ok, true);
      prefs.updatedAt = saved.updatedAt;

      yield* Effect.forEach(
        [a, b],
        (s) =>
          Effect.gen(function* () {
            assert.deepEqual(
              (yield* received(s, "ShellPrefsChanged", "e.prefs.sidebarWidth===314")).prefs,
              prefs,
            );
          }),
        { concurrency: 1, discard: true },
      );

      const storedPrefs = yield* invoke(b, "shellStorage.loadPrefs");
      assert.deepEqual(storedPrefs, prefs);
      const tab = yield* invoke(b, "tabs.create", { url: "http://127.0.0.1:1/", contextId: space.id });
      yield* rejected(a, "spaces.delete", { id: space.id }, /open tabs/);
      yield* invoke(b, "tabs.close", { tabId: tab.id });
      report("PASS two-window localStorage, BroadcastChannel, preferences, spaces and live-tab protection");
      a = yield* switchUi(a, override);
      const overrideStorage = yield* evaluate(a, "localStorage.test??null");
      assert.equal(overrideStorage, null);

      const sharedWorker = yield* evaluate(
        a,
        'new Promise((ok,fail)=>{const w=new SharedWorker("/probe.js",{type:"module"});w.onerror=fail;w.port.onmessage=e=>ok(e.data)})',
      );

      assert.equal(sharedWorker, "shared");
      const symlinkRefused = yield* evaluate(a, 'fetch("/outside.js").then(()=>false,()=>true)');
      assert.equal(symlinkRefused, true);
      yield* quit();
      yield* launch();
      a = yield* shell("override");
      const savedPrefs = yield* invoke(a, "shellStorage.loadPrefs");
      assert.deepEqual(savedPrefs, prefs);
      const legacyFile = yield* fs.readFileString(oldFile);
      assert.equal(legacyFile, legacy);
      yield* rejected(a, "agentAccess.createHeadlessToken", { name: "untrusted" }, /stock shell/);
      assert((yield* invoke(a, "spaces.list")).spaces.some((x) => x.id === space.id));
      const other = yield* shell("override", (yield* invoke(a, "window.create")).windowId);
      yield* listen(other);
      assert.equal((yield* invoke(a, "spaces.delete", { id: space.id })).ok, true);
      assert.equal(
        (yield* received(other, "SpacesChanged")).spaces.some((x) => x.id === space.id),
        false,
      );
      report(
        "PASS separate override origin, symlink refusal, SharedWorker, restart persistence and deletion",
      );
      a = yield* switchUi(a, null);
      const stockStorage = yield* evaluate(a, "localStorage.test");
      assert.equal(stockStorage, "persist");
      const broken = path.join(run, "broken");
      yield* fs.makeDirectory(broken);
      yield* fs.writeFileString(
        path.join(broken, "index.html"),
        '<script type="module" src="/missing.js"></script>',
      );
      yield* switchUi(a, broken);
      a = yield* shell();
      assert.equal((yield* invoke(a, "shell.getUiSource")).mode, "bundled");
      report("PASS manual reset and automatic recovery from missing override module");
      const web = yield* target("web tab", (t) => t.type === "page" && t.url === "about:blank");
      const page = yield* cdp.attach(web.targetId);
      yield* cdp.send("Page.navigate", { url: "data:text/html,<title>ordinary</title>" }, page);
      yield* until("non-shell tab", evaluate(page, 'document.title==="ordinary"'));
      yield* rejected(a, "cdp.send", { method: "Target.getTargets" }, /tab-scoped/);
      yield* rejected(a, "cdp.subscribe", { domain: "Target" }, /Browser CDP/);
      const pageBridge = yield* evaluate(page, "typeof __malleableShell");
      assert.equal(pageBridge, "undefined");
      report("PASS no shell bridge in web pages and tab-scoped CDP from the UI");
      yield* quit();
      yield* launch("--squishy-local-backend", "--squishy-host-mode=enabled");
      yield* shell();
      yield* quit();
      assert.equal((yield* read(hostingFile)).hostEnabled, true);
      yield* launch("--squishy-local-backend", "--squishy-host-mode=disabled", "--squishy-host");
      a = yield* shell();
      assert.equal((yield* status(a)).enabled, false);
      assert.equal((yield* status(a)).running, false);
      assert.equal((yield* read(hostingFile)).hostEnabled, false);
      report("PASS explicit launcher mode overrides persisted hosting and legacy switch");
      assert.equal(
        (yield* invoke(a, "spaces.list")).spaces.some((x) => x.id === space.id),
        false,
      );
      assert.equal((yield* invoke(a, "hosting.setEnabled", { enabled: true })).ok, true);
      assert.equal((yield* status(a)).enabled, true);
      yield* invoke(a, "hosting.stop");
      const stopped = yield* status(a);
      assert.equal(stopped.running, false);
      assert.equal(stopped.enabled, false);
      assert.equal(stopped.hostUrl, undefined);
      assert.deepEqual(stopped.connectedDevices, []);
      assert.equal(stopped.mcpPort, 7520);
      yield* verifyStoppedSettings(a);
      assert.equal((yield* invoke(a, "spaces.put", offline)).ok, true);
      const offlineMutation = yield* pending();
      assert(offlineMutation);
      yield* closeWindows();
      const exitCode = yield* browser.exitCode.pipe(Effect.timeout(Duration.seconds(15)));
      assert.equal(exitCode, 0);
      report("PASS stopped hosting exits with the last window");
      yield* quit();
      yield* Effect.scoped(verifySync());
      yield* launch("--malleable-shell=http://127.0.0.1:1/");
      a = yield* shell();
      assert.equal((yield* invoke(a, "shell.getUiSource")).mode, "bundled");
      report("PASS broken dev URL recovers to bundled UI");
      yield* quit();
      yield* launch("--headless", "--squishy-local-backend");
      assert.equal(
        (yield* cdp.targets()).some((t) => t.url.startsWith("squishy-shell:")),
        false,
      );
      report("PASS headless profile starts without UI");

      yield* quit();
    });

  const diagnose = () =>
    Effect.gen(function* () {
      report("Run directory", run);

      if (cdp !== undefined) {
        const targets = yield* Effect.option(cdp.targets());

        if (Option.isSome(targets)) {
          report(Array.map(targets.value, (t) => [t.type, t.url, t.title]));
        }

        yield* Effect.result(quit());
      }
    });

  yield* verify().pipe(Effect.onError(diagnose));

  if (keep === "1") {
    report("Run directory", run);
  } else {
    yield* fs.remove(run, { recursive: true, force: true });
  }
});

runHarness(program);

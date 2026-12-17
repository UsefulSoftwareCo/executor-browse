// Linux, Node 24. Build browser/shell first. KEEP_RUN=1 keeps the disposable profile and screenshots.
// CHROME=/path/to/out/Release/chrome node browser/chromium/tools/e2e-import.mjs
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Array, Config, Context, Duration, Effect, FileSystem, Layer, Order, Path, Stream } from "effect";
import { HttpServerResponse } from "effect/http";
import assert from "node:assert/strict";
import { encode, launchBrowser, listenLocal, poll, report, runHarness } from "./harness.mjs";

const popular = "https://squishy-frequent.test/";

const nested = "https://squishy-bookmark.test/guide";

const profileName = "Import fixture";

const checkbox = '.welcome-setup input[aria-label="Import from another browser"]';

const database = (filename, readonly = false) =>
  Effect.map(Layer.build(SqliteClient.layer({ filename, readonly, disableWAL: true })), (services) =>
    Context.get(services, SqliteClient.SqliteClient),
  );

const seed = (source) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profile = path.join(source, "Default");
    yield* fs.makeDirectory(profile, { recursive: true });
    const metadata = yield* encode({ profile: { info_cache: { Default: { name: profileName } } } });
    yield* fs.writeFileString(path.join(source, "Local State"), metadata);

    const folder = (name, children) => ({ name, type: "folder", children });
    const guide = { type: "url", name: "Guide", url: nested };
    const saved = folder("Research", [folder("Manuals", [guide])]);
    const roots = { bookmark_bar: folder("Bookmarks bar", [saved]), other: folder("Other bookmarks", []) };
    const bookmarks = yield* encode({ roots, version: 1 });
    yield* fs.writeFileString(path.join(profile, "Bookmarks"), bookmarks);

    // The most visited site is older than the entire former 200-row history window.
    const history = yield* database(path.join(profile, "History"));
    yield* history`CREATE TABLE urls(id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER,
      typed_count INTEGER, last_visit_time INTEGER, hidden INTEGER DEFAULT 0)`;
    yield* history`INSERT INTO urls (url,title,visit_count,typed_count,last_visit_time)
      VALUES (${popular},'Frequently visited',30,15,(unixepoch()-86400+11644473600)*1000000)`;
    yield* history`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<205)
      INSERT INTO urls (url,title,visit_count,typed_count,last_visit_time)
      SELECT 'https://recent-'||i||'.test/','Recent '||i,1,0,(unixepoch()-i+11644473600)*1000000 FROM n`;

    const icons = yield* database(path.join(profile, "Favicons"));

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAHUlEQVQ4y2OckPnnPwMFgIkSzaMGjBowasBgMgAAPLIDFOkyWqMAAAAASUVORK5CYII=",
      "base64",
    );

    yield* icons`CREATE TABLE icon_mapping(id INTEGER PRIMARY KEY, page_url TEXT, icon_id INTEGER)`;
    yield* icons`CREATE TABLE favicons(id INTEGER PRIMARY KEY, url TEXT, icon_type INTEGER)`;
    yield* icons`CREATE TABLE favicon_bitmaps(id INTEGER PRIMARY KEY, icon_id INTEGER, last_updated INTEGER,
      image_data BLOB, width INTEGER, height INTEGER, last_requested INTEGER)`;
    yield* icons`INSERT INTO icon_mapping VALUES(1,${popular},1)`;
    yield* icons`INSERT INTO favicons VALUES(1,${popular + "favicon.png"},1)`;
    yield* icons`INSERT INTO favicon_bitmaps VALUES(1,1,(unixepoch()+11644473600)*1000000,${png},16,16,0)`;

    const cookiesDir = path.join(profile, "Network");
    yield* fs.makeDirectory(cookiesDir, { recursive: true });
    const cookies = yield* database(path.join(cookiesDir, "Cookies"));
    yield* cookies`CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR)`;
    yield* cookies`INSERT INTO meta VALUES('version','24')`;
    yield* cookies`CREATE TABLE cookies(creation_utc INTEGER NOT NULL, host_key TEXT NOT NULL,
      top_frame_site_key TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL,
      encrypted_value BLOB NOT NULL, path TEXT NOT NULL, expires_utc INTEGER NOT NULL,
      is_secure INTEGER NOT NULL, is_httponly INTEGER NOT NULL, last_access_utc INTEGER NOT NULL,
      has_expires INTEGER NOT NULL, is_persistent INTEGER NOT NULL, priority INTEGER NOT NULL,
      samesite INTEGER NOT NULL, source_scheme INTEGER NOT NULL, source_port INTEGER NOT NULL)`;
    yield* cookies`INSERT INTO cookies VALUES(
      (unixepoch()+11644473600)*1000000,'.squishy-frequent.test','','session','alive',X'',
      '/',(unixepoch()+86400*30+11644473600)*1000000,1,1,(unixepoch()+11644473600)*1000000,
      1,1,1,1,2,443)`;
  }).pipe(Effect.scoped);

const program = Effect.gen(function* () {
  assert.equal(process.platform, "linux", "the isolated Chrome fixture uses Linux profile locations");
  const binary = yield* Config.String("CHROME");
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const stock = yield* Config.String("SHELL_DIST").pipe(
    Config.withDefault(path.join(import.meta.dirname, "../../shell/dist")),
  );

  const built = yield* fs.exists(path.join(stock, "index.html"));
  assert(built, "build browser/shell first");
  const keep = yield* Config.String("KEEP_RUN").pipe(Config.withDefault(""));
  const run = yield* fs.makeTempDirectory({ prefix: "squishy-import-" });

  if (keep !== "") {
    report("Keeping test files under %s", run);
  } else {
    yield* Effect.addFinalizer(() => fs.remove(run, { recursive: true, force: true }).pipe(Effect.orDie));
  }

  const config = path.join(run, ".config");
  const source = path.join(config, "google-chrome");
  yield* seed(source);

  const sourceFiles = Effect.gen(function* () {
    const folder = path.join(source, "Default");
    const names = yield* fs.readDirectory(folder);

    const files = yield* Effect.forEach(
      Array.sort(names, Order.String),
      (name) =>
        Effect.gen(function* () {
          const full = path.join(folder, name);
          const info = yield* fs.stat(full);

          if (info.type !== "File") {
            return [];
          }

          const chunks = yield* Stream.runCollect(fs.stream(full));

          return [[name, Buffer.concat(chunks)]];
        }),
      { concurrency: 1 },
    );

    return Array.flatten(files);
  });

  const before = yield* sourceFiles;
  const noSandbox = yield* Config.String("SQUISHY_E2E_NO_SANDBOX").pipe(Config.withDefault(""));

  const args = [
    "--ozone-platform=headless",
    "--window-size=1100,820",
    "--disable-gpu",
    "--disable-background-networking",
    "--disable-component-update",
    "--host-resolver-rules=MAP * ~NOTFOUND",
    "--malleable-shell-bundled-dir=" + path.resolve(stock),
  ];

  if (noSandbox === "1") {
    args.push("--no-sandbox");
  }

  const env = {
    HOME: run,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: path.join(run, ".local/share"),
    XDG_CACHE_HOME: path.join(run, ".cache"),
    MALLEABLE_CONFIG: path.join(run, "none.json"),
    BROWSER_DATA_DIR: "",
    BROWSER_ENCRYPTION_KEY: "",
  };

  const open = Effect.fn("open")(function* (extra = []) {
    const { cdp, browser } = yield* launchBrowser(binary, run, [...args, ...extra], env);
    const target = yield* poll(
      Effect.map(cdp.targets(), (targets) =>
        targets.find(
          (t) => t.url.startsWith("squishy-shell://app/?win=") && t.url.includes("layer=") === false,
        ),
      ),
      15000,
      80,
      "bundled shell",
    );

    const session = yield* cdp.attach(target.targetId);
    const evaluate = (script) => cdp.evaluate(session, script);

    const invoke = (method, params = {}) =>
      Effect.gen(function* () {
        return yield* evaluate(`__malleableShell.invoke(${yield* encode(method)},${yield* encode(params)})`);
      });

    return { cdp, browser, session, evaluate, invoke };
  });

  const { cdp, browser, session, evaluate, invoke } = yield* open();
  const wait = (name, script) => poll(evaluate(script), 15000, 80, name);

  const click = (selector) =>
    Effect.gen(function* () {
      const query = `document.querySelector(${yield* encode(selector)})`;

      const point = yield* wait(
        selector,
        `(() => {
        const button = ${query};
        if (!button || button.disabled) { return false; }
        const r = button.getBoundingClientRect();
        const x = r.x + r.width/2, y = r.y + r.height/2;
        return button.contains(document.elementFromPoint(x,y)) && {x, y};
      })()`,
      );

      const mouse = { ...point, button: "left", clickCount: 1 };
      yield* cdp.send("Input.dispatchMouseEvent", { ...mouse, type: "mousePressed" }, session);
      yield* cdp.send("Input.dispatchMouseEvent", { ...mouse, type: "mouseReleased" }, session);
    });

  const capture = (name) =>
    Effect.gen(function* () {
      if (keep !== "") {
        const { data } = yield* cdp.send("Page.captureScreenshot", {}, session);
        yield* fs.writeFile(path.join(run, name + ".png"), Buffer.from(data, "base64"));
      }
    });

  const complete = `document.querySelector('${checkbox}')?.checked`;
  yield* wait("onboarding", `${complete} === false`);

  const refused = yield* evaluate(`__malleableShell.invoke("browserImport.installExtension",
    {extensionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}).then(() => false, () => true)`);

  assert.equal(refused, true, "only extensions in an import report can request installation");
  const sources = yield* invoke("browserImport.list");
  assert.equal(sources.length, 1, "only the synthetic Chrome profile should be detected");
  const [chrome] = sources;
  assert.equal(chrome.browser, "chrome");
  assert.equal(chrome.profile, profileName);
  const { id } = chrome;
  const counts = yield* invoke("browserImport.inspect", { id });
  assert.equal(counts.find((c) => c.kind === "history")?.count, 206);
  assert.equal(counts.find((c) => c.kind === "bookmarks")?.count, 1);
  assert.equal(counts.find((c) => c.kind === "cookies")?.count, 1);
  report("PASS synthetic profile discovery and category counts");

  yield* click(checkbox + " + button");
  yield* click(".browser-import .import-source");
  yield* wait(
    "all available categories selected",
    `document.querySelectorAll('.browser-import .import-kind[aria-checked="true"]').length === 3`,
  );
  const reviewed = yield* evaluate(complete);
  assert.equal(reviewed, false);
  yield* capture("review");
  yield* click(".browser-import footer .primary");
  yield* wait(
    "import success",
    `document.querySelector('.browser-import h2')?.innerText === 'Import complete'`,
  );
  yield* capture("result");
  yield* click(".browser-import footer .primary");
  yield* wait("automatic checklist completion", complete);
  yield* wait("bookmark bar refresh", `!!document.querySelector('.bookmark-bar button[title="Research"]')`);
  yield* wait(
    "top sites and favicon",
    `(() => {
    const first = document.querySelector('.top-sites button');
    return first?.title === '${popular}' && first.querySelector('img')?.naturalWidth > 0;
  })()`,
  );
  yield* capture("imported");
  report("PASS native import dialog, checklist, bookmark bar and top site with its saved icon");

  const verify = Effect.gen(function* () {
    const [bar] = yield* invoke("bookmarks.tree");
    const folders = bar.children.filter((node) => node.title === "Research");
    assert.equal(folders.length, 1);
    assert.deepEqual(
      folders[0].children.map((node) => node.title),
      ["Manuals"],
    );
    assert.deepEqual(
      folders[0].children[0].children.map((node) => node.url),
      [nested],
    );
    const rows = yield* invoke("history.search", { query: "squishy-frequent" });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].url, popular);
    assert.equal(rows[0].visitCount, 30);
    assert.equal(rows[0].typedCount, 15);
  });

  yield* verify;
  const importedCookies = yield* cdp.send("Storage.getCookies", {});
  assert(
    importedCookies.cookies.some(
      (cookie) =>
        cookie.domain === ".squishy-frequent.test" && cookie.name === "session" && cookie.value === "alive",
    ),
    "imported cookie should be present in live Chromium CookieManager",
  );
  report("PASS imported cookie is live in Chromium CookieManager");
  yield* evaluate(`window.suggestions = [];
    __malleableShell.subscribe(e => { if (e._tag === 'AutocompleteUpdated') suggestions.push(e); });
    true`);
  const result = yield* invoke("autocomplete.query", { input: "squishy-freq" });
  yield* wait(
    "history-only autocomplete suggestion",
    `[${yield* encode(result)}, ...suggestions].some(
    entry => entry.queryId === ${result.queryId} && entry.matches.some(m => m.destinationUrl === '${popular}' && !m.isSearch)
  )`,
  );
  yield* invoke("autocomplete.stop");
  report("PASS nested bookmarks, typed visits and address bar autocomplete");

  const file = path.join(source, "Default", "Bookmarks");
  const moved = path.join(run, "Bookmarks.saved");
  yield* fs.rename(file, moved);
  const partial = yield* invoke("browserImport.run", { id, kinds: ["history", "bookmarks"] });
  assert.match(partial.items.find((item) => item.kind === "bookmarks").error, /no longer available/);
  assert.equal(partial.items.find((item) => item.kind === "history").skipped, 206);
  yield* fs.rename(moved, file);
  report("PASS a missing category leaves other selections available");

  const again = yield* invoke("browserImport.run", { id, kinds: ["history", "bookmarks"] });
  assert.deepEqual(
    Array.sort(
      Array.map(again.items, (item) => item.kind),
      Order.String,
    ),
    ["bookmarks", "history"],
  );

  for (const item of again.items) {
    assert.equal(item.error, undefined);
    assert.equal(item.imported, 0);
    assert.equal(item.skipped, item.kind === "history" ? 206 : 1);
  }

  yield* verify;

  const executor = path.join(config, "sh.executor.browser", "Default");
  yield* fs.makeDirectory(executor, { recursive: true });
  yield* fs.copyFile(file, path.join(executor, "Bookmarks"));
  const updated = yield* invoke("browserImport.list");
  const profile = updated.find((entry) => entry.browser === "executor");
  assert.equal(profile?.name, "Executor Browser");
  assert.equal(profile.profile, "Default");
  assert.notEqual(profile.id, id);
  const available = yield* invoke("browserImport.inspect", { id: profile.id });
  assert.equal(available.find((item) => item.kind === "bookmarks")?.count, 1);
  report("PASS Executor Browser appears separately from Chrome and exposes its bookmarks");

  // Relaunch as soon as the window closes during a real history write. Wait
  // for the database to grow so a slow machine cannot quit during source read.
  const bulk = path.join(config, "chromium");
  yield* fs.makeDirectory(path.join(bulk, "Default"), { recursive: true });
  yield* fs.writeFileString(
    path.join(bulk, "Local State"),
    yield* encode({ profile: { info_cache: { Default: { name: "Large history" } } } }),
  );
  const total = 250000;
  yield* Effect.gen(function* () {
    const db = yield* database(path.join(bulk, "Default", "History"));
    yield* db`CREATE TABLE urls(id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER,
      typed_count INTEGER, last_visit_time INTEGER, hidden INTEGER DEFAULT 0)`;
    yield* db`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${total})
      INSERT INTO urls (url,title,visit_count,typed_count,last_visit_time)
      SELECT 'https://bulk-'||i||'.test/','Bulk '||i,1,0,(unixepoch()-i+11644473600)*1000000 FROM n`;
  }).pipe(Effect.scoped);

  const chromium = (yield* invoke("browserImport.list")).find((entry) => entry.browser === "chromium");
  assert.equal(chromium?.profile, "Large history");
  const request = { id: chromium.id, kinds: ["history"] };
  const profileDir = path.join(run, "profile");
  const destination = path.join(profileDir, "Default", "History");
  const initial = (yield* fs.stat(destination)).size;
  const origin = yield* listenLocal(Effect.succeed(HttpServerResponse.text("Reopened")));
  const urls = ["first", "second", "third"].map((name) => origin + "/" + name);
  yield* evaluate(`void __malleableShell.invoke("browserImport.run", ${yield* encode(request)})`);
  yield* poll(
    Effect.map(fs.stat(destination), (file) => file.size > initial + 1024n * 1024n),
    30000,
    20,
    "large history write in progress",
  );
  yield* Effect.result(cdp.send("Browser.close"));
  const lock = fs.readLink(path.join(profileDir, "SingletonLock"));
  const checkWriter = Effect.gen(function* () {
    yield* poll(
      Effect.map(fs.readDirectory(profileDir), (names) => !names.includes("SingletonSocket")),
      8000,
      20,
      "shutdown of the notification endpoint",
    );
    assert.equal(yield* browser.isRunning, true, "the test must overlap the history writer");
    assert.ok((yield* lock).endsWith("-" + browser.pid), "the writer must still own the profile");
  });
  // Open three windows during shutdown. One process should acquire the profile
  // and the other launchers should forward their requests to that new owner.
  const [launches] = yield* Effect.all(
    [Effect.forEach(urls, (url) => open(["--new-window", url]), { concurrency: 3 }), checkWriter],
    { concurrency: 2 },
  );
  assert.equal(yield* browser.exitCode.pipe(Effect.timeout(Duration.seconds(8))), 0);
  const owner = yield* lock;
  const reopened = launches.find((item) => owner.endsWith("-" + item.browser.pid));
  assert.ok(reopened, "one launcher acquired the profile");
  for (const other of launches.filter((item) => item !== reopened)) {
    assert.equal(yield* other.browser.exitCode.pipe(Effect.timeout(Duration.seconds(8))), 0);
  }
  yield* poll(
    Effect.map(reopened.cdp.targets(), (targets) =>
      urls.every((url) => targets.some((target) => target.url === url)),
    ),
    10000,
    80,
    "all three windows after the shutdown handoff",
  );
  report("PASS three simultaneous relaunches reach the new profile owner");
  const found = yield* reopened.invoke("history.search", { query: "bulk-12345.test" });
  assert.ok(found.some((entry) => entry.url === "https://bulk-12345.test/"));
  const retry = yield* reopened.invoke("browserImport.run", request);
  assert.deepEqual(retry.items, [{ kind: "history", imported: 0, skipped: total }]);
  yield* Effect.result(reopened.cdp.send("Browser.close"));
  assert.equal(yield* reopened.browser.exitCode.pipe(Effect.timeout(Duration.seconds(8))), 0);

  // history.search collapses duplicate URLs. Check the committed visits as well.
  const history = yield* database(path.join(run, "profile/Default/History"), true);

  const [row] = yield* history`SELECT count(*) AS visits FROM visits v JOIN urls u ON v.url=u.id
    WHERE u.url=${popular}`;

  assert.equal(row.visits, 1);
  const [bulkVisits] = yield* history`SELECT count(*) AS visits, count(DISTINCT u.url) AS urls
    FROM visits v JOIN urls u ON v.url=u.id WHERE u.url LIKE 'https://bulk-%'`;
  assert.deepEqual({ ...bulkVisits }, { visits: total, urls: total });
  report("PASS immediate relaunch waits for history and preserves all %d visits exactly once", total);

  const after = yield* sourceFiles;
  assert.deepEqual(after, before);
  report("PASS retry preserves bookmark hierarchy and visit counts without duplicates or source changes");
});

runHarness(program);

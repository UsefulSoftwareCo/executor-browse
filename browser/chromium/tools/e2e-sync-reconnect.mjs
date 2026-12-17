// CHROME=/path/to/unpackaged/chrome node browser/chromium/tools/e2e-sync-reconnect.mjs
// A controlled hub pauses catch-up and disconnects between a write and its
// acknowledgement. All profile and site data is generated locally.
import { Array, Clock, Duration, Effect, Option, Predicate, Record, Stream, String as Str } from "effect";
import { SecureRandom } from "effect/crypto";
import assert from "node:assert/strict";
import { decode, encode, listenLocal, runHarness } from "./harness.mjs";
import { html } from "./shell-fixture.mjs";
import { syncFixture } from "./sync-fixture.mjs";
import {
  verifyBookmarkReplay,
  verifyInterruptedClose,
  verifyLiveClose,
  verifyOriginRecovery,
  verifyQuotaRecovery,
  verifyHistoryBatches,
} from "./sync-recovery-fixtures.mjs";

const program = Effect.gen(function* () {
  const fixture = yield* syncFixture;

  const {
    run,
    path,
    fs,
    check,
    token,
    hubId,
    origin,
    contextId,
    start,
    stop,
    connect,
    until,
    uploaded,
    upload,
    pauseUpload,
    metadata,
    writeDatabase,
  } = fixture;

  const { browser, cdp } = yield* start(run, "");

  const verifyCookies = () =>
    Effect.gen(function* () {
      const cookie = (name, value) => ({ name, value, url: origin + "/" });

      const stored = (name, value) => ({
        name,
        value,
        domain: new URL(origin).hostname,
        path: "/",
        hostOnly: true,
        httpOnly: false,
        secure: false,
      });

      const set = (...cookies) => cdp.send("Storage.setCookies", { cookies });
      const read = Effect.map(cdp.send("Storage.getCookies"), (data) => data.cookies);

      const holds = (key, value) =>
        Effect.map(read, (list) => Array.some(list, (c) => c.name === key && c.value === value));

      const includes = (key) => (message) =>
        Array.some(message.ops, (op) => (op.cookie?.name ?? op.name) === key);

      const first = yield* connect();
      yield* first.welcome();
      yield* first.caughtUp(0);
      yield* set(
        cookie("same", "kept"),
        cookie("edited", "old"),
        cookie("removed", "old"),
        cookie("flags", "same"),
        cookie("peer-updated", "old"),
        cookie("peer-removed", "old"),
      );
      yield* first.received("CookieDelta", includes("same"));
      yield* first.ack(1);
      yield* set(cookie("same", "kept"), cookie("barrier", "1"));
      const repeated = yield* first.received("CookieDelta", includes("barrier"));
      yield* check(
        "setting the same cookie again does not delete it on peers",
        !includes("same")(repeated),
        repeated,
      );
      yield* first.ack(2);
      yield* first.close();

      const second = yield* connect();
      assert.equal(second.hello.revisions.default.cookieRev, 2);
      yield* second.send("CookiesChanged", {
        contextId,
        deviceId: "peer",
        revision: 3,
        ops: [{ op: "upsert", cookie: stored("remote", "premature") }],
      });
      yield* second.barrier("before-welcome");
      yield* check(
        "commands work before Welcome while live changes wait for the replay",
        !(yield* holds("remote", "premature")),
      );
      yield* set(cookie("edited", "local"), cookie("added", "local"));
      yield* set(
        { ...cookie("removed", "old"), expires: 1 },
        { ...cookie("peer-updated", "old"), expires: 1 },
        cookie("peer-removed", "mine"),
      );
      yield* second.welcome();
      const scoped = { ...stored("scope", "host"), domain: "scope.example.com" };
      yield* second.send("CookiesSync", {
        contextId,
        revision: 3,
        cookies: [
          stored("edited", "old"),
          stored("removed", "old"),
          stored("peer-updated", "peer"),
          { ...stored("flags", "same"), httpOnly: true },
          stored("remote", "new"),
          scoped,
        ],
      });
      yield* second.caughtUp(3);
      const offline = yield* second.received("CookieDelta", includes("added"));
      yield* second.ack(4);
      yield* until("peer cookie", holds("remote", "new"));
      const jar = yield* read;
      yield* check(
        "edits made while offline were sent",
        includes("edited")(offline) && includes("removed")(offline),
        offline,
      );
      yield* check(
        "catch-up preserves pending local cookie writes and deletions",
        (yield* holds("edited", "local")) &&
          (yield* holds("added", "local")) &&
          !Array.some(jar, (c) => c.name === "removed"),
        jar,
      );

      yield* check(
        "a stale offline delete leaves a peer’s replacement intact and a peer’s removal stays deleted",
        !includes("peer-updated")(offline) &&
          !includes("peer-removed")(offline) &&
          Array.some(jar, (c) => c.name === "peer-updated" && c.value === "peer") &&
          !Array.some(jar, (c) => c.name === "peer-removed"),
        offline,
      );

      yield* check(
        "same-value peer changes to HttpOnly were applied",
        Array.some(jar, (c) => c.name === "flags" && c.httpOnly),
      );

      const chipped = {
        name: "chip",
        value: "separate",
        url: "https://partition.example/",
        secure: true,
        sameSite: "None",
        partitionKey: { topLevelSite: "https://top.example", hasCrossSiteAncestor: false },
      };

      yield* set(chipped);
      yield* second.send("CookiesChanged", {
        contextId,
        revision: 5,
        previousRevision: 4,
        deviceId: "peer",
        ops: [
          { op: "delete", domain: "partition.example", path: "/", name: "chip" },
          { op: "delete", domain: new URL(origin).hostname, path: "/", name: "remote" },
          { op: "upsert", cookie: stored("remote", "updated") },
        ],
      });
      yield* second.send("CookiesChanged", {
        contextId,
        revision: 6,
        previousRevision: 5,
        deviceId: "peer",
        ops: [
          { op: "upsert", cookie: stored("remote", "latest") },
          { op: "upsert", cookie: stored("after", "yes") },
        ],
      });
      yield* until("last peer change", holds("after", "yes"));
      yield* second.send("CookiesChanged", {
        contextId,
        revision: 7,
        previousRevision: 6,
        deviceId: "peer",
        ops: [{ op: "upsert", cookie: { ...scoped, hostOnly: false, value: "domain" } }],
      });
      yield* until("scope change", holds("scope", "domain"));
      const afterScope = yield* read;
      const matching = Array.filter(afterScope, (c) => c.name === "scope");
      yield* check(
        "a peer scope change replaces a host-only cookie with one domain cookie",
        matching.length === 1 && matching[0].domain === ".scope.example.com",
        matching,
      );
      yield* set(cookie("unacked", "first"), cookie("revised", "first"));
      const unacked = yield* second.received("CookieDelta", includes("unacked"));
      yield* check("peer changes were not echoed", unacked.ops.length === 2, unacked);
      const latest = yield* holds("remote", "latest");
      const isolated = yield* holds("chip", "separate");
      yield* check("later changes win while an earlier delete is applying", latest);
      yield* check("ordinary cookie deletes leave partitioned cookies alone", isolated);
      yield* second.close();

      const reconnected = yield* connect();
      yield* set(cookie("revised", "newer"), cookie("afterDrop", "added"));
      yield* reconnected.welcome();
      yield* reconnected.caughtUp(7);
      const replay = yield* reconnected.received("CookieDelta", includes("afterDrop"));
      yield* check(
        "lost cookie acknowledgement replays the latest change per key",
        includes("unacked")(replay) &&
          Array.some(replay.ops, (op) => op.cookie?.name === "revised" && op.cookie.value === "newer"),
        replay,
      );
      yield* reconnected.reject("CookieDelta", { contextId });
      yield* set(cookie("afterError", "added"));
      const retry = yield* reconnected.received("CookieDelta", includes("afterError"));
      yield* check(
        "rejected cookie writes are retried alongside new edits",
        includes("unacked")(retry) && includes("afterDrop")(retry) && includes("revised")(retry),
        retry,
      );
      yield* reconnected.send("CookiesChanged", {
        contextId,
        revision: 8,
        previousRevision: 7,
        deviceId: "peer",
        ops: [
          { op: "upsert", cookie: stored("afterError", "stale") },
          { op: "upsert", cookie: stored("observer", "settled") },
        ],
      });
      yield* reconnected.ack(9);
      yield* until("older cookie read", holds("observer", "settled"));
      const current = yield* holds("afterError", "added");
      yield* check("a delayed cookie lookup cannot overwrite a newer acknowledged edit", current);

      return reconnected;
    });

  const third = yield* verifyCookies();
  const url = origin + "/visited";
  const older = (yield* Clock.currentTimeMillis) - 60000;
  yield* third.send("HistorySync", { revision: 1, visits: [{ url, title: "Shared", visitedAt: older }] });
  yield* third.barrier("history");
  const { targetId } = yield* cdp.send("Target.createTarget", { url });
  const session = yield* cdp.attach(targetId);
  yield* until("first navigation", cdp.evaluate(session, 'document.title === "Sync fixture"'));
  const local = yield* third.received("HistoryDelta");
  yield* check(
    "a local revisit immediately after sync is recorded once",
    local.visits.length === 1 && local.visits[0].url === url && local.visits[0].visitedAt > older,
    local,
  );
  yield* third.reject("HistoryDelta");
  const retriedVisit = yield* third.received("HistoryDelta");
  assert.deepEqual(retriedVisit, local);

  const snapshot = (revision, peer) => ({
    origin,
    revision,
    updatedAt: older + revision,
    items: { retained: "original", deleted: "original", peer },
  });

  yield* third.originMessage("AcquireOriginLease");
  yield* third.reject("AcquireOriginLease", { contextId, origin });
  yield* third.originMessage("AcquireOriginLease");
  yield* third.grant(snapshot(1, "initial"));
  yield* until("initial storage", cdp.evaluate(session, 'localStorage.peer === "initial"'));
  yield* cdp.evaluate(session, 'localStorage.retained = "local"; localStorage.removeItem("deleted")');
  yield* third.send("StorageSync", { contextId, deviceId: "peer", ...snapshot(2, "changed") });
  yield* until("new storage", cdp.evaluate(session, 'localStorage.peer === "changed"'));
  const items = yield* cdp.evaluate(session, "({ ...localStorage })");
  yield* check(
    "an unrelated remote storage update preserves local edits and removals",
    items.retained === "local" && items.deleted === undefined,
    items,
  );
  yield* third.close();

  const fourth = yield* connect();
  yield* cdp.evaluate(session, 'localStorage.offline = "kept"');
  yield* cdp.send("Target.closeTarget", { targetId });
  yield* until(
    "tab closed",
    Effect.map(cdp.targets(), (list) => !Array.some(list, (t) => t.targetId === targetId)),
  );
  yield* fourth.welcome();
  yield* fourth.caughtUp(9, 2);
  const resentVisit = yield* fourth.received("HistoryDelta");
  assert.deepEqual(resentVisit, local);
  yield* fourth.send("HistoryDeltaApplied", { revision: 2 });
  yield* check("a dropped history acknowledgement replays the original visit", fourth.hello.historyRev === 1);
  yield* fourth.originMessage("AcquireOriginLease");
  yield* fourth.grant(snapshot(3, "latest"));
  const push = yield* fourth.originMessage("PushOriginStorage");
  yield* check(
    "an offline tab close merges pending edits into the latest grant before release",
    push.items.offline === "kept" &&
      push.items.retained === "local" &&
      push.items.deleted === undefined &&
      push.items.peer === "latest",
    push,
  );
  yield* fourth.originMessage("ReleaseOriginLease");
  yield* fourth.reject("PushOriginStorage", { contextId, origin });
  yield* fourth.send("OriginLeaseReleased", { contextId, origin });
  yield* fourth.originMessage("AcquireOriginLease");
  yield* fourth.grant(snapshot(3, "latest"));
  const sentAgain = yield* fourth.originMessage("PushOriginStorage");
  assert.deepEqual(sentAgain, push);
  yield* fourth.close();

  const fifth = yield* connect();
  yield* fifth.welcome();
  yield* fifth.caughtUp(9, 3);
  yield* fifth.originMessage("AcquireOriginLease");
  yield* fifth.grant(snapshot(3, "latest"));
  const finalPush = yield* fifth.originMessage("PushOriginStorage");
  assert.deepEqual(finalPush, push);
  yield* fifth.originMessage("ReleaseOriginLease");
  yield* fifth.send("OriginStoragePushed", { contextId, origin, revision: 4 });
  yield* fifth.send("OriginLeaseReleased", { contextId, origin });
  yield* fifth.barrier("accepted");
  yield* check(
    "storage survives a rejected write and then a dropped acknowledgement",
    fifth.hello.revisions.default.storageRev === 3,
  );

  const reader = yield* cdp.send("Target.createTarget", { url });
  yield* fifth.originMessage("AcquireOriginLease");
  yield* fifth.reject("AcquireOriginLease", { contextId, origin });
  yield* fifth.barrier("failed-acquire");
  yield* cdp.send("Target.closeTarget", { targetId: reader.targetId });
  yield* fifth.originMessage("AcquireOriginLease");
  yield* fifth.grant({ ...snapshot(4, "latest"), items: push.items });
  yield* fifth.originMessage("ReleaseOriginLease");
  yield* check(
    "a read-only close during a lease retry releases without uploading an identical snapshot",
    Array.filter(fifth.messages, Predicate.isTagged("PushOriginStorage")).length === 1,
  );

  const writer = yield* cdp.send("Target.createTarget", { url });
  yield* fifth.originMessage("AcquireOriginLease");
  yield* fifth.grant({ ...snapshot(4, "latest"), items: push.items });
  yield* fifth.send("OriginLeaseRevoked", { contextId, origin, deviceId: "peer" });
  yield* fifth.barrier("handed-off");
  const active = yield* cdp.attach(writer.targetId);

  yield* cdp.evaluate(active, 'localStorage.later = "edited-after-handoff"');
  yield* writeDatabase(active, "reconnect", cdp);
  yield* cdp.send("Target.closeTarget", { targetId: writer.targetId });
  yield* fifth.originMessage("AcquireOriginLease");
  yield* fifth.grant({ ...snapshot(5, "next"), items: { ...push.items, peer: "next" } });
  const manifest = yield* fifth.originMessage("IndexedDbPut");
  assert.ok(manifest.files.length > 0);
  yield* fifth.send("IndexedDbApplied", { contextId, origin, revision: 1 });
  const merged = yield* fifth.originMessage("PushOriginStorage");
  yield* check(
    "edits after a handoff merge with the next owner's latest snapshot",
    merged.items.later === "edited-after-handoff" && merged.items.peer === "next",
    merged,
  );
  yield* fifth.originMessage("ReleaseOriginLease");
  assert.deepEqual(
    Array.map(
      Array.filter(
        fifth.messages,
        (m) =>
          m.origin === origin &&
          Array.contains(["IndexedDbPut", "PushOriginStorage", "ReleaseOriginLease"], m._tag),
      ),
      (m) => m._tag,
    ),
    [
      "PushOriginStorage",
      "ReleaseOriginLease",
      "ReleaseOriginLease",
      "IndexedDbPut",
      "PushOriginStorage",
      "ReleaseOriginLease",
    ],
  );
  yield* fifth.send("OriginStoragePushed", { contextId, origin, revision: 6 });
  yield* fifth.send("OriginLeaseReleased", { contextId, origin });

  const work = path.join(run, "profile/Default/MalleableSyncIndexedDB");

  const cleaned = yield* until(
    "IndexedDB upload cleanup",
    Effect.map(fs.readDirectory(work), (files) => files.length === 0),
  );

  yield* check("acknowledging IndexedDB removes the snapshot and its compressed copies", cleaned);

  const large = { oversized: Str.repeat("x", 5 * 1024 * 1024) };
  const overQuota = yield* cdp.send("Target.createTarget", { url });
  yield* fifth.originMessage("AcquireOriginLease");
  yield* fifth.grant({ ...snapshot(7, "invalid"), items: large });
  yield* fifth.barrier("quota");
  yield* cdp.send("Target.closeTarget", { targetId: overQuota.targetId });
  yield* fifth.originMessage("ReleaseOriginLease");
  yield* check(
    "failed storage hydration never uploads a stale snapshot",
    Array.filter(fifth.messages, Predicate.isTagged("PushOriginStorage")).length === 2,
  );
  yield* fifth.send("CommandRequest", {
    requestId: "read-after-quota",
    method: "getContextStorage",
    params: { contextId, origin },
  });
  const readBack = yield* fifth.received("CommandResponse", (m) => m.requestId === "read-after-quota");
  assert.deepEqual(readBack.result.items, merged.items);

  const verifyBookmarks = () =>
    Effect.gen(function* () {
      const file = path.join(run, "profile/Default/Bookmarks");
      const tree = Effect.flatMap(fs.readFileString(file), decode);
      const link = (id) => ({ id: String(id), title: "Entry " + id, url: "https://bookmark.example/" + id });
      const entries = Array.makeBy(5000, link);

      const publish = (revision, children, other) =>
        fifth.send("BookmarksSync", {
          revision,
          roots: [
            { id: "bookmark_bar", title: "Bookmarks", children },
            { id: "mobile", title: "Mobile", children: [{ ...link("phone"), title: "On\nphone" }] },
            { id: "other", title: "Other", children: Array.map(other, link) },
          ],
        });

      yield* publish(1, entries, ["a", "b"]);

      const initial = yield* until(
        "bookmark tree",
        Effect.map(tree, (t) => t.roots.bookmark_bar.children.length === entries.length && t.roots),
      );

      yield* check(
        "mobile bookmarks use Chromium's title normalization",
        initial.synced.children[0]?.name === "On phone",
      );

      const reversed = Array.reverse(entries);
      yield* publish(2, reversed, ["a", "b"]);
      yield* fifth.barrier("reordered");

      const reordered = yield* until(
        "reordered bookmark bar",
        Effect.map(tree, (t) => {
          const bar = t.roots.bookmark_bar.children;

          return bar[0]?.url === reversed[0].url && bar;
        }),
      );

      const expected = Array.reverse(initial.bookmark_bar.children);
      yield* check(
        "reordering 5000 bookmarks keeps every local ID and URL",
        reordered.length === expected.length &&
          Array.every(
            reordered,
            (bookmark, i) => bookmark.guid === expected[i].guid && bookmark.url === expected[i].url,
          ),
      );

      const { targetId: manager } = yield* cdp.send("Target.createTarget", { url: "chrome://bookmarks/" });
      const ui = yield* cdp.attach(manager);
      yield* until("bookmark manager", cdp.evaluate(ui, 'typeof chrome.bookmarks === "object"'));

      const bookmark = yield* encode({
        parentId: initial.other.id,
        index: 1,
        title: "Local",
        url: "https://local.example/",
      });

      yield* cdp.evaluate(ui, "chrome.bookmarks.create(" + bookmark + ")");
      yield* publish(3, reversed, ["b", "a", "c"]);
      const update = yield* fifth.received("BookmarksSnapshot", (m) => m.expectedRevision === 3);
      const other = Array.findFirst(update.roots, (root) => root.id === "other");
      assert.ok(Option.isSome(other));
      const titles = Array.map(other.value.children, (n) => n.title);
      const expectedOrder = ["Entry b", "Entry a", "Local", "Entry c"];
      yield* check(
        "a concurrent local bookmark stays after its predecessor",
        titles.length === expectedOrder.length &&
          Array.every(titles, (title, i) => title === expectedOrder[i]),
        titles,
      );
      yield* fifth.send("BookmarksApplied", { revision: 4 });
      yield* fifth.barrier("bookmarks-ack");
    });

  const clearBrowserHistory = (connection = cdp) =>
    Effect.gen(function* () {
      const { targetId: settings } = yield* connection.send("Target.createTarget", {
        url: "chrome://settings/",
      });

      const controls = yield* connection.attach(settings);
      yield* until(
        "clear browsing data",
        connection.evaluate(
          controls,
          'document.readyState === "complete" && !!document.querySelector("settings-ui")',
        ),
      );
      const started = yield* Clock.currentTimeMillis;
      yield* connection.evaluate(
        controls,
        `(async () => {
          const { sendWithPromise } = await import("chrome://resources/js/cr.js");
          await sendWithPromise("initializeClearBrowsingData");
          return sendWithPromise("clearBrowsingData", ["browser.clear_data.browsing_history"], 4);
        })()`,
      );
      const finished = yield* Clock.currentTimeMillis;

      return { started, finished };
    });

  const verifyHistoryClear = () =>
    Effect.gen(function* () {
      // Hold the last visit's acknowledgement while clearing and revisiting the same page.
      const previous = yield* fifth.received("HistoryDelta");
      assert.equal(previous.visits[0].url, url);

      const { started, finished } = yield* clearBrowserHistory();
      yield* fifth.send("HistorySync", {
        revision: 3,
        visits: [{ url: origin + "/pre-clear", title: "Old", visitedAt: older }],
      });
      yield* fifth.barrier("catch-up-after-clear");
      const { targetId: revisited } = yield* cdp.send("Target.createTarget", { url });
      const next = yield* cdp.attach(revisited);
      yield* until("revisited page", cdp.evaluate(next, 'document.title === "Sync fixture"'));
      yield* fifth.send("HistoryDeltaApplied", { revision: 4 });
      const clear = yield* fifth.received("HistoryDelta");
      yield* check(
        "a delayed history clear keeps the original cutoff",
        clear.cleared === true &&
          clear.visits.length === 0 &&
          Number.isSafeInteger(clear.clearedAt) &&
          clear.clearedAt >= started &&
          clear.clearedAt <= finished,
        clear,
      );
      yield* fifth.reject("HistoryDelta");
      const retried = yield* fifth.received("HistoryDelta");
      assert.deepEqual(retried, clear);
      yield* fifth.send("HistoryChanged", {
        revision: 5,
        deviceId: "reconnect-test",
        visits: [{ ...previous.visits[0], deleted: true }],
      });
      yield* fifth.send("HistoryDeltaApplied", { revision: 5 });
      const revisit = yield* fifth.received("HistoryDelta");
      yield* check(
        "a rejected clear is retried before sending later visits with their page titles",
        revisit.visits.length === 1 &&
          revisit.visits[0].url === url &&
          revisit.visits[0].title === "Sync fixture" &&
          revisit.visits[0].visitedAt > clear.clearedAt,
        revisit,
      );
      yield* fifth.send("HistoryDeltaApplied", { revision: 6 });
      yield* fifth.barrier("revisit-ack");
      const { targetId: history } = yield* cdp.send("Target.createTarget", { url: "chrome://history/" });
      const view = yield* cdp.attach(history);

      const rows = yield* until(
        "history results",
        cdp.evaluate(
          view,
          `(() => {
             const result = document.querySelector("history-app")?.queryResult_;
             return result?.info && result.value.map((row) => ({ url: row.url, time: row.time }));
           })()`,
        ),
      );

      yield* check(
        "catch-up and the clear's echoed deletion leave only the newer revisit visible",
        rows.length === 1 && rows[0].url === url && rows[0].time === revisit.visits[0].visitedAt,
        rows,
      );

      // The other device visited the same URL after us, but before our
      // deletion. Its visit hasn't arrived here yet.
      const later = yield* Clock.currentTimeMillis;
      assert.ok(later > revisit.visits[0].visitedAt);
      yield* cdp.evaluate(
        view,
        `(async () => {
          const { BrowserProxyImpl } = await import("chrome://history/history.js");
          const row = document.querySelector("history-app").queryResult_.value[0];
          return BrowserProxyImpl.getInstance().handler.removeVisits([{
            url: row.url, timestamps: row.allTimestamps[row.url],
          }]);
        })()`,
      );
      const removal = yield* fifth.received("HistoryDelta");
      yield* check(
        "deleting a history row targets its actual visit and cannot remove a newer peer visit",
        removal.visits.length === 1 &&
          removal.visits[0].url === url &&
          removal.visits[0].deleted === true &&
          removal.visits[0].visitedAt === revisit.visits[0].visitedAt &&
          removal.visits[0].visitedAt < later,
        removal,
      );
      // Catch-up can still contain the deleted version. Selective deletions
      // are not echoed to this client, so it must ignore that copy itself.
      yield* fifth.send("HistorySync", { revision: 7, visits: revisit.visits });
      yield* fifth.barrier("deletion-catchup");

      const replayed = yield* cdp.evaluate(
        view,
        `(async () => {
          const { BrowserProxyImpl } = await import("chrome://history/history.js");
          const { results } = await BrowserProxyImpl.getInstance().handler.queryHistory("", 20, null, true, true);
          return results.value.map((row) => row.url);
        })()`,
      );

      yield* check("catch-up cannot restore a pending selective deletion", replayed.length === 0, replayed);
      yield* fifth.send("HistoryChanged", {
        revision: 8,
        deviceId: "other",
        visits: [{ url, title: "Other device", visitedAt: later }],
      });
      yield* fifth.send("HistoryDeltaApplied", { revision: 8 });
      yield* fifth.barrier("deletion-ack");

      const kept = yield* until(
        "newer peer visit",
        cdp.evaluate(
          view,
          `(async () => {
            const { BrowserProxyImpl } = await import("chrome://history/history.js");
            const { results } = await BrowserProxyImpl.getInstance().handler.queryHistory("", 20, null, true, true);
            const row = results.value[0];
            return results.value.length === 1 && row.time === ${later} && row.allTimestamps[row.url];
          })()`,
        ),
      );

      yield* check(
        "only the newer host visit survives catch-up and delayed deletion",
        kept.length === 1 && kept[0] === later,
        kept,
      );
    });

  const verifyInterruptedUpload = () =>
    Effect.gen(function* () {
      const page = html("<!doctype html><title>Interrupted</title>");
      const site = yield* page.pipe(Effect.succeed, listenLocal);
      const target = yield* cdp.send("Target.createTarget", { url: site + "/offline" });
      const tab = yield* cdp.attach(target.targetId);
      const matches = (m) => m.origin === site;
      const key = { contextId, origin: site };

      yield* until("database tab", cdp.evaluate(tab, 'document.title === "Interrupted"'));
      yield* fifth.received("AcquireOriginLease", matches);
      yield* fifth.send("OriginLeaseGranted", key);
      yield* fifth.barrier("blob-lease");
      upload.interrupt = true;
      yield* writeDatabase(tab, "interrupted", cdp);
      yield* cdp.send("Target.closeTarget", { targetId: target.targetId });
      yield* fifth.received("ReleaseOriginLease", matches);
      yield* fifth.send("OriginLeaseReleased", key);
      assert.equal(upload.interrupt, false);
      yield* fifth.close();

      const sixth = yield* connect();
      yield* sixth.welcome();
      yield* sixth.send("CaughtUp", {
        revisions: { [contextId]: { cookieRev: 9, storageRev: 6 } },
        historyRev: 8,
        bookmarksRev: 4,
        indexedDbRev: 1,
      });
      yield* sixth.received("AcquireOriginLease", matches);
      yield* check(
        "a closed tab reacquires its lease before retrying an interrupted IndexedDB upload",
        !Array.some(sixth.messages, Predicate.isTagged("IndexedDbPut")),
      );
      yield* sixth.send("OriginLeaseGranted", key);
      const retried = yield* sixth.received("IndexedDbPut", matches);
      yield* sixth.send("IndexedDbApplied", { ...key, revision: 2 });
      yield* sixth.received("ReleaseOriginLease", matches);
      yield* sixth.send("OriginLeaseReleased", key);
      yield* sixth.barrier("blob-recovered");
      yield* check(
        "every file in the recovered manifest verifies and the retry leaves localStorage untouched",
        retried.files.length > 0 &&
          Array.every(retried.files, (file) => uploaded.has(file.sha256)) &&
          !Array.some(sixth.messages, Predicate.isTagged("PushOriginStorage")),
      );

      return site;
    });

  yield* verifyBookmarks();
  yield* verifyHistoryClear();
  const interrupted = yield* verifyInterruptedUpload();
  yield* Effect.result(cdp.send("Browser.close"));
  yield* browser.exitStatus.pipe(Effect.timeout(Duration.seconds(6)));
  const stateFile = yield* fs.readFileString(path.join(run, "profile/Default/malleable-sync-state.json"));
  const state = yield* decode(stateFile);
  assert.deepEqual(state.revisions.default, { cookieRev: 9, storageRev: 6 });
  assert.equal(state.storage.default[origin], 6);
  assert.equal(state.historyRev, 8);
  assert.equal(state.bookmarksRev, 4);
  assert.equal(state.indexedDb.rev, 2);
  assert.equal(state.indexedDb.origins.default[interrupted], 2);
  assert.equal(state.indexedDb.origins.default[origin], 1);

  const verifyRestarts = () =>
    Effect.gen(function* () {
      const dropDatabase = (name) =>
        Effect.map(
          encode(name),
          (quoted) => `new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(${quoted});
        request.onsuccess = () => resolve(true);
        request.onerror = () => reject(request.error);
      })`,
        );

      yield* verifyBookmarkReplay(fixture);
      yield* verifyBookmarkReplay(fixture, "accepted");
      yield* verifyBookmarkReplay(fixture, "rejected");
      yield* verifyBookmarkReplay(fixture, "reordered");
      yield* verifyLiveClose(fixture);
      yield* verifyOriginRecovery(fixture);
      yield* verifyQuotaRecovery(fixture);
      yield* verifyInterruptedClose(fixture);

      const expires = Math.floor((yield* Clock.currentTimeMillis) / 1000) + 86400;
      const persistent = (name, value) => ({ name, value, url: origin + "/", expires });
      const expire = (name) => ({ ...persistent(name, "base"), expires: 1 });

      /** @param {Effect.Success<ReturnType<typeof start>>} client */
      const jar = (client) =>
        Effect.map(client.cdp.send("Storage.getCookies"), ({ cookies }) =>
          Record.fromEntries(Array.map(cookies, (cookie) => [cookie.name, cookie.value])),
        );

      const summary = (delta) =>
        Record.fromEntries(
          Array.map(delta.ops, (op) =>
            op.op === "delete" ? [op.name, null] : [op.cookie.name, op.cookie.value],
          ),
        );

      const wire = (name, value) => ({
        name,
        value,
        domain: new URL(origin).hostname,
        path: "/",
        hostOnly: true,
        httpOnly: false,
        secure: false,
      });

      const cookies = (items) =>
        Array.map(Record.toEntries(items), ([name, value]) => ({
          ...wire(name, value),
          expires: expires * 1000,
        }));

      const upgrade = yield* fixture.profile("cookie-upgrade");
      const profile = path.join(upgrade.directory, "profile/Default");
      yield* fs.makeDirectory(profile, { recursive: true });
      const legacyState = yield* encode({ hubId, revisions: { default: { cookieRev: 2, storageRev: 0 } } });
      yield* fs.writeFileString(path.join(profile, "malleable-sync-state.json"), legacyState);
      const interruptedUpgrade = yield* start(upgrade.directory);
      const waiting = yield* connect();
      assert.equal(waiting.hello.revisions.default.cookieRev, 0);
      yield* stop(interruptedUpgrade, upgrade.cursor, true);
      const upgrading = yield* start(upgrade.directory);
      const legacy = yield* connect();
      assert.equal(legacy.hello.revisions.default.cookieRev, 0);
      yield* upgrading.cdp.send("Storage.setCookies", { cookies: [persistent("changed", "local")] });
      yield* legacy.welcome();
      yield* legacy.send("CookiesSync", {
        contextId,
        revision: 2,
        cookies: [
          ...cookies({ upgrade: "kept", changed: "older" }),
          wire("ended", "temporary"),
          { ...wire("expired", "gone"), expires: 1 },
        ],
      });
      yield* legacy.caughtUp(2);
      yield* until(
        "legacy cookie checkpoint",
        Effect.map(jar(upgrading), (items) => items.upgrade === "kept"),
      );
      const repaired = yield* jar(upgrading);
      assert.deepEqual(repaired, { upgrade: "kept", changed: "local" });
      const delta = yield* legacy.received("CookieDelta");
      assert.deepEqual(summary(delta), { changed: "local" });
      yield* legacy.ack(3);
      yield* until(
        "the acknowledged cookie batch is committed",
        Effect.map(
          Effect.flatMap(upgrade.cursor, decode),
          (state) => state.revisions.default.cookieRev === 3,
        ),
      );
      yield* stop(upgrading, upgrade.cursor, true);
      const upgraded = yield* start(upgrade.directory);
      const resumed = yield* connect();
      const retained = yield* jar(upgraded);
      assert.deepEqual(retained, repaired);
      yield* check(
        "after an interrupted upgrade only missing persistent cookies are restored and replay stops",
        resumed.hello.revisions.default.cookieRev === 3,
        resumed.hello.revisions.default,
      );
      yield* stop(upgraded, upgrade.cursor);

      const initial = {
        edit: "base",
        remove: "base",
        conflictEdit: "base",
        conflictDelete: "base",
        peerRemoved: "base",
        untouched: "same",
      };

      const peer = {
        edit: "base",
        remove: "base",
        conflictEdit: "peer",
        conflictDelete: "peer",
        untouched: "same",
        third: "peer",
      };

      const expected = {
        edit: "offline",
        added: "offline",
        conflictEdit: "peer",
        conflictDelete: "peer",
        untouched: "same",
        third: "peer",
      };

      const firstClient = yield* start();
      const first = yield* connect();
      yield* first.welcome();
      yield* first.send("CookiesSync", { contextId, revision: 1, cookies: cookies(initial) });
      yield* first.caughtUp(1);
      yield* until(
        "original cookies",
        Effect.map(jar(firstClient), (items) => items.untouched === "same"),
      );
      const target = yield* firstClient.cdp.send("Target.createTarget", { url: origin + "/restart" });
      const tab = yield* firstClient.cdp.attach(target.targetId);
      yield* first.originMessage("AcquireOriginLease");
      yield* first.grant({ origin, revision: 1, items: initial });
      yield* until("original storage", firstClient.cdp.evaluate(tab, 'localStorage.untouched === "same"'));
      yield* writeDatabase(tab, "previous", firstClient.cdp);
      const original = yield* first.originMessage("IndexedDbPut");
      yield* first.send("IndexedDbApplied", { contextId, origin, revision: 1 });
      yield* first.barrier("original-db");
      yield* first.close();
      const offline = yield* connect();
      yield* firstClient.cdp.send("Storage.setCookies", {
        cookies: [
          persistent("edit", "first"),
          persistent("added", "offline"),
          persistent("conflictEdit", "offline"),
          persistent("peerRemoved", "offline"),
          expire("conflictDelete"),
          expire("remove"),
          { name: "temporary", value: "discardme", url: origin + "/" },
        ],
      });
      yield* firstClient.cdp.send("Storage.setCookies", { cookies: [persistent("edit", "offline")] });
      yield* firstClient.cdp.evaluate(
        tab,
        `
        Object.assign(localStorage, {edit:"offline", added:"offline", conflictEdit:"offline", peerRemoved:"offline"});
        localStorage.removeItem("remove");
        localStorage.removeItem("conflictDelete");
      `,
      );
      const dropPrevious = yield* dropDatabase("previous");
      yield* firstClient.cdp.evaluate(tab, dropPrevious);
      yield* writeDatabase(tab, "replacement", firstClient.cdp);
      yield* firstClient.cdp.send("Target.closeTarget", { targetId: target.targetId });
      const newSite = yield* html("<title>New database</title>").pipe(Effect.succeed, listenLocal);
      const fresh = yield* firstClient.cdp.send("Target.createTarget", { url: newSite + "/first" });
      const freshTab = yield* firstClient.cdp.attach(fresh.targetId);
      yield* until(
        "new database tab",
        firstClient.cdp.evaluate(freshTab, 'document.title === "New database"'),
      );
      yield* writeDatabase(freshTab, "new", firstClient.cdp);
      yield* firstClient.cdp.send("Target.closeTarget", { targetId: fresh.targetId });
      yield* offline.barrier("offline-close");
      const saved = yield* stop(firstClient, metadata, true);
      const pending = yield* decode(saved);
      assert.deepEqual(new Set(pending.indexedDb.pending.default), new Set([newSite, origin]));
      yield* check(
        "restart metadata contains no plaintext cookie or storage keys or values",
        Str.includes(saved, "pendingCookies") &&
          Str.includes(saved, "pendingStorage") &&
          !Array.some(
            ["offline", "conflictDelete", "temporary", "discardme", "peerRemoved", "untouched"],
            (item) => Str.includes(saved, item),
          ),
      );
      const secondClient = yield* start();
      const second = yield* connect();
      assert.deepEqual(second.hello.revisions.default, { cookieRev: 0, storageRev: 1 });
      const localJar = yield* jar(secondClient);
      assert.equal(localJar.edit, "offline");
      assert.equal(localJar.remove, undefined);
      assert.equal(localJar.temporary, undefined);
      yield* second.welcome();
      yield* second.send("CookiesSync", { contextId, revision: 2, cookies: cookies(peer) });
      yield* second.send("StorageSync", { contextId, deviceId: "peer", origin, revision: 2, items: peer });
      assert.equal(second.hello.indexedDbRev, 1);
      yield* second.caughtUp(2, 2, 1);
      const replay = yield* second.received("CookieDelta");
      assert.deepEqual(summary(replay), { added: "offline", edit: "offline", remove: null });
      yield* second.ack(3);
      yield* until(
        "remote cookie after restart",
        Effect.map(jar(secondClient), (items) => items.third === "peer"),
      );
      const recovered = yield* jar(secondClient);
      assert.deepEqual(recovered, expected);
      yield* check(
        "restarting recovers persistent cookie edits and deletions while respecting peer conflicts",
        replay.ops.length === 3,
      );
      yield* second.originMessage("AcquireOriginLease");
      yield* second.grant({ origin, revision: 2, items: peer });
      const updated = yield* second.originMessage("IndexedDbPut");
      assert.notDeepEqual(updated.files, original.files);
      yield* second.send("IndexedDbApplied", { contextId, origin, revision: 2 });
      const push = yield* second.originMessage("PushOriginStorage");
      assert.deepEqual(push.items, expected);
      yield* second.originMessage("ReleaseOriginLease");
      yield* second.send("OriginStoragePushed", { contextId, origin, revision: 3 });
      yield* second.send("OriginLeaseReleased", { contextId, origin });
      const freshKey = { contextId, origin: newSite };
      const matchFresh = (m) => m.origin === newSite;
      yield* second.received("AcquireOriginLease", matchFresh);
      yield* second.send("OriginLeaseGranted", freshKey);
      const created = yield* second.received("IndexedDbPut", matchFresh);
      yield* second.send("IndexedDbApplied", { ...freshKey, revision: 3 });
      yield* second.received("ReleaseOriginLease", matchFresh);
      yield* second.send("OriginLeaseReleased", freshKey);
      yield* check(
        "restarting uploads changes to both existing and new IndexedDB origins without reopening them",
        updated.expectedRevision === 1 &&
          created.expectedRevision === 0 &&
          updated.files.length > 0 &&
          created.files.length > 0 &&
          Array.every([...updated.files, ...created.files], (file) => uploaded.has(file.sha256)),
      );
      const previousSession = wire("previousSession", "discard");
      yield* second.send("CookiesChanged", {
        contextId,
        deviceId: "peer",
        previousRevision: 3,
        revision: 4,
        ops: [{ op: "upsert", cookie: previousSession }],
      });
      yield* until(
        "remote session cookie",
        Effect.map(jar(secondClient), (items) => items.previousSession === "discard"),
      );

      const accepted = yield* until(
        "durable acknowledgements",
        Effect.map(Effect.flatMap(metadata, decode), (state) =>
          state.revisions.default.cookieRev === 4 && state.storage.default[origin] === 3 ? state : undefined,
        ),
      );

      yield* check(
        "a closed tab merges offline localStorage without being reopened and accepted markers disappear",
        accepted.pendingStorage === undefined &&
          accepted.revisions.default.pendingCookies === undefined &&
          accepted.indexedDb.rev === 3 &&
          accepted.indexedDb.pending === undefined,
      );
      yield* second.close();
      const disconnected = yield* connect();
      yield* secondClient.cdp.send("Storage.setCookies", {
        cookies: [persistent("edit", "last"), expire("added")],
      });
      const cleanup = yield* secondClient.cdp.send("Target.createTarget", { url: origin + "/clear-db" });
      const cleanupTab = yield* secondClient.cdp.attach(cleanup.targetId);
      yield* until(
        "database cleanup tab",
        secondClient.cdp.evaluate(cleanupTab, 'document.title === "Sync fixture"'),
      );

      const listDatabases = "indexedDB.databases().then(all => all.map(db => db.name))";
      const databases = yield* secondClient.cdp.evaluate(cleanupTab, listDatabases);

      assert.deepEqual(databases, ["replacement"]);
      const dropLast = yield* dropDatabase("replacement");
      yield* secondClient.cdp.evaluate(cleanupTab, dropLast);
      yield* secondClient.cdp.send("Target.closeTarget", { targetId: cleanup.targetId });
      yield* disconnected.barrier("same-revision");
      yield* stop(secondClient);
      const thirdClient = yield* start();
      const third = yield* connect();
      assert.equal(third.hello.revisions.default.cookieRev, 0);
      yield* third.welcome();
      yield* third.send("CookiesSync", {
        contextId,
        revision: 4,
        cookies: [...cookies(expected), previousSession],
      });
      yield* third.caughtUp(4, 3, 3);
      const sameRevision = yield* third.received("CookieDelta");
      assert.deepEqual(summary(sameRevision), { edit: "last", added: null });
      yield* third.ack(5);
      yield* third.originMessage("AcquireOriginLease");
      yield* third.grant({ origin, revision: 3, items: expected });
      const removed = yield* third.originMessage("IndexedDbPut");
      assert.equal(removed.expectedRevision, 2);
      assert.notDeepEqual(removed.files, updated.files);
      yield* third.send("IndexedDbApplied", { contextId, origin, revision: 4 });
      yield* third.originMessage("ReleaseOriginLease");
      yield* third.send("OriginLeaseReleased", { contextId, origin });
      yield* third.barrier("same-revision-applied");
      const after = yield* jar(thirdClient);
      yield* check(
        "an unchanged hub can recover a deletion without restoring old session cookies",
        after.previousSession === undefined && after.edit === "last" && after.added === undefined,
      );
      yield* thirdClient.cdp.send("Storage.setCookies", { cookies: [persistent("priorHub", "unsent")] });
      yield* third.received("CookieDelta");
      yield* stop(thirdClient);

      const verifyHubSwitch = () =>
        Effect.gen(function* () {
          const fourthClient = yield* start();
          const fourth = yield* connect();
          const replacement = SecureRandom.uuidV4Unsafe();
          const previous = yield* fourthClient.cdp.send("Target.createTarget", { url: origin + "/old-hub" });
          const oldPage = yield* fourthClient.cdp.attach(previous.targetId);
          yield* until(
            "old hub page",
            fourthClient.cdp.evaluate(oldPage, 'document.title === "Sync fixture"'),
          );
          yield* fourthClient.cdp.send("Target.closeTarget", { targetId: previous.targetId });
          yield* fourthClient.cdp.send("Storage.setCookies", {
            cookies: [persistent("latePriorHub", "unsent")],
          });
          yield* fourth.barrier("before-hub-switch");
          yield* fourth.send("Welcome", { hubId: replacement });
          yield* fourth.caughtUp(0);
          yield* fourth.barrier("after-hub-switch");
          yield* fourthClient.cdp.send("Storage.setCookies", { cookies: [persistent("newHub", "local")] });
          const isolated = yield* fourth.received("CookieDelta");
          yield* check(
            "switching hubs drops both restored and in-memory changes from the old hub",
            isolated.ops.length === 1 && isolated.ops[0].cookie?.name === "newHub",
            isolated,
          );
          const publicSite = yield* html("<title>Next hub</title>").pipe(Effect.succeed, listenLocal);
          const nextUrl = publicSite + "/new-hub";
          const current = yield* fourthClient.cdp.send("Target.createTarget", { url: nextUrl });
          const match = (m) => m.origin === publicSite;
          const lease = { contextId, origin: publicSite };
          yield* fourth.received("AcquireOriginLease", match);
          yield* fourth.send("OriginLeaseGranted", lease);
          const visits = yield* fourth.received("HistoryDelta");
          yield* check(
            "the new hub sees only visits made after switching",
            visits.visits.length === 1 && visits.visits[0].url === nextUrl,
            visits,
          );
          yield* fourth.send("HistoryDeltaApplied", { revision: 1 });
          yield* fourthClient.cdp.send("Target.closeTarget", { targetId: current.targetId });
          yield* fourth.received("ReleaseOriginLease", match);
          yield* fourth.send("OriginLeaseReleased", lease);
          yield* stop(fourthClient);
          const finalClient = yield* start();
          const finalHub = yield* connect();
          yield* finalHub.send("Welcome", { hubId: replacement });
          yield* finalHub.caughtUp(0);
          const firstWrite = yield* finalHub.received("CookieDelta");
          assert.deepEqual(summary(firstWrite), { newHub: "local" });
          yield* finalHub.ack(1);
          yield* finalHub.barrier("empty-accepted");
          const serialized = yield* stop(finalClient);
          const clean = yield* decode(serialized);
          yield* check(
            "a lost first write recovers without a snapshot and clears after acceptance",
            clean.hubId === replacement &&
              clean.revisions.default.pendingCookies === undefined &&
              clean.revisions.default.cookieRev === 1,
          );
        });

      yield* verifyHubSwitch();

      /** @param {Effect.Success<ReturnType<typeof start>>} client */
      const databaseTab = (client) =>
        Effect.gen(function* () {
          const target = yield* client.cdp.send("Target.createTarget", { url: origin + "/db-recovery" });
          const tab = yield* client.cdp.attach(target.targetId);
          yield* until("IndexedDB tab", client.cdp.evaluate(tab, 'document.title === "Sync fixture"'));

          return { tab, close: client.cdp.send("Target.closeTarget", { targetId: target.targetId }) };
        });

      /** @param {Effect.Success<ReturnType<typeof connect>>} channel */
      const grantDatabase = (channel) =>
        Effect.gen(function* () {
          yield* channel.originMessage("AcquireOriginLease");
          yield* channel.send("OriginLeaseGranted", { contextId, origin });
          yield* channel.barrier("database-granted");
        });

      /**
       * @param {Effect.Success<ReturnType<typeof start>>} client
       * @param {Effect.Success<ReturnType<typeof connect>>} channel
       */
      const readDatabases = (client, channel) =>
        Effect.gen(function* () {
          const view = yield* databaseTab(client);
          yield* grantDatabase(channel);
          const names = yield* client.cdp.evaluate(view.tab, listDatabases);
          yield* view.close;
          yield* channel.originMessage("ReleaseOriginLease");
          yield* channel.send("OriginLeaseReleased", { contextId, origin });

          return names;
        });

      // Even an empty database list can have LevelDB backing files. Check
      // the result by installing both manifests in another clean profile.
      const verifyDatabasePeer = () =>
        Effect.gen(function* () {
          const peerHome = path.join(run, "receiver");
          yield* fs.makeDirectory(peerHome);

          const peerState = fs.readFileString(
            path.join(peerHome, "profile/Default/malleable-sync-state.json"),
          );

          const receiver = yield* start(peerHome);
          const channel = yield* connect();
          yield* channel.welcome();

          const install = (revision, files) =>
            Effect.gen(function* () {
              yield* channel.send("IndexedDbSync", { contextId, origin, revision, files });

              if (revision === 2) {
                // A live announcement can race the same catch-up entry while
                // the first copy is still staging its files.
                yield* channel.send("IndexedDbSync", { contextId, origin, revision, files });
                yield* channel.caughtUp(0, 0, revision);
              }

              yield* until(
                "database manifest applied on peer",
                Effect.map(
                  Effect.flatMap(peerState, decode),
                  (cursor) => cursor.indexedDb.origins.default?.[origin] === revision,
                ),
              );

              return yield* readDatabases(receiver, channel);
            });

          const beforeDelete = yield* install(2, updated.files);
          assert.deepEqual(beforeDelete, ["replacement"]);
          const afterDelete = yield* install(4, removed.files);
          assert.deepEqual(afterDelete, []);
          yield* check(
            "a peer installs the replacement database and then the offline deletion",
            !Array.some(channel.messages, Predicate.isTagged("IndexedDbPut")),
          );
          yield* stop(receiver, peerState);

          const installed = yield* fs
            .stream(receiver.logFile)
            .pipe(
              Stream.decodeText(),
              Stream.splitLines,
              Stream.filter(Str.includes("applied IndexedDB of " + origin + " (default) revision 2")),
              Stream.runCount,
            );

          yield* check("a concurrent IndexedDB revision is installed only once", installed === 1, installed);
        });

      yield* verifyDatabasePeer();

      /** @typedef {"reconnect" | "restart" | "queued" | "peer"} ManifestCase */

      /** @param {ManifestCase} mode */
      const pendingManifest = (mode) =>
        Effect.gen(function* () {
          const directory = path.join(run, "pending-manifest-" + mode);
          yield* fs.makeDirectory(directory);
          const cursor = fs.readFileString(path.join(directory, "profile/Default/malleable-sync-state.json"));
          let client = yield* start(directory);
          let channel = yield* connect();
          yield* channel.welcome();
          yield* channel.caughtUp(0);
          const first = yield* databaseTab(client);
          yield* grantDatabase(channel);
          yield* writeDatabase(first.tab, "accepted", client.cdp);
          yield* first.close;
          const sent = yield* channel.originMessage("IndexedDbPut");
          yield* channel.originMessage("ReleaseOriginLease");
          yield* channel.send("OriginLeaseReleased", { contextId, origin });

          // Another origin can advance the global cursor before the hub
          // acknowledges our own put. The next Hello still needs that replay.
          const other = { contextId, origin: newSite, revision: 2, files: created.files };

          if (mode === "reconnect") {
            yield* channel.send("IndexedDbSync", other);
            yield* until(
              "second origin applied",
              Effect.map(
                Effect.flatMap(cursor, decode),
                (state) => state.indexedDb.origins.default?.[newSite] === 2,
              ),
            );
          }

          if (mode !== "queued") {
            // The hub committed the put, but its acknowledgement was lost.
            yield* channel.close();
            channel = yield* connect();
          }

          const next = yield* databaseTab(client);

          if (mode === "queued") {
            yield* grantDatabase(channel);
          }

          yield* writeDatabase(next.tab, "later", client.cdp);
          yield* next.close;
          yield* channel.barrier("later-edit");

          if (mode === "restart" || mode === "peer") {
            const saved = yield* stop(client, cursor);
            assert.equal(Str.includes(saved, String(sent.files[0].sha256)), false);
            client = yield* start(directory);
            channel = yield* connect();
          }

          if (mode !== "queued") {
            yield* check(
              "the IndexedDB cursor still requests the unconfirmed put after " + mode,
              channel.hello.indexedDbRev === 0,
              channel.hello.indexedDbRev,
            );
            yield* channel.welcome();
          }

          // A genuinely newer peer manifest must still replace the local one.
          const files = mode === "peer" ? updated.files : sent.files;
          const revision = mode === "peer" ? 2 : 1;
          const through = mode === "reconnect" ? other.revision : revision;
          yield* channel.send("IndexedDbSync", { contextId, origin, revision, files });

          if (mode === "reconnect") {
            yield* channel.send("IndexedDbSync", other);
          }

          if (mode === "queued") {
            yield* channel.send("IndexedDbApplied", { contextId, origin, revision });
          } else {
            yield* channel.caughtUp(0, 0, through);
            yield* grantDatabase(channel);
          }

          yield* channel.originMessage("ReleaseOriginLease");

          const writes = Array.filter(
            channel.messages,
            (message) => Predicate.isTagged(message, "IndexedDbPut") && message !== sent,
          );

          if (writes.length > 0) {
            yield* channel.send("IndexedDbApplied", { contextId, origin, revision: through + 1 });
          }

          yield* channel.send("OriginLeaseReleased", { contextId, origin });
          const names = yield* readDatabases(client, channel);
          const saved = yield* stop(client, cursor);
          const final = yield* decode(saved);
          assert.equal(final.indexedDb.pending, undefined);
          assert.equal(final.indexedDb.sent, undefined);
          assert.equal(final.indexedDb.rev, through + writes.length);
          assert.equal(final.indexedDb.origins.default[origin], writes.length === 0 ? revision : through + 1);

          return { names, writes };
        });

      /** @param {ManifestCase} mode */
      const verifyPendingManifest = (mode) =>
        Effect.gen(function* () {
          const { names, writes } = yield* pendingManifest(mode);

          if (mode === "peer") {
            yield* check(
              "a different peer manifest still wins over a pending IndexedDB upload",
              names.length === 1 && names[0] === "replacement" && writes.length === 0,
              names,
            );
          } else {
            yield* check(
              mode === "queued"
                ? "a duplicate queued behind an acknowledgement preserves the newer IndexedDB edit"
                : "an accepted IndexedDB manifest preserves a later edit after " + mode,
              names.length === 2 &&
                Array.contains(names, "accepted") &&
                Array.contains(names, "later") &&
                writes.length === 1 &&
                writes[0].expectedRevision === 1,
              { names, writes: writes.length },
            );
          }
        });

      yield* verifyPendingManifest("reconnect");
      yield* verifyPendingManifest("restart");
      yield* verifyPendingManifest("queued");
      yield* verifyPendingManifest("peer");

      /** @param {"gated-upload" | "commands-only" | "reacquire"} scenario */
      const verifyUploadDisconnect = (scenario) =>
        Effect.gen(function* () {
          const catchUp = scenario !== "commands-only";
          const directory = path.join(run, scenario);
          yield* fs.makeDirectory(directory);
          const cursor = fs.readFileString(path.join(directory, "profile/Default/malleable-sync-state.json"));
          const work = path.join(directory, "profile/Default/MalleableSyncIndexedDB");
          const client = yield* start(directory);
          const first = yield* connect();
          yield* first.welcome();
          yield* first.caughtUp(0);
          const source = yield* databaseTab(client);
          yield* grantDatabase(first);
          const paused = yield* pauseUpload;
          yield* writeDatabase(source.tab, "interrupted", client.cdp);
          yield* source.close;
          yield* paused.started;

          if (scenario === "reacquire") {
            yield* first.send("OriginLeaseRevoked", { contextId, origin, deviceId: "peer" });
            yield* first.barrier("revoked-during-upload");
            yield* paused.resume;
            yield* first.originMessage("AcquireOriginLease");
            yield* check(
              "an upload interrupted during lease recovery cannot commit on its previous grant",
              !Array.some(first.messages, Predicate.isTagged("IndexedDbPut")),
            );
          }

          yield* first.close();
          const next = yield* connect();

          if (catchUp) {
            yield* next.welcome();
            yield* next.caughtUp(0);
            yield* next.originMessage("AcquireOriginLease");
          }

          yield* next.barrier("before-resume");

          if (scenario !== "reacquire") {
            yield* paused.resume;
          }

          const premature = () => Array.some(next.messages, Predicate.isTagged("IndexedDbPut"));
          yield* until(
            "old upload finishes",
            Effect.map(fs.readDirectory(work), (files) => premature() || files.length === 0),
          );
          yield* next.barrier("after-resume");
          yield* check(
            catchUp
              ? "an old IndexedDB callback cannot submit before a new lease"
              : "an IndexedDB callback cannot submit on a commands-only connection",
            !premature(),
          );
          yield* next.close();
          const retry = yield* connect();
          yield* retry.welcome();
          yield* retry.caughtUp(0);
          yield* grantDatabase(retry);
          const sent = yield* retry.originMessage("IndexedDbPut");
          assert.equal(sent.expectedRevision, 0);
          yield* retry.send("IndexedDbApplied", { contextId, origin, revision: 1 });
          yield* retry.originMessage("ReleaseOriginLease");
          yield* retry.send("OriginLeaseReleased", { contextId, origin });
          yield* stop(client, cursor);
        });

      yield* verifyUploadDisconnect("commands-only");
      yield* verifyUploadDisconnect("gated-upload");
      yield* verifyUploadDisconnect("reacquire");

      const verifyVisitRecovery = () =>
        Effect.gen(function* () {
          const directory = path.join(run, "visit-recovery");
          yield* fs.makeDirectory(directory);
          const cursor = fs.readFileString(path.join(directory, "profile/Default/malleable-sync-state.json"));

          const visit = (route, connection = cdp) =>
            Effect.gen(function* () {
              const page = yield* connection.send("Target.createTarget", { url: origin + route });
              const session = yield* connection.attach(page.targetId);
              yield* until(
                "visit " + route,
                connection.evaluate(session, 'document.title === "Sync fixture"'),
              );
              yield* connection.send("Target.closeTarget", { targetId: page.targetId });
            });

          const one = yield* start(directory);
          const first = yield* connect();
          const before = { accepted: "old", rejected: "old", conflict: "old" };
          yield* first.welcome();
          yield* first.send("CookiesSync", { contextId, revision: 1, cookies: cookies(before) });
          yield* first.caughtUp(1);
          yield* visit("/before", one.cdp);
          const seen = yield* first.received("HistoryDelta");
          assert.equal(seen.visits[0].url, origin + "/before");
          yield* first.send("HistoryDeltaApplied", { revision: 1 });
          const batch = (value) => Array.map(Record.keys(before), (name) => persistent(name, value));
          yield* one.cdp.send("Storage.setCookies", { cookies: batch("sent") });
          const originalWrite = yield* first.received("CookieDelta");
          assert.equal(originalWrite.ops.length, 3);
          yield* one.cdp.send("Storage.setCookies", { cookies: batch("later") });
          yield* first.close();
          const offline = yield* connect();
          yield* visit("/offline-private", one.cdp);
          yield* offline.barrier("visited-offline");
          const pending = yield* stop(one, cursor);
          const state = yield* decode(pending);
          yield* check(
            "an offline visit persists only its local history ID and timestamp",
            Record.keys(state.pendingVisits).length === 1 &&
              !Str.includes(pending, "offline-private") &&
              !Str.includes(pending, "Sync fixture"),
          );
          const two = yield* start(directory);
          const second = yield* connect();
          assert.equal(second.hello.historyRev, 1);
          yield* second.welcome();
          yield* second.send("CookiesSync", {
            contextId,
            revision: 2,
            cookies: cookies({ accepted: "sent", rejected: "old", conflict: "peer" }),
          });
          yield* second.caughtUp(2);
          const resent = yield* second.received("CookieDelta");
          assert.deepEqual(summary(resent), { accepted: "later", rejected: "later" });
          yield* second.ack(3);
          const updatedJar = yield* jar(two);
          yield* check(
            "a second cookie edit survives either result of an interrupted first write",
            updatedJar.conflict === "peer" &&
              updatedJar.accepted === "later" &&
              updatedJar.rejected === "later",
          );
          const resumed = yield* second.received("HistoryDelta");
          const entry = resumed.visits[0];
          yield* check(
            "only the unacknowledged visit resumes from the history database",
            resumed.visits.length === 1 &&
              entry.url === origin + "/offline-private" &&
              entry.title === "Sync fixture" &&
              entry.localVisitId === undefined &&
              entry.visitedAt === Record.values(state.pendingVisits)[0],
            resumed,
          );
          yield* second.send("HistoryDeltaApplied", { revision: 2 });
          yield* second.barrier("visit-accepted");
          yield* second.close();
          const again = yield* connect();
          yield* visit("/must-not-return", two.cdp);
          const { started, finished } = yield* clearBrowserHistory(two.cdp);
          yield* visit("/after-clear", two.cdp);
          yield* again.barrier("after-local-clear");
          const cleared = yield* stop(two, cursor);
          const snapshot = yield* decode(cleared);
          assert.equal(Record.keys(snapshot.pendingVisits).length, 1);
          const three = yield* start(directory);
          const last = yield* connect();
          yield* last.welcome();
          yield* last.send("HistorySync", { revision: 3, visits: [entry] });
          yield* last.caughtUp(3);
          const clear = yield* last.received("HistoryDelta");
          assert.equal(clear.cleared, true);
          assert.deepEqual(clear.visits, []);
          // The host may have committed the clear before its reply was lost.
          yield* last.close();
          const retry = yield* connect();
          yield* retry.welcome();
          yield* retry.caughtUp(3);
          const repeated = yield* retry.received("HistoryDelta");
          yield* check(
            "a connection loss resends the original clear before newer visits",
            repeated.cleared === true &&
              repeated.clearedAt === clear.clearedAt &&
              repeated.visits.length === 0,
            repeated,
          );
          const interrupted = yield* stop(three, cursor).pipe(Effect.flatMap(decode));
          assert.ok(Predicate.isString(interrupted.pendingChanges));
          assert.equal(interrupted.pendingHistoryClear, undefined);
          const four = yield* start(directory);
          const recovered = yield* connect();
          yield* recovered.welcome();
          yield* recovered.caughtUp(3);
          const restored = yield* recovered.received("HistoryDelta");
          assert.deepEqual(restored, clear);
          yield* recovered.send("HistoryDeltaApplied", { revision: 4 });
          const survivor = yield* recovered.received("HistoryDelta");
          yield* check(
            "an offline clear survives restart without replaying earlier URLs",
            clear.clearedAt >= started &&
              clear.clearedAt <= finished &&
              survivor.visits.length === 1 &&
              survivor.visits[0].url === origin + "/after-clear",
            survivor,
          );
          yield* recovered.send("HistoryDeltaApplied", { revision: 5 });
          yield* recovered.barrier("history-accepted");
          const complete = yield* stop(four, cursor);
          const final = yield* decode(complete);
          yield* check(
            "accepted visits and history clear markers are removed",
            final.historyRev === 5 &&
              final.pendingVisits === undefined &&
              final.pendingHistoryClear === undefined &&
              final.pendingChanges === undefined,
          );

          const five = yield* start(directory);
          const prior = yield* connect();
          yield* prior.welcome();
          yield* prior.caughtUp(3);
          yield* clearBrowserHistory(five.cdp);
          const unfinished = yield* prior.received("HistoryDelta");
          assert.equal(unfinished.cleared, true);
          yield* prior.close();
          // The local clock was one minute fast. The hub applied this clear
          // at its own time and accepted a peer visit thirty seconds later.
          const skewed = yield* connect();
          assert.equal(skewed.hello.recover, true);
          yield* skewed.send("Welcome", {
            hubId,
            historyClearCutoff: true,
            acceptedClearAt: unfinished.clearedAt,
          });

          const newer = {
            url: origin + "/peer-after-clear",
            title: "Peer",
            visitedAt: unfinished.clearedAt - 30_000,
          };

          yield* skewed.send("HistorySync", { revision: 7, visits: [newer] });
          yield* skewed.caughtUp(3);
          yield* skewed.barrier("replayed-clear");
          const history = yield* five.cdp.send("Target.createTarget", { url: "chrome://history/" });
          const view = yield* five.cdp.attach(history.targetId);
          yield* until(
            "history after clear",
            five.cdp.evaluate(view, '!!document.querySelector("history-app")?.queryResult_?.info'),
          );

          const historyUrls = five.cdp.evaluate(
            view,
            `(async () => {
            const { BrowserProxyImpl } = await import("chrome://history/history.js");
            const { results } = await BrowserProxyImpl.getInstance().handler.queryHistory("", 20, null, true, true);
            return results.value.map(row => row.url);
          })()`,
          );

          const urls = yield* historyUrls;
          yield* check(
            "a fast local clock cannot hide peer visits after a committed clear",
            urls.length === 1 &&
              urls[0] === newer.url &&
              !Array.some(skewed.messages, Predicate.isTagged("HistoryDelta")),
            urls,
          );
          yield* clearBrowserHistory(five.cdp);
          const delayed = yield* skewed.received("HistoryDelta");
          assert.equal(delayed.cleared, true);
          yield* skewed.close();

          // This clear has never reached the hub. One page in its replay
          // survives the hub clock's earlier cutoff, even if replay restarts.
          const clearedThrough = delayed.clearedAt - 60_000;
          const erased = { url: origin + "/older", title: "Old", visitedAt: clearedThrough };
          const kept = { ...newer, url: origin + "/survivor", visitedAt: clearedThrough + 1000 };

          const replayClear = () =>
            Effect.gen(function* () {
              const hub = yield* connect();
              yield* hub.welcome();
              yield* hub.send("HistorySync", { revision: 8, visits: [erased, kept] });
              yield* hub.send("CaughtUp", { revisions: {}, historyRev: 8 });
              const retried = yield* hub.received("HistoryDelta");
              assert.deepEqual(retried, delayed);

              return hub;
            });

          const lost = yield* replayClear();
          yield* lost.close();
          const firstClear = yield* replayClear();
          yield* check(
            "an unsettled clear cannot advance past a filtered replay",
            firstClear.hello.historyRev === 7,
            firstClear.hello.historyRev,
          );
          yield* firstClear.send("HistoryChanged", {
            revision: 9,
            visits: [{ ...erased, deleted: true }],
            deviceId: "reconnect-test",
          });
          yield* firstClear.send("HistoryDeltaApplied", { revision: 9, clearedThrough });
          yield* firstClear.barrier("effective-clear");
          const survivors = yield* historyUrls;
          yield* check(
            "the first clear restores peer visits newer than the effective hub cutoff",
            survivors.length === 1 && survivors[0] === kept.url,
            survivors,
          );
          yield* clearBrowserHistory(five.cdp);
          const unsupported = yield* firstClear.received("HistoryDelta");
          assert.equal(unsupported.cleared, true);
          yield* firstClear.close();
          const legacy = yield* connect();
          yield* legacy.send("Welcome", { hubId });
          yield* legacy.caughtUp(3);
          yield* visit("/legacy-visit", five.cdp);
          const latest = yield* legacy.received("HistoryDelta");
          yield* check(
            "a host lacking cutoff support never receives an ambiguous clear again",
            latest.cleared === undefined && latest.visits[0]?.url === origin + "/legacy-visit",
            latest,
          );
          yield* legacy.send("HistoryDeltaApplied", { revision: 10 });
          yield* stop(five, cursor);
        });

      yield* verifyVisitRecovery();

      const verifyPendingEdits = () =>
        Effect.gen(function* () {
          const directory = path.join(run, "pending-edits");
          yield* fs.makeDirectory(directory);
          const profile = path.join(directory, "profile/Default");
          const stateFile = path.join(profile, "malleable-sync-state.json");
          const cursor = fs.readFileString(stateFile);

          const entry = {
            url: origin + "/selective-removal",
            title: "Private visit",
            visitedAt: yield* Clock.currentTimeMillis,
          };

          const link = (title) => ({ id: title, title, url: origin + "/" + title });

          const roots = (...names) => [
            { id: "bookmark_bar", title: "Bookmarks", children: Array.map(names, link) },
          ];

          const one = yield* start(directory);
          const initial = yield* connect();
          yield* initial.welcome();
          yield* initial.send("HistorySync", { revision: 1, visits: [entry] });
          yield* initial.send("BookmarksSync", { revision: 1, roots: roots("kept", "removed-offline") });
          yield* initial.caughtUp(0);
          const manager = yield* one.cdp.send("Target.createTarget", { url: "chrome://bookmarks/" });
          const ui = yield* one.cdp.attach(manager.targetId);

          yield* until(
            "initial bookmark bar",
            one.cdp.evaluate(
              ui,
              'typeof chrome.bookmarks === "object" && chrome.bookmarks.getTree().then(([root]) => root.children[0].children.length === 2)',
            ),
          );
          const history = yield* one.cdp.send("Target.createTarget", { url: "chrome://history/" });
          const view = yield* one.cdp.attach(history.targetId);
          yield* until(
            "initial history",
            one.cdp.evaluate(
              view,
              'document.querySelector("history-app")?.queryResult_?.value?.length === 1',
            ),
          );
          yield* initial.close();
          const offline = yield* connect();
          yield* one.cdp.evaluate(
            view,
            `(async () => {
              const { BrowserProxyImpl } = await import("chrome://history/history.js");
              const row = document.querySelector("history-app").queryResult_.value[0];
              return BrowserProxyImpl.getInstance().handler.removeVisits([{
                url: row.url, timestamps: row.allTimestamps[row.url],
              }]);
            })()`,
          );
          yield* one.cdp.evaluate(
            ui,
            `(async () => {
              const [root] = await chrome.bookmarks.getTree();
              const bar = root.children[0];
              await chrome.bookmarks.remove(bar.children[1].id);
              await chrome.bookmarks.create({
                parentId: bar.id, title: "added-offline", url: ${yield* encode(origin + "/added-offline")},
              });
            })()`,
          );
          yield* offline.barrier("offline-edits");
          const pending = yield* stop(one, cursor);
          yield* check(
            "the journal stores neither the removed history URL nor bookmark data in plaintext",
            !/selective-removal|Private visit|added-offline|removed-offline/.test(pending) &&
              !Str.includes(pending, token),
          );

          const journal = yield* decode(pending);
          const sealed = journal.pendingChanges;
          assert.ok(Predicate.isString(sealed));
          assert.equal(btoa(atob(sealed)), sealed);
          assert.ok(atob(sealed).length > 28);
          const changed = (sealed[0] === "A" ? "B" : "A") + Str.slice(sealed, 1);

          for (const { reason, change, credential } of [
            { reason: "altered ciphertext", change: { pendingChanges: changed } },
            { reason: "plaintext substitution", change: { pendingChanges: { removedVisits: [entry] } } },
            { reason: "a different hub", change: { hubId: SecureRandom.uuidV4Unsafe() } },
            { reason: "a different cursor", change: { historyRev: journal.historyRev + 1 } },
            { reason: "a different key", change: {}, credential: SecureRandom.uuidV4Unsafe() },
          ]) {
            const replacement = { ...journal, ...change };
            const encoded = yield* encode(replacement);
            yield* fs.writeFileString(stateFile, encoded);
            const attempt = yield* start(directory, credential);
            const current = yield* connect();
            yield* current.send("Welcome", { hubId: replacement.hubId });
            yield* current.caughtUp(0);
            yield* current.barrier("untrusted-edits");
            const after = yield* stop(attempt, cursor).pipe(Effect.flatMap(decode));

            yield* check(
              "pending edits are ignored after " + reason,
              after.pendingChanges === undefined &&
                !Array.some(
                  current.messages,
                  (m) => Predicate.isTagged(m, "HistoryDelta") || Predicate.isTagged(m, "BookmarksSnapshot"),
                ),
            );
          }

          yield* fs.writeFileString(stateFile, pending);
          const two = yield* start(directory);
          const resumed = yield* connect();
          yield* resumed.welcome();
          yield* resumed.send("HistorySync", { revision: 2, visits: [entry] });
          yield* resumed.send("BookmarksSync", {
            revision: 2,
            roots: roots("kept", "removed-offline", "peer"),
          });
          yield* resumed.caughtUp(0);
          yield* resumed.barrier("restored");
          const tree = Effect.flatMap(fs.readFileString(path.join(profile, "Bookmarks")), decode);

          const stored = yield* until(
            "peer bookmark on disk",
            Effect.map(tree, (t) => {
              const names = Array.map(t.roots.bookmark_bar.children, (b) => b.name);

              return names.includes("peer") && names;
            }),
          );

          yield* check(
            "offline bookmark additions and removals survive restart alongside the newer peer tree",
            stored.join(",") === "kept,added-offline,peer",
            stored,
          );
          const removal = yield* resumed.received("HistoryDelta");
          assert.deepEqual(removal.visits, [{ ...entry, title: "", deleted: true }]);
          const update = yield* resumed.received("BookmarksSnapshot");
          assert.equal(update.expectedRevision, 2);
          assert.deepEqual(
            Array.map(update.roots[0].children, (b) => b.title),
            stored,
          );
          yield* resumed.send("HistoryDeltaApplied", { revision: 3 });
          yield* resumed.send("BookmarksApplied", { revision: 3 });
          yield* resumed.barrier("edits-applied");
          const saved = yield* stop(two, cursor).pipe(Effect.flatMap(decode));
          yield* check(
            "accepting the recovered deletion and bookmarks removes their private checkpoint",
            saved.historyRev === 3 && saved.bookmarksRev === 3 && saved.pendingChanges === undefined,
          );

          const third = yield* start(directory);
          const another = yield* connect();
          yield* another.send("Welcome", { hubId: SecureRandom.uuidV4Unsafe() });
          yield* another.send("BookmarksSync", { revision: 1, roots: roots("kept", "new-host") });
          yield* another.caughtUp(0);
          const union = yield* another.received("BookmarksSnapshot");
          const names = Array.map(union.roots[0].children, (b) => b.title);

          yield* check(
            "the first sync unites two populated bookmark bars without duplicating a shared entry",
            union.expectedRevision === 1 && Array.join(names, ",") === "kept,added-offline,peer,new-host",
            names,
          );
          yield* another.send("BookmarksApplied", { revision: 2 });
          yield* stop(third, cursor);
        });

      yield* verifyPendingEdits();
      yield* verifyHistoryBatches(fixture);
    });

  yield* verifyRestarts();
});

runHarness(program);

import { SqliteClient } from "@effect/sql-sqlite-node";
import { Array, Clock, Context, Effect, Layer, Predicate, String as Str } from "effect";
import { SecureRandom } from "effect/crypto";
import assert from "node:assert/strict";
import { decode, encode, listenLocal } from "./harness.mjs";
import { html } from "./shell-fixture.mjs";

/** @typedef {Effect.Success<typeof import("./sync-fixture.mjs").syncFixture>} Fixture */
/** @typedef {Effect.Success<ReturnType<Fixture["start"]>>} Client */
/** @typedef {Effect.Success<ReturnType<Fixture["connect"]>>} Channel */

/** @param {Client} client @param {string} origin */
const localTab = (client, origin) =>
  Effect.gen(function* () {
    const { targetId } = yield* client.cdp.send("Target.createTarget", { url: origin + "/storage" });
    const tab = yield* client.cdp.attach(targetId);
    const evaluate = (expr) => client.cdp.evaluate(tab, expr);

    return { tab, evaluate, close: client.cdp.send("Target.closeTarget", { targetId }) };
  });

/** @param {Fixture} fixture @param {"original" | "accepted" | "rejected" | "reordered"} scenario */
export const verifyBookmarkReplay = (fixture, scenario = "original") =>
  Effect.gen(function* () {
    const { start, stop, connect, check, until, origin, profile } = fixture;
    const { directory, cursor } = yield* profile("bookmark-replay-" + scenario);
    const one = yield* start(directory);
    const hub = yield* connect();
    yield* hub.welcome();
    const reordered = scenario === "reordered";
    const a = { id: "a", title: "A", url: origin + "/a" };
    const b = { id: "b", title: "B", url: origin + "/b" };
    yield* hub.send("BookmarksSync", {
      revision: 1,
      roots: [{ id: "bookmark_bar", title: "Bookmarks", children: reordered ? [a, b] : [a] }],
    });
    yield* hub.caughtUp(0);
    const { targetId } = yield* one.cdp.send("Target.createTarget", { url: "chrome://bookmarks/" });
    const tab = yield* one.cdp.attach(targetId);
    const bar = "chrome.bookmarks.getTree().then(([root]) => root.children[0])";
    yield* until(
      "synced bookmark",
      one.cdp.evaluate(
        tab,
        'typeof chrome.bookmarks === "object" && ' + bar + '.then(b => b.children[0]?.title === "A")',
      ),
    );

    const added = yield* one.cdp.evaluate(
      tab,
      reordered
        ? bar + ".then(b => chrome.bookmarks.move(b.children[1].id, {index:0}))"
        : bar +
            '.then(b => chrome.bookmarks.create({parentId:b.id,title:"B",url:' +
            (yield* encode(origin + "/undo")) +
            "}))",
    );

    const sent = yield* hub.received("BookmarksSnapshot");
    assert.equal(sent.expectedRevision, 1);
    assert.deepEqual(
      Array.map(sent.roots[0].children, (entry) => entry.title),
      reordered ? ["B", "A"] : ["A", "B"],
    );
    yield* hub.close();
    const offline = yield* connect();
    yield* one.cdp.evaluate(
      tab,
      reordered
        ? bar + ".then(b => chrome.bookmarks.move(b.children[1].id, {index:0}))"
        : "chrome.bookmarks.remove(" + (yield* encode(added.id)) + ")",
    );
    yield* offline.barrier("undo");
    const saved = yield* stop(one, cursor);
    assert.ok(!Str.includes(saved, "/undo"));
    const two = yield* start(directory);
    const retry = yield* connect();
    const original = scenario === "original";
    const revision = original || reordered ? 2 : 3;

    if (original) {
      yield* retry.welcome();
    } else {
      yield* retry.send("Welcome", {
        hubId: fixture.hubId,
        historyClearCutoff: true,
        acceptedBookmarksRev: scenario === "rejected" ? 0 : 2,
      });

      if (!reordered) {
        sent.roots[0].children.push({ id: "c", title: "C", url: origin + "/peer" });
      }
    }

    yield* retry.send("BookmarksSync", { revision, roots: sent.roots });
    yield* retry.caughtUp(0);
    yield* retry.barrier("replayed");
    const ui = yield* two.cdp.send("Target.createTarget", { url: "chrome://bookmarks/" });
    const restored = yield* two.cdp.attach(ui.targetId);
    yield* until(
      "restored bookmark bar",
      two.cdp.evaluate(
        restored,
        'typeof chrome.bookmarks === "object" && ' + bar + ".then(b => !!b.children.length)",
      ),
    );
    const titles = yield* two.cdp.evaluate(restored, bar + ".then(b => b.children.map(n => n.title))");

    const expected = {
      original: ["A"],
      reordered: ["A", "B"],
      accepted: ["A", "C"],
      rejected: ["A", "B", "C"],
    }[scenario];

    yield* check(
      "bookmark undo after restart with " + scenario + " submission",
      Array.join(titles, ",") === Array.join(expected, ","),
      titles,
    );

    if (scenario === "rejected") {
      // B came from a peer. An undo of our unaccepted B cannot delete theirs.
      const state = yield* stop(two, cursor).pipe(Effect.flatMap(decode));
      assert.equal(state.bookmarksRev, revision);
      assert.equal(state.pendingChanges, undefined);

      return;
    }

    const delta = yield* retry.received("BookmarksSnapshot");
    assert.equal(delta.expectedRevision, revision);
    assert.deepEqual(
      Array.map(delta.roots[0].children, (entry) => entry.title),
      expected,
    );
    yield* retry.send("BookmarksApplied", { revision: revision + 1 });
    yield* retry.barrier("accepted-undo");
    const state = yield* stop(two, cursor).pipe(Effect.flatMap(decode));
    assert.equal(state.bookmarksRev, revision + 1);
    assert.equal(state.pendingChanges, undefined);
    assert.equal(retry.hello.recover, true);
  });

/** @param {Fixture} fixture */
export const verifyLiveClose = (fixture) =>
  Effect.gen(function* () {
    const { start, stop, connect, check, until, origin, contextId, profile } = fixture;
    const { directory, cursor } = yield* profile("storage-live-close");
    const one = yield* start(directory);
    const hub = yield* connect();
    yield* hub.welcome();
    yield* hub.caughtUp(0);
    const page = yield* localTab(one, origin);
    yield* hub.originMessage("AcquireOriginLease");
    yield* hub.grant({ origin, revision: 1, items: { draft: "0" } });
    yield* until("initial draft", page.evaluate('localStorage.draft === "0"'));
    yield* page.evaluate('localStorage.draft = "1"');
    const live = yield* hub.originMessage("PushOriginStorage");
    assert.equal(live.items.draft, "1");
    yield* page.evaluate('localStorage.draft = "2"');
    yield* page.close;
    yield* hub.barrier("closed-during-push");
    yield* Effect.sleep("200 millis");
    const writes = Array.filter(hub.messages, Predicate.isTagged("PushOriginStorage"));
    yield* check("a close waits for the live write to settle", writes.length === 1, writes.length);
    yield* hub.close();
    const offline = yield* connect();
    yield* offline.barrier("checkpoint");
    yield* stop(one, cursor);
    const two = yield* start(directory);
    const resumed = yield* connect();
    const replay = { origin, revision: 2, items: live.items };
    yield* resumed.welcome();
    yield* resumed.send("StorageSync", { ...replay, deviceId: "store", contextId });
    yield* resumed.caughtUp(0, 2);
    yield* resumed.originMessage("AcquireOriginLease");
    yield* resumed.grant(replay);
    const final = yield* resumed.originMessage("PushOriginStorage");
    assert.deepEqual(final.items, { draft: "2" });
    yield* resumed.originMessage("ReleaseOriginLease");
    yield* resumed.send("OriginStoragePushed", { contextId, origin, revision: 3 });
    yield* resumed.barrier("saved");
    yield* check(
      "the final edit survives a restart after losing the live save reply",
      final.requestId === null,
    );

    const open = yield* localTab(two, origin);
    yield* resumed.originMessage("AcquireOriginLease");
    yield* resumed.grant({ origin, revision: 3, items: final.items });
    yield* until("latest draft", open.evaluate('localStorage.draft === "2"'));
    yield* open.evaluate('localStorage.draft = "3"');
    const ordinary = yield* resumed.originMessage("PushOriginStorage");
    yield* resumed.send("FlushOriginRequest", { contextId, origin, requestId: "pending-handoff" });
    yield* resumed.barrier("flush-requested");
    yield* resumed.send("OriginStoragePushed", { contextId, origin, revision: 4 });
    const handoff = yield* resumed.originMessage("PushOriginStorage");
    yield* check(
      "only the requested storage flush identifies the handoff",
      live.requestId === null &&
        ordinary.requestId === null &&
        handoff.requestId === "pending-handoff" &&
        handoff.items.draft === "3",
    );
    yield* resumed.send("OriginStoragePushed", { contextId, origin, revision: 5 });
    const beforeReopen = resumed.messages.length;
    yield* open.evaluate('localStorage.draft = "4"');
    const inFlight = yield* resumed.originMessage("PushOriginStorage");
    assert.equal(inFlight.items.draft, "4");
    yield* open.evaluate('localStorage.draft = "5"');
    yield* open.close;
    yield* resumed.barrier("closed-before-reopen");
    const reopened = yield* localTab(two, origin);
    yield* until("reopened draft", reopened.evaluate('localStorage.draft === "5"'));
    yield* resumed.send("OriginStoragePushed", { contextId, origin, revision: 6 });
    const reopenedPush = yield* resumed.originMessage("PushOriginStorage");
    yield* check(
      "a reopened tab publishes the last edit without another change or lease grant",
      reopenedPush.items.draft === "5" &&
        !Array.some(Array.drop(resumed.messages, beforeReopen), Predicate.isTagged("ReleaseOriginLease")),
      reopenedPush,
    );
    yield* resumed.send("OriginStoragePushed", { contextId, origin, revision: 7 });
    yield* reopened.close;
    yield* resumed.originMessage("ReleaseOriginLease");

    const redirect = html(
      `<!doctype html><script>localStorage.step = "saved"; location.replace("about:blank")</script>`,
    );

    const site = yield* redirect.pipe(Effect.succeed, listenLocal);
    const { targetId } = yield* two.cdp.send("Target.createTarget", { url: site + "/redirect" });
    const matches = (message) => message.origin === site;
    yield* resumed.received("AcquireOriginLease", matches);
    yield* until(
      "redirect completed before the grant",
      Effect.map(two.cdp.targets(), (tabs) =>
        Array.some(tabs, (tab) => tab.targetId === targetId && tab.url === "about:blank"),
      ),
    );
    yield* resumed.send("OriginLeaseGranted", { contextId, origin: site });
    const redirected = yield* resumed.received("PushOriginStorage", matches);
    yield* check(
      "a page that immediately redirects still syncs its last edit",
      redirected.items.step === "saved",
    );
    yield* resumed.received("ReleaseOriginLease", matches);
    yield* resumed.send("OriginStoragePushed", { contextId, origin: site, revision: 8 });
    yield* resumed.barrier("redirect-saved");
    yield* stop(two, cursor);
  });

/** @param {Fixture} fixture */
export const verifyOriginRecovery = (fixture) =>
  Effect.gen(function* () {
    const { start, stop, connect, check, until, origin, contextId, profile } = fixture;
    const { directory, cursor } = yield* profile("origin-replay");

    /** @param {Client} client */
    const open = (client) =>
      Effect.gen(function* () {
        const page = yield* localTab(client, origin);
        yield* until("storage document", page.evaluate('document.title === "Sync fixture"'));

        return page;
      });

    /** @param {Channel} socket @param {number} revision */
    const accepted = (socket, revision) =>
      socket.send("OriginStoragePushed", { contextId, origin, revision });

    /** @param {Channel} socket */
    const closeLease = (socket) =>
      Effect.gen(function* () {
        yield* socket.originMessage("ReleaseOriginLease");
        yield* socket.send("OriginLeaseReleased", { contextId, origin });
        yield* socket.barrier("close");
      });

    const original = { edited: "base", removed: "base", remoteDelete: "base", peer: "base" };
    const one = yield* start(directory);
    const first = yield* connect();
    yield* first.welcome();
    yield* first.caughtUp(0);
    const page = yield* open(one);
    yield* first.originMessage("AcquireOriginLease");
    yield* first.grant({ origin, revision: 1, items: original });
    yield* until("hydrated", page.evaluate('localStorage.peer === "base"'));
    yield* page.close;
    yield* closeLease(first);
    const clean = yield* stop(one, cursor);
    assert.equal((yield* decode(clean)).pendingStorage, undefined);
    assert.ok(!Str.includes(clean, "remoteDelete"));

    const two = yield* start(directory);
    const second = yield* connect();
    const local = yield* open(two);
    const initial = yield* local.evaluate("({...localStorage})");
    assert.deepEqual(initial, original);
    yield* local.evaluate('localStorage.edited = "first"; localStorage.removeItem("removed")');
    const peer = { origin, revision: 2, items: { edited: "base", removed: "base", peer: "next" } };
    yield* second.welcome();
    yield* second.send("StorageSync", { contextId, deviceId: "peer", ...peer });
    yield* second.caughtUp(0, 2);
    yield* second.originMessage("AcquireOriginLease");
    yield* second.grant(peer);
    yield* until("peer edit after restart", local.evaluate('localStorage.peer === "next"'));
    const observed = yield* local.evaluate("({...localStorage})");
    yield* check(
      "an idle origin retains its merge base across a clean restart",
      observed.edited === "first" && observed.removed === undefined && observed.remoteDelete === undefined,
      observed,
    );
    const sent = yield* second.originMessage("PushOriginStorage");
    assert.deepEqual(sent.items, { edited: "first", peer: "next" });
    yield* second.close();
    const offline = yield* connect();
    yield* local.evaluate('localStorage.edited = "second"; localStorage.removeItem("peer")');
    yield* offline.barrier("offline-edits");
    const pending = yield* stop(two, cursor);
    assert.ok(!Str.includes(pending, "second"));
    const three = yield* start(directory);
    const third = yield* connect();
    const replay = { origin, revision: 3, items: sent.items };
    yield* third.welcome();
    yield* third.send("StorageSync", { contextId, deviceId: "store", ...replay });
    yield* third.caughtUp(0, 3);
    yield* third.originMessage("AcquireOriginLease");
    yield* third.grant(replay);
    const latest = yield* third.originMessage("PushOriginStorage");
    assert.deepEqual(latest.items, { edited: "second" });
    yield* accepted(third, 4);
    yield* closeLease(third);
    yield* check(
      "a committed storage push with a lost reply cannot overwrite later offline edits",
      latest.items.edited === "second",
    );

    const live = yield* open(three);
    yield* third.originMessage("AcquireOriginLease");
    yield* third.grant({ origin, revision: 4, items: latest.items });
    yield* third.send("OriginLeaseRevoked", { contextId, origin, deviceId: "peer" });
    yield* third.barrier("no-lease");
    yield* live.evaluate("for(let i=0;i<5000;i++)localStorage.burst=String(i)");
    yield* third.originMessage("AcquireOriginLease");
    yield* third.grant({ origin, revision: 5, items: { ...latest.items, retained: "new" } });
    const burst = yield* third.originMessage("PushOriginStorage");
    assert.deepEqual(burst.items, { edited: "second", retained: "new", burst: "4999" });
    yield* accepted(third, 6);
    yield* third.barrier("burst-stored");
    yield* live.evaluate("localStorage.clear()");
    const cleared = yield* third.originMessage("PushOriginStorage");
    assert.deepEqual(cleared.items, {});
    yield* accepted(third, 7);
    yield* third.barrier("clear-stored");
    yield* live.close;
    yield* closeLease(third);
    yield* check(
      "live writes reacquire the lease, coalesce and clear without a duplicate close push",
      Array.filter(third.messages, Predicate.isTagged("PushOriginStorage")).length === 3,
    );
    const saved = yield* stop(three, cursor).pipe(Effect.flatMap(decode));
    assert.equal(saved.pendingStorage, undefined);
    assert.equal(saved.storage.default[origin], 7);

    // This time the hub never accepted the lost message. A later peer can
    // independently write the same value after the grant settled the loss.
    const four = yield* start(directory);
    const fourth = yield* connect();
    yield* fourth.welcome();
    yield* fourth.caughtUp(0, 7);
    const reopened = yield* open(four);
    yield* fourth.originMessage("AcquireOriginLease");
    yield* fourth.grant({ origin, revision: 7, items: {} });
    yield* reopened.evaluate('localStorage.choice = "blue"');
    const lost = yield* fourth.originMessage("PushOriginStorage");
    assert.deepEqual(lost.items, { choice: "blue" });
    yield* fourth.close();
    const last = yield* connect();
    yield* reopened.evaluate('localStorage.removeItem("choice")');
    yield* last.welcome();
    yield* last.caughtUp(0, 7);
    yield* last.originMessage("AcquireOriginLease");
    yield* last.grant({ origin, revision: 7, items: {} });
    yield* last.send("OriginLeaseRevoked", { contextId, origin, deviceId: "peer" });
    yield* last.send("StorageSync", {
      contextId,
      deviceId: "peer",
      origin,
      revision: 8,
      items: { choice: "blue", marker: "applied" },
    });
    yield* until("later peer snapshot", reopened.evaluate('localStorage.marker === "applied"'));
    const result = yield* reopened.evaluate("({...localStorage})");
    yield* check(
      "an uncommitted push no longer masks subsequent peer writes",
      result.choice === "blue",
      result,
    );
    yield* stop(four, cursor);
  });

/** @param {Fixture} fixture */
export const verifyQuotaRecovery = (fixture) =>
  Effect.gen(function* () {
    const { start, stop, connect, check, until, origin, contextId, profile } = fixture;
    const { directory, cursor } = yield* profile("quota-recovery");
    const one = yield* start(directory);
    const first = yield* connect();
    const page = yield* localTab(one, origin);
    yield* until("quota document", page.evaluate('document.title === "Sync fixture"'));
    const bytes = 3 * 1024 * 1024;
    yield* page.evaluate('localStorage.setItem("local", "x".repeat(3 * 1024 * 1024))');
    yield* first.welcome();
    yield* first.caughtUp(0);
    yield* first.originMessage("AcquireOriginLease");
    yield* first.grant({ origin, revision: 1, items: { peer: Str.repeat("y", bytes) } });
    yield* first.barrier("large-grant");
    yield* page.close;
    yield* first.originMessage("ReleaseOriginLease");
    const state = yield* stop(one, cursor).pipe(Effect.flatMap(decode));
    yield* check(
      "a merge exceeding the site quota releases its lease but retains the unfinished close",
      state.pendingStorage?.default?.[origin] !== undefined &&
        !Array.some(first.messages, Predicate.isTagged("PushOriginStorage")),
    );
    const two = yield* start(directory);
    const second = yield* connect();
    yield* second.welcome();
    yield* second.caughtUp(0);
    yield* second.originMessage("AcquireOriginLease");
    yield* second.grant({ origin, revision: 2, items: { peer: "smaller" } });
    const recovered = yield* second.originMessage("PushOriginStorage");
    yield* check(
      "a smaller peer snapshot recovers both additions without reopening the page",
      recovered.items.local?.length === bytes && recovered.items.peer === "smaller",
    );
    yield* second.originMessage("ReleaseOriginLease");
    yield* second.send("OriginStoragePushed", { contextId, origin, revision: 3 });
    yield* second.barrier("merged");
    assert.equal((yield* stop(two, cursor).pipe(Effect.flatMap(decode))).pendingStorage, undefined);
  });

/** @param {Fixture} fixture */
export const verifyInterruptedClose = (fixture) =>
  Effect.gen(function* () {
    const { start, stop, connect, check, until, origin, contextId, profile, writeDatabase, pauseUpload } =
      fixture;

    const { directory, cursor } = yield* profile("interrupted-close");
    const client = yield* start(directory);
    const hub = yield* connect();
    yield* hub.welcome();
    yield* hub.caughtUp(0);
    const page = yield* localTab(client, origin);
    yield* hub.originMessage("AcquireOriginLease");
    yield* hub.grant({ origin, revision: 1, items: { peer: "before" } });
    yield* until("before handoff", page.evaluate('localStorage.peer === "before"'));
    const paused = yield* pauseUpload;
    yield* writeDatabase(page.tab, "handoff", client.cdp);
    yield* page.evaluate('localStorage.local = "last edit"');
    yield* page.close;
    yield* paused.started;
    yield* hub.send("OriginLeaseRevoked", { contextId, origin, deviceId: "peer" });
    yield* hub.barrier("handoff-timeout");
    yield* paused.resume;
    yield* hub.originMessage("AcquireOriginLease");
    yield* check(
      "the old holder publishes neither snapshot before the fresh grant",
      !Array.some(
        hub.messages,
        (m) => Predicate.isTagged(m, "IndexedDbPut") || Predicate.isTagged(m, "PushOriginStorage"),
      ),
    );
    yield* hub.grant({ origin, revision: 2, items: { peer: "after" } });
    yield* hub.originMessage("IndexedDbPut");
    yield* hub.send("IndexedDbApplied", { contextId, origin, revision: 1 });
    const saved = yield* hub.originMessage("PushOriginStorage");
    yield* check(
      "a timed-out handoff retries the unfinished close against a fresh grant",
      saved.items.peer === "after" && saved.items.local === "last edit",
      saved.items,
    );
    yield* hub.originMessage("ReleaseOriginLease");
    yield* hub.send("OriginStoragePushed", { contextId, origin, revision: 3 });
    yield* hub.barrier("accepted");
    assert.equal((yield* stop(client, cursor).pipe(Effect.flatMap(decode))).pendingStorage, undefined);
  });

/** @param {Fixture} fixture */
export const verifyHistoryBatches = (fixture) =>
  Effect.gen(function* () {
    const { start, stop, connect, check, until, origin, profile, path } = fixture;
    const { directory, cursor } = yield* profile("history-batches");
    const client = yield* start(directory);
    const connection = client.cdp;

    /** @param {Channel} channel @param {string} route */
    const localVisit = (channel, route) =>
      Effect.gen(function* () {
        const url = origin + route;
        const page = yield* connection.send("Target.createTarget", { url });
        const session = yield* connection.attach(page.targetId);
        yield* until("local visit", connection.evaluate(session, 'document.title === "Sync fixture"'));
        yield* connection.send("Target.closeTarget", { targetId: page.targetId });

        const delta = yield* channel.received("HistoryDelta", (m) =>
          Array.some(m.visits, (v) => v.url === url),
        );

        assert.equal(delta.visits.length, 1);

        return delta.visits[0];
      });

    const first = yield* connect();
    yield* first.welcome();
    yield* first.send("HistorySync", { revision: 1, visits: [] });
    yield* first.caughtUp(0);
    const local = yield* localVisit(first, "/local#anchor");
    yield* first.close();
    const interrupted = yield* connect();
    yield* interrupted.welcome();

    const entry = (name) => ({
      url: origin + "/" + name,
      title: name,
      visitedAt: local.visitedAt - 10,
    });

    const part = (batchRevision, ...visits) => ({ revision: 0, batchRevision, visits });
    yield* interrupted.send("HistorySync", part(2, entry("interrupted")));
    yield* interrupted.barrier("first-part");
    yield* interrupted.close();

    const next = yield* connect();
    yield* check("an interrupted history batch keeps the previous cursor", next.hello.historyRev === 1);
    yield* next.welcome();
    const a = entry("a");
    const b = entry("b");
    const c = entry("c");
    yield* next.send("HistorySync", part(2, a));
    yield* next.send("HistorySync", part(2, b));
    yield* next.barrier("incomplete-replay");
    const history = yield* connection.send("Target.createTarget", { url: "chrome://history/" });
    const view = yield* connection.attach(history.targetId);
    yield* until(
      "history app",
      connection.evaluate(view, '!!document.querySelector("history-app")?.queryResult_?.info'),
    );

    const visible = connection.evaluate(
      view,
      `(async () => {
      const { BrowserProxyImpl } = await import("chrome://history/history.js");
      const { results } = await BrowserProxyImpl.getInstance().handler.queryHistory("", 20, null, true, true);
      return results.value.flatMap(row => Object.keys(row.allTimestamps));
    })()`,
    );

    const partial = yield* visible;
    yield* check(
      "no history changes before the final page",
      partial.length === 1 && partial[0] === local.url,
      partial,
    );

    // The hub strips fragments. It accepted the local visit but its
    // acknowledgement was lost, and the title has since been enriched.
    const echo = { ...local, url: origin + "/local", title: "Peer title" };
    yield* next.send("HistorySync", { revision: 2, visits: [c, echo] });
    yield* next.caughtUp(0);
    yield* next.received("HistoryDelta");
    yield* next.send("HistoryDeltaApplied", { revision: 2 });
    yield* next.send("HistorySync", part(2, entry("stale-first")));
    yield* next.send("HistorySync", { revision: 2, visits: [entry("stale-last")] });
    yield* next.barrier("complete-replay");
    const complete = yield* visible;
    const expected = [local.url, a.url, b.url, c.url];
    yield* check(
      "replayed history includes every page and excludes interrupted, stale and duplicate visits",
      complete.length === expected.length && Array.every(expected, (url) => Array.contains(complete, url)),
      complete,
    );

    const removed = (visit) => ({ ...visit, title: "", deleted: true });
    const changed = (fields) => next.send("HistoryChanged", { deviceId: "peer", ...fields });
    yield* changed(part(3, removed(a), removed(b)));
    yield* next.barrier("partial-clear");
    const beforeClear = yield* visible;
    assert.deepEqual(beforeClear, complete);
    yield* changed({ revision: 3, visits: [removed(c)] });
    yield* next.barrier("complete-clear");
    const afterClear = yield* visible;
    yield* check(
      "a live multipart clear removes all its visits together",
      afterClear.length === 1 && afterClear[0] === local.url,
      afterClear,
    );

    const plain = yield* localVisit(next, "/plain");
    yield* changed({ revision: 4, visits: [{ ...plain, title: "Updated title" }] });
    yield* next.send("HistoryDeltaApplied", { revision: 4 });
    const tied = yield* localVisit(next, "/tied#anchor");
    const normalized = { ...tied, url: origin + "/tied" };
    yield* changed({ revision: 5, visits: [removed(normalized)] });
    yield* next.send("HistoryDeltaApplied", { revision: 5 });
    const later = { ...normalized, title: "Revisit", visitedAt: yield* Clock.currentTimeMillis };
    assert.ok(later.visitedAt > tied.visitedAt);
    const internal = { ...later, url: "https://office-intranet/handbook", title: "Handbook" };
    yield* changed({ revision: 6, visits: [later, internal] });
    yield* changed(part(7, entry("old-hub")));
    yield* next.send("Welcome", { hubId: SecureRandom.uuidV4Unsafe(), historyClearCutoff: true });
    const marker = entry("new-hub");
    // A previous process or hub may have committed these visits before
    // recording its cursor. They are no longer in the pending local edits.
    yield* next.send("HistorySync", { revision: 7, visits: [marker, later, internal] });
    yield* next.barrier("new-hub-final");
    const final = yield* stop(client, cursor).pipe(Effect.flatMap(decode));
    assert.equal(final.historyRev, 7);

    // The History UI groups identical timestamps. Count actual visits
    // in the closed synthetic profile to catch otherwise invisible echoes.
    const services = yield* Layer.build(
      SqliteClient.layer({
        filename: path.join(directory, "profile/Default/History"),
        readonly: true,
        disableWAL: true,
      }),
    );

    const sql = Context.get(services, SqliteClient.SqliteClient);

    const rows = yield* sql`SELECT u.url, u.title, count(*) AS visits FROM visits v
    JOIN urls u ON u.id = v.url WHERE u.url LIKE ${origin + "/%"} GROUP BY u.url`;

    const intranet = yield* sql`SELECT typed_count, visit_count FROM urls WHERE url = ${internal.url}`;
    yield* check(
      "replayed intranet links are recorded once and never promoted to locally typed visits",
      intranet.length === 1 && intranet[0].typed_count === 0 && intranet[0].visit_count === 1,
      intranet,
    );

    const once = (url, title) =>
      Array.some(rows, (row) => row.url === url && row.title === title && row.visits === 1);

    yield* check(
      "matched local visits gain titles without adding a second visit or losing the fragment",
      once(local.url, echo.title) && once(plain.url, "Updated title"),
      rows,
    );
    yield* check(
      "a tied deletion wins, a later visit survives, and the old hub's incomplete page is discarded",
      rows.length === 4 && once(later.url, later.title) && once(marker.url, marker.title),
      rows,
    );
  });

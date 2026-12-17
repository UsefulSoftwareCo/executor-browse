import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../extension/health.js", import.meta.url), "utf8");
const badge = vm.runInNewContext(source + "\ntoolbarHealth");
const snapshot = (...connections) => ({
  lastSyncAt: Date.now(),
  summary: { p2p: { peers: connections.map((connected) => ({ connected })) } },
});

test("toolbar distinguishes healthy, partial, offline and unpaired devices", () => {
  const healthy = snapshot(true);
  healthy.summary.p2p.peers.push({ revoked: true, connected: false });
  assert.equal(badge(healthy).text, "✓");
  assert.equal(badge(healthy).title, "Executor Browse · Up to date");
  assert.equal(badge(snapshot(false, true)).text, "!");
  assert.match(badge(snapshot(false, true)).title, /Some devices/);
  assert.equal(badge(snapshot(false)).text, "×");
  assert.match(badge({}).title, /this computer/);
  assert.equal(badge(snapshot()).text, "+");
  assert.notEqual(badge(snapshot(true, false)).color, badge(snapshot(false)).color);
});

test("only recent, successful sync shows a check", () => {
  const recent = snapshot(true);
  assert.equal(badge({ ...recent, paused: true }).text, "Ⅱ");
  assert.equal(badge({ ...recent, busy: true }).text, "…");
  assert.equal(badge({ ...recent, lastSyncAt: 0 }).text, "…");
  assert.equal(badge({ ...recent, lastSyncAt: Date.now() - 200000 }).text, "!");
  const failure = badge({ ...recent, error: "private details" });
  assert.equal(failure.text, "!");
  assert.doesNotMatch(failure.title, /private/);
});

test("pending reloads keep their count without masking an outage", () => {
  const pending = { pendingReloadOrigins: ["private.example", "other.example"] };
  const healthy = badge({ ...snapshot(true), ...pending });
  assert.equal(healthy.text, "2");
  assert.doesNotMatch(healthy.title, /example/);
  const offline = badge({ ...snapshot(false), ...pending });
  assert.equal(offline.text, "×");
  assert.match(offline.title, /2 sites need a reload/);
  assert.equal(badge({ ...snapshot(true), pendingReloadOrigins: Array(102) }).text, "99+");
});

test("unlinked profiles are off and failures stay visible without exposing details", () => {
  assert.match(badge({ consented: false, paused: true }).title, /Sync off/);
  assert.equal(badge({ error: "quota" }).text, "!");
  assert.doesNotMatch(badge({ error: "quota" }).title, /quota/);
});

test("site warnings are amber without obscuring global failures or revealing site data", () => {
  const state = { ...snapshot(true), captureWarnings: [{ origin: "https://private.example" }] };
  assert.equal(badge(state).color, "#A85B00");
  assert.equal(badge(state).text, "!");
  assert.doesNotMatch(badge(state).title, /private/);
  assert.equal(badge({ ...state, error: "failure" }).color, "#C03647");
  assert.equal(badge({ ...state, paused: true }).text, "Ⅱ");
});

test("site warnings never hide offline, waiting, partial or recovery states", () => {
  const warnings = { captureWarnings: [{ origin: "https://private.example" }] };
  assert.equal(badge({ ...warnings }).text, "×");
  assert.match(badge({ ...warnings }).title, /this computer/);
  assert.equal(badge({ ...snapshot(false), ...warnings }).text, "×");
  assert.match(badge({ ...snapshot(false), ...warnings }).title, /No other device/);
  assert.match(badge({ ...snapshot(false, true), ...warnings }).title, /Some devices/);
  assert.equal(badge({ ...snapshot(true), ...warnings, error: "Restore interrupted." }).color, "#C03647");
  assert.match(badge({ ...snapshot(), ...warnings }).title, /needs attention/);
});

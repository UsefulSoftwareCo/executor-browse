import { expect, it } from "@effect/vitest";
import { Shell } from "@squishy/shell";
import { Effect, Layer } from "effect";
import { TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { SettingsPage } from "../src/settings-page.ts";
import { recordingBridge } from "./support.ts";

const layer = Layer.mergeAll(Shell.layer, TestGlobalEvents.layer, TestHtmlHost.layer()).pipe(
  Layer.provideMerge(TestHost.layer()),
);

const request = {
  requestId: "abc123-rest",
  clientName: "Editor",
  requestedAt: 1,
  redirectUri: "http://localhost:9876/callback",
};

const text = (name: string) => Locator.text(name, { exact: true });

const mount = (vaultIds?: readonly string[], external = false) =>
  Effect.gen(function* () {
    const bridge = recordingBridge({
      "vaults.list": () => ({
        vaults: [
          { vaultId: "work", name: "Studio", color: "#123456" },
          { vaultId: "home", name: "Personal", color: "#654321" },
        ],
      }),
      "agentAccess.listClients": () => ({
        clients: [],
        pending: [vaultIds === undefined ? request : { ...request, vaultIds }],
      }),
      "agentAccess.approveRequest": () => ({ ok: true, clientId: "client" }),
      "agentAccess.denyRequest": () => ({ ok: true }),
    });
    yield* bridge.install;
    const page = yield* TestHost.mount(SettingsPage, external ? { reviewRequestId: request.requestId } : {});
    yield* TestHost.settle;
    const click = (name: string) =>
      Effect.sync(() => Locator.fire(page.get(text(name)), "click", { pointerType: "mouse" })).pipe(
        Effect.andThen(TestHost.settle),
      );
    const decisions = () => bridge.calls.filter((call) => call.method.endsWith("Request"));
    const review = () => Locator.textOf(page.get(Locator.className("consent")));

    return { page, click, decisions, review };
  });

it.effect("a scoped request shows the same Identity and request details before and during review", () =>
  Effect.gen(function* () {
    const { page, click, decisions, review } = yield* mount(["work"]);
    const pending = Locator.textOf(page.get(Locator.className("request")));
    expect(page.all(text("Approve"))).toHaveLength(0);
    yield* click("Review request");
    expect(decisions()).toEqual([]);
    for (const content of [pending, review()]) {
      expect(content).toContain("Only this Identity");
      expect(content).toContain("Studio");
      expect(content).toContain("work");
      expect(content).not.toContain("Personal");
      expect(content).not.toContain("Full browser access");
      expect(content).not.toContain("future Identities");
      expect(content).toContain("abc123");
      expect(content).toContain(request.clientName);
      expect(content).toContain(request.redirectUri);
    }
    expect(review()).toContain("read and control tabs");
    expect(review()).toContain("signed-in accounts");
    expect(review()).toContain("until you revoke");
    expect(review()).toContain("Settings → Access & tokens → Manage");
    yield* click("Approve");
    expect(decisions()).toEqual([
      { method: "agentAccess.approveRequest", params: { requestId: request.requestId } },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("external review lists every requested ID even when a display name is unavailable", () =>
  Effect.gen(function* () {
    const { review, click, decisions } = yield* mount(["work", "remote-3", "home"], true);
    for (const value of ["Only these Identities", "Studio", "work", "remote-3", "Personal", "home"]) {
      expect(review()).toContain(value);
    }
    expect(review()).not.toContain("future Identities");
    yield* click("Deny");
    expect(decisions()).toEqual([
      { method: "agentAccess.denyRequest", params: { requestId: request.requestId } },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("wildcard requests disclose future Identities and administrative control", () =>
  Effect.gen(function* () {
    const { page, click, review } = yield* mount(["*"]);
    const pending = Locator.textOf(page.get(Locator.className("request")));
    yield* click("Review request");
    for (const content of [pending, review()]) {
      expect(content).toContain("All current and future Identities");
      expect(content).toContain("create and delete Identities");
    }
    expect(review()).toContain("limited request");
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { ids: undefined },
  { ids: [] },
  { ids: ["work", ""] },
  { ids: ["work", "bad id"] },
  { ids: ["work", "*"] },
])(
  "unverified scope %j warns without implying a narrower grant",
  ({ ids }) =>
    Effect.gen(function* () {
      const { page, click, decisions, review } = yield* mount(ids);
      const pending = Locator.textOf(page.get(Locator.className("request")));
      yield* click("Review request");
      for (const content of [pending, review()]) {
        expect(content).toContain("Identity scope unknown");
        expect(content).toContain("Full browser access is possible");
        expect(content).not.toContain("Studio");
      }
      expect(decisions()).toEqual([]);
      yield* click("Deny");
      expect(decisions()).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
);

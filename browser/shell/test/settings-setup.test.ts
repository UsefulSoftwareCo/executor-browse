import { expect, it } from "@effect/vitest";
import { Array, Effect, Layer, String as Str } from "effect";
import { TestClock } from "effect/testing";
import { HtmlLocator, TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { Shell } from "@squishy/shell";
import { encodeQR } from "qr";
import { vi } from "vitest";
import { SettingsPage } from "../src/settings-page.ts";
import { recordingBridge } from "./support.ts";

const layer = Layer.mergeAll(Shell.layer, TestGlobalEvents.layer, TestHtmlHost.layer()).pipe(
  Layer.provideMerge(TestHost.layer()),
);

const label = (name: string) => Locator.attr("aria-label", name);

const text = (name: string) => Locator.text(name, { exact: true });

const settings = (initialSection: "agents" | "sync" | "identities") => Effect.gen(function* () {
  const page = yield* TestHost.mount(SettingsPage, { initialSection });
  yield* TestHost.settle;

  const click = (selector: Locator.Locator) =>
    Effect.sync(() => Locator.fire(page.get(selector), "click", { pointerType: "mouse" })).pipe(
      Effect.andThen(TestHost.settle),
    );

  const enter = (name: string, value: string) =>
    Effect.sync(() => Locator.fire(page.get(label(name)), "input", { value })).pipe(
      Effect.andThen(TestHost.settle),
    );

  return { page, click, enter };
});

const testTicket = "sq-pair:" + Str.repeat("AbC_d-123", 8);

const client = (i: number) => ({
  id: "client-" + i,
  name: "Tool " + i,
  createdAt: 500,
  kind: "interactive" as const,
  scope: "full" as const,
});

it.effect("access pages include approved clients past the first hundred, even after revocation", () =>
  Effect.gen(function* () {
    let clients: Shell.AgentAccess["clients"] = Array.makeBy(101, client);

    const bridge = recordingBridge({
      "agentAccess.listClients": ({ activeOnly, offset = 0 }) => {
        expect(activeOnly).toBe(true);

        return {
          offset,
          clients: Array.take(Array.drop(clients, offset), 100),
          total: clients.length,
          hasMore: offset + 100 < clients.length,
          pending: [],
        };
      },
      "agentAccess.revokeClient": ({ clientId }) => {
        clients = Array.filter(clients, (entry) => entry.id !== clientId);

        return { ok: true };
      },
    });

    yield* bridge.install;
    const { page, click } = yield* settings("agents");
    yield* click(text("Manage"));
    expect(page.all(label("Revoke Tool 100"))).toHaveLength(0);
    yield* click(label("Next clients"));
    expect(page.text()).toContain("101 of 101");
    yield* click(label("Revoke Tool 100"));
    expect(page.all(label("Revoke Tool 100"))).toHaveLength(0);
    expect(page.all(label("Revoke Tool 99"))).toHaveLength(1);
    expect(page.all(label("Next clients"))).toHaveLength(0);
    expect(clients).toHaveLength(100);
  }).pipe(Effect.provide(layer)),
);

it.effect("an approved client waiting for code exchange expires before a later pending request", () =>
  Effect.gen(function* () {
    let expired = false;

    const bridge = recordingBridge({
      "agentAccess.listClients": () => ({
        pending: [{ requestId: "request", clientName: "Later", requestedAt: 0, expiresAt: 4000 }],
        clients: expired ? [] : [{ ...client(7), expiresAt: 1000 }],
      }),
    });

    yield* bridge.install;
    const { page, click } = yield* settings("agents");
    yield* click(text("Manage"));
    expect(page.text()).toContain("Waiting for sign-in");
    expired = true;
    yield* TestClock.adjust("1 second");
    yield* TestHost.settle;
    expect(page.text()).not.toContain("Tool 7");
    expect(page.text()).toContain("Later");
  }).pipe(Effect.provide(layer)),
);

it.effect("missing cookie encryption warns about sign-ins while local MCP is ready", () =>
  Effect.gen(function* () {
    yield* recordingBridge({
      "hosting.getStatus": () => ({
        running: false,
        enabled: false,
        crashes: 0,
        transportReady: true,
        cookieEncryptionAvailable: false,
        mcpPort: 8137,
        connectedDevices: [],
      }),
    }).install;

    const { page } = yield* settings("agents");
    expect(page.text()).toContain("You may lose sign-ins on restart");
    expect(page.all(text("View steps"))).toHaveLength(0);
    expect(page.text()).toContain("signed-in desktop");
    expect(page.text()).toContain("http://127.0.0.1:8137/mcp");
    expect(page.text()).not.toContain("Waiting for the local browser service");
  }).pipe(Effect.provide(layer)),
);

it.effect("copy uses the configured MCP URL and never creates a token", () =>
  Effect.gen(function* () {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));

    const bridge = recordingBridge({
      "hosting.getStatus": () => ({
        running: false,
        enabled: false,
        crashes: 0,
        transportReady: true,
        mcpPort: 8137,
        connectedDevices: [],
      }),
    });

    yield* bridge.install;
    const { page, click } = yield* settings("agents");
    expect(page.text()).not.toContain("lose sign-ins");
    yield* click(label("Copy MCP URL"));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:8137/mcp");
    const copied = label("MCP URL copied");
    expect(page.get(copied).attrs?.title).toBe("MCP URL copied");
    expect(page.text()).not.toContain("MCP URL copied");
    yield* TestClock.adjust("1500 millis");
    yield* click(copied);
    yield* TestClock.adjust("1 second");
    yield* TestHost.settle;
    expect(page.get(copied).attrs?.title).toBe("MCP URL copied");
    yield* TestClock.adjust("1 second");
    yield* TestHost.settle;
    expect(page.get(label("Copy MCP URL")).attrs?.title).toBe("Copy MCP URL");
    writeText.mockRejectedValueOnce(new Error("denied"));
    yield* click(label("Copy MCP URL"));
    expect(page.get(label("Copy MCP URL")).attrs?.title).toBe("Copy MCP URL");
    expect(page.text()).toContain("Select the text and copy it manually.");
    expect(page.text()).toContain("http://127.0.0.1:8137/mcp");
    expect(Array.some(bridge.calls, (call) => call.method === "agentAccess.createHeadlessToken")).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect("both setup rows use the current endpoint and copy prompts without granting access", () =>
  Effect.gen(function* () {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const status = { ...stopped, mcpPort: 8137, transportReady: true };
    const bridge = recordingBridge({ "hosting.getStatus": () => status });
    yield* bridge.install;
    const { page, click } = yield* settings("agents");

    for (const title of ["Connect an agent", "MCP server URL", "Ready on this device", "Agent access"]) {
      expect(page.text()).toContain(title);
    }

    expect(page.all(text("Setup prompt"))).toHaveLength(0);
    expect(page.all(label("Agent or script name"))).toHaveLength(0);
    expect(page.all(label("Pairing code"))).toHaveLength(0);
    expect(page.all(text("View prompt"))).toHaveLength(0);
    yield* click(label("Copy Agent prompt"));
    const prompt = writeText.mock.calls[0][0];
    expect(prompt).toContain("http://127.0.0.1:8137/mcp");
    expect(prompt).not.toMatch(/squishy/i);
    expect(prompt).toContain("wait for me to approve");
    expect(prompt).toContain("title “Example Domain”");
    expect(prompt).toContain("target “native”");
    expect(page.text()).toContain("Paste it into your agent");
    expect(prompt).toMatchInlineSnapshot(
      `
      "Connect to Executor Browse on this computer. Ask which Identity I want to use. Confirm Settings → Agents shows Ready on this device. Use http://127.0.0.1:8137/mcp. If unavailable, help me reopen Executor Browse and choose Check again. Don’t start another service.
      Reuse an existing MCP entry for this server under any name. Match by URL or bundled sq command and port. If none exists, add a new entry named “executor-browse” using HTTP at that URL. Don’t overwrite an unrelated entry.
      If my client supports Executor Browse access requests, request only that Identity. Have me choose Review request and verify the client, request ID and Identity. Stop if the scope is unclear or broader than requested. For a matching request, wait for me to approve. Stop if I decline.
      If this client needs a token or gets a 401 without a pending request, don’t wait for a dialog. Guide me to Settings → Agents → Manage. I’ll name the agent, select only the approved Identity, then choose Create token. I’ll save it privately as the HTTP bearer token in my client’s secret manager. Never ask for secrets in chat, read the control token or log credentials. Stop if secure setup is unsupported.
      Reload MCP and list the available tools. Use the approved Identity and target “native” throughout. Open https://example.com/ in a new tab with browser_open_tab, omitting tabId. If no new tabId is returned, stop without guessing. Use browser_snapshot on that ID to verify the title “Example Domain” and the example.com host. Close only that tab with browser_close_tab even if verification fails. Report the browser, title and whether the tab closed. Never claim success just because the server was saved."
    `,
    );
    expect(page.text()).toContain("Review request");
    expect(page.text()).toContain("401");
    expect(page.text()).toContain("secret manager");
    expect(page.text()).toContain("Example Domain");
    expect(prompt).toContain("list the available tools");
    expect(prompt).not.toContain("without opening any tabs");
    expect(page.text()).not.toContain(prompt);
    expect(page.get(label("Agent prompt copied")).attrs?.title).toBe("Agent prompt copied");
    expect(page.all(text("View steps"))).toHaveLength(0);
    expect(page.all(text("Setup prompt"))).toHaveLength(0);
    expect(page.text()).not.toContain("add an HTTP server");
    bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status: { ...status, mcpPort: 9100 } }));
    yield* TestHost.settle;
    const url = "http://127.0.0.1:9100/mcp";
    expect(page.text()).toContain(url);
    yield* click(label("Copy MCP URL"));
    expect(writeText).toHaveBeenLastCalledWith(url);
    yield* click(text("Set up sq"));
    yield* click(label("Copy CLI prompt"));
    const cliPrompt = writeText.mock.calls[2][0];
    expect(cliPrompt).toContain(url);
    expect(cliPrompt).toContain("mcp --port 9100");
    expect(cliPrompt).toContain("Reuse an existing MCP entry for this server under any name");
    expect(cliPrompt).toContain("new entry named “executor-browse”");
    expect(cliPrompt).not.toMatch(/squishy/i);
    expect(page.text()).toContain("executor-browse");
    expect(page.text()).not.toMatch(/squishy/i);
    expect(cliPrompt).toContain("SQ_TOKEN");
    expect(cliPrompt).not.toContain("add it to my PATH");
    expect(cliPrompt).toContain("Example Domain");
    expect(cliPrompt).not.toContain("ask before changing my PATH");
    expect(cliPrompt).not.toContain("Stop if a token is required");
    yield* click(label("Copy MCP arguments"));
    expect(writeText).toHaveBeenLastCalledWith('["mcp","--port","9100"]');

    yield* click(text("All settings"));
    yield* click(label("Sync"));
    yield* click(label("Copy Sync prompt"));
    const syncPrompt = writeText.mock.calls[4][0];
    expect(syncPrompt).toContain("creating a pairing code");
    expect(syncPrompt).not.toContain("approve each change myself");
    expect(
      Array.some(
        bridge.calls,
        ({ method }) =>
          method === "agentAccess.createHeadlessToken" ||
          method === "agentAccess.approveRequest" ||
          method === "hosting.pair",
      ),
    ).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect("clipboard denial reveals the requested prompt for manual copying", () =>
  Effect.gen(function* () {
    const writeText = vi.fn((_text: string) => Promise.reject(new Error("denied")));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    yield* recordingBridge({}).install;
    const { page, click } = yield* settings("agents");

    yield* click(label("Copy Agent prompt"));
    expect(page.text()).toContain(writeText.mock.calls[0][0]);
    yield* click(text("Set up sq"));
    yield* click(label("Copy CLI prompt"));
    expect(page.text()).toContain(writeText.mock.calls[1][0]);
    expect(page.text()).not.toContain(writeText.mock.calls[0][0]);

    yield* click(text("All settings"));
    yield* click(label("Sync"));
    yield* click(label("Copy Sync prompt"));
    expect(page.text()).toContain(writeText.mock.calls[2][0]);
    expect(page.text()).not.toContain(writeText.mock.calls[1][0]);
    expect(page.text()).not.toContain("Copied");
  }).pipe(Effect.provide(layer)),
);

it.effect("Windows names the bundled executable and uses the configured MCP port", () =>
  Effect.gen(function* () {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    vi.stubGlobal("navigator", { platform: "Win32", clipboard: { writeText } });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    yield* recordingBridge({ "hosting.getStatus": () => ({ ...stopped, mcpPort: 8137 }) }).install;
    const { page, click } = yield* settings("agents");
    yield* click(text("Set up sq"));
    expect(page.text()).not.toContain("On Windows, use the MCP connection");
    expect(page.text()).toContain("sq.exe in the Executor Browse install folder");
    yield* click(label("Copy CLI prompt"));
    expect(writeText.mock.calls[0][0]).toContain("sq.exe");
    yield* click(label("Copy MCP arguments"));
    expect(writeText).toHaveBeenLastCalledWith('["mcp","--port","8137"]');
  }).pipe(Effect.provide(layer)),
);

it.effect("sync onboarding opens hosting controls directly", () =>
  Effect.gen(function* () {
    const bridge = recordingBridge({});
    yield* bridge.install;
    const { page, click } = yield* settings("sync");
    expect(page.all(text("Enter pairing code"))).toHaveLength(1);
    expect(page.get(text("Create pairing code")).attrs?.disabled).toBeDefined();
    expect(page.get(label("Share identity Personal")).attrs?.disabled).toBeDefined();
    yield* click(text("Create pairing code"));
    expect(Array.some(bridge.calls, ({ method }) => method === "hosting.pair")).toBe(false);
    expect(Locator.textOf(page.all(Locator.tag("h3"))[0])).toBe("Sync");
    expect(page.all(label("Copy Agent prompt"))).toHaveLength(0);
    expect(page.all(label("Copy Sync prompt"))).toHaveLength(1);
  }).pipe(Effect.provide(layer)),
);

it.effect("pairing validates the ticket before dispatch, keeps it for a typo and clears it on send", () =>
  Effect.gen(function* () {
    const message = "The host is offline.";

    const connect = vi.fn(() => {
      throw new Error(message);
    });

    yield* recordingBridge({ "hosting.connect": connect }).install;
    const { page, click, enter } = yield* settings("sync");
    yield* click(text("Enter pairing code"));
    expect(page.text()).toContain("replace local site data");
    expect(page.text()).toContain("share changes you made while disconnected");
    expect(page.all(label("Pairing code"))).toHaveLength(1);
    expect(page.get(text("Connect and sync")).attrs?.disabled).toBeDefined();

    for (const typo of [
      "typo",
      "sq-pair:",
      "sq-pair:has space",
      Str.repeat("x", 43) + "." + Str.repeat("A", 43),
    ]) {
      yield* enter("Pairing code", typo);
      yield* click(text("Connect and sync"));
      expect(connect).not.toHaveBeenCalled();
      expect(page.text()).toContain("complete pairing code");
      expect(HtmlLocator.value(page.get(label("Pairing code")))).toBe(typo);
    }

    yield* enter("Pairing code", "  " + testTicket + "\n");
    expect(page.text()).not.toContain("complete pairing code");
    yield* click(text("Connect and sync"));
    expect(connect).toHaveBeenCalledExactlyOnceWith({ code: testTicket });
    expect(HtmlLocator.value(page.get(label("Pairing code")))).toBe("");
    expect(page.text()).toContain(message);
    expect(page.text()).not.toContain(testTicket);
  }).pipe(Effect.provide(layer)),
);

it.effect("a rejected host can be disconnected after confirmation without changing agent access", () =>
  Effect.gen(function* () {
    const local = { enabled: false, running: false, transportReady: true, crashes: 0, connectedDevices: [] };

    let status: Shell.HostingStatus = {
      ...local,
      pairingRevision: "remote",
      remoteHost: "100.70.71.72",
      remoteOnline: false,
      remoteRejected: true,
      deviceId: "laptop",
    };

    const disconnect = vi.fn(() => {
      status = local;

      return { ok: true };
    });

    const bridge = recordingBridge({ "hosting.getStatus": () => status, "hosting.disconnect": disconnect });
    yield* bridge.install;
    const { page, click } = yield* settings("sync");
    expect(page.text()).toContain("Access denied");
    expect(page.text()).not.toContain("Reconnecting");
    yield* click(label("Disconnect 100.70.71.72"));
    expect(page.text()).toContain("keep its data");
    yield* click(text("Cancel"));
    expect(disconnect).not.toHaveBeenCalled();
    yield* click(label("Disconnect 100.70.71.72"));
    yield* click(text("Confirm disconnect"));
    expect(disconnect).toHaveBeenCalledExactlyOnceWith({ pairingRevision: "remote" });
    expect(page.all(text("Off"))).toHaveLength(1);
    expect(page.text()).not.toContain("100.70.71.72");
    expect(Array.some(bridge.calls, (c) => c.method === "agentAccess.revokeClient")).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect("hosting after disconnect requires reviewing saved data before restoration", () =>
  Effect.gen(function* () {
    const restore = vi.fn(() => ({ ok: true }));

    const bridge = recordingBridge({
      "hosting.getStatus": () => ({
        enabled: false,
        running: false,
        transportReady: true,
        crashes: 0,
        connectedDevices: [],
        restoreRequired: true,
        pairingRevision: "detached",
        pairedDevices: [{ deviceId: "office", address: "100.70.71.72" }],
      }),
      "hosting.restore": restore,
    });

    yield* bridge.install;
    const { page, click } = yield* settings("sync");
    expect(page.all(label("Sync on this device"))).toHaveLength(0);
    expect(page.all(label("Revoke office"))).toHaveLength(1);
    yield* click(label("Restore sync"));
    expect(page.text()).toContain("replace your current data");
    expect(page.text()).toContain("reconnect and control this browser");
    yield* click(text("Cancel"));
    expect(restore).not.toHaveBeenCalled();
    yield* click(label("Restore sync"));
    yield* click(text("Confirm restore"));
    expect(restore).toHaveBeenCalledExactlyOnceWith({ pairingRevision: "detached" });
    expect(Array.some(bridge.calls, (c) => c.method === "hosting.setEnabled")).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect("a person chooses which sites stay on this device", () =>
  Effect.gen(function* () {
    let localSites = { google: true, sites: ["bank.test"] };

    const setLocalSites = vi.fn((change: { google?: boolean; sites?: readonly string[] }) => {
      localSites = { ...localSites, ...change, sites: [...(change.sites ?? localSites.sites)] };
      return { ok: true };
    });

    const bridge = recordingBridge({
      "hosting.getStatus": () => ({
        enabled: true,
        running: true,
        transportReady: true,
        crashes: 0,
        connectedDevices: [],
        localSites,
        boundSites: ["google.com", "vault.test"],
      }),
      "hosting.setLocalSites": setLocalSites,
    });

    yield* bridge.install;
    const { page, click, enter } = yield* settings("sync");
    const google = label("Keep Google and YouTube on this device");
    expect(page.text()).toContain("sign in once on each device");
    expect(page.text()).toContain("vault.test");
    // The Google choice already covers it.
    expect(page.text()).not.toContain("google.com");

    yield* click(google);
    expect(setLocalSites).toHaveBeenLastCalledWith({ google: false });
    expect(page.text()).toContain("Your sign-in syncs to paired devices");

    yield* enter("Site to keep on this device", "not a site");
    expect(page.get(text("Keep here")).attrs?.disabled).toBeDefined();
    yield* enter("Site to keep on this device", "https://www.shop.test/account?id=1");
    yield* click(text("Keep here"));
    expect(setLocalSites).toHaveBeenLastCalledWith({ sites: ["bank.test", "shop.test"] });
    yield* click(label("Sync bank.test again"));
    expect(setLocalSites).toHaveBeenLastCalledWith({ sites: ["shop.test"] });
  }).pipe(Effect.provide(layer)),
);

it.effect("the choice is hidden until the companion supports it", () =>
  Effect.gen(function* () {
    const bridge = recordingBridge({
      "hosting.getStatus": () => ({
        enabled: true,
        running: true,
        transportReady: true,
        crashes: 0,
        connectedDevices: [],
      }),
    });

    yield* bridge.install;
    const { page } = yield* settings("sync");
    expect(page.text()).not.toContain("Keep on this device");
  }).pipe(Effect.provide(layer)),
);

it.effect("saved peers can be revoked when offline and hosting is disabled", () =>
  Effect.gen(function* () {
    let pairedDevices = [
      { deviceId: "laptop.1", address: "100.70.71.72" },
      { deviceId: "laptop.2", address: "100.70.71.73" },
    ];

    const revoke = vi.fn(({ deviceId }: { deviceId: string }) => {
      pairedDevices = Array.filter(pairedDevices, (d) => d.deviceId !== deviceId);

      return { ok: true };
    });

    yield* recordingBridge({
      "hosting.getStatus": () => ({
        enabled: false,
        running: false,
        transportReady: true,
        crashes: 0,
        connectedDevices: [],
        pairedDevices,
        pairingRevision: "local",
      }),
      "hosting.revoke": revoke,
    }).install;
    const { page, click } = yield* settings("sync");
    expect(page.text()).toContain("Offline");
    yield* click(label("Revoke laptop.1"));
    expect(revoke).not.toHaveBeenCalled();
    yield* click(text("Confirm revoke"));
    expect(revoke).toHaveBeenCalledExactlyOnceWith({ deviceId: "laptop.1", pairingRevision: "local" });
    expect(page.text()).not.toContain("laptop.1");
    expect(page.text()).toContain("laptop.2");
  }).pipe(Effect.provide(layer)),
);

it.effect("a review is ready immediately and only approves the request still pending", () =>
  Effect.gen(function* () {
    const first = { requestId: "request-a", clientName: "Editor", requestedAt: 1 };
    const next = { requestId: "request-b", clientName: "Terminal", requestedAt: 2 };
    let pending = [first, next];
    const approve = vi.fn(() => ({ ok: true, clientId: "terminal" }));

    const bridge = recordingBridge({
      "agentAccess.listClients": () => ({ clients: [], pending }),
      "agentAccess.approveRequest": approve,
    });

    yield* bridge.install;
    const { page, click } = yield* settings("agents");
    pending = [next];
    bridge.emit(Shell.Event.cases.AgentAccessChanged.make({}));
    yield* TestHost.settle;
    expect(page.text()).not.toContain("Editor");
    yield* click(text("Review request"));
    expect(approve).not.toHaveBeenCalled();
    expect(page.get(text("Approve")).attrs?.disabled).toBeUndefined();
    expect(page.get(text("Deny")).attrs?.disabled).toBeUndefined();

    pending = [first];
    bridge.emit(Shell.Event.cases.AgentAccessChanged.make({}));
    yield* TestHost.settle;
    expect(page.all(text("Approve"))).toHaveLength(0);
    expect(page.text()).toContain("no longer available");
    yield* click(label("Close request"));
    yield* click(text("Review request"));
    yield* click(text("Approve"));
    expect(approve).toHaveBeenCalledExactlyOnceWith({ requestId: first.requestId });
    expect(page.text()).toContain("Executor Browse Settings");
  }).pipe(Effect.provide(layer)),
);

it.effect("setup failures show the real cause without the bridge prefix", () =>
  Effect.gen(function* () {
    const enable = vi
      .fn<() => { ok: boolean }>()
      .mockImplementationOnce(() => {
        throw new Error("Port 7520 is already in use by another-app (pid 4242)");
      })
      .mockImplementationOnce(() => {
        throw new Error("");
      })
      .mockImplementationOnce(() => {
        throw new Error(Str.repeat("x", 400));
      });

    yield* recordingBridge({
      "hosting.getStatus": () => ({ ...stopped, transportReady: true }),
      "hosting.setEnabled": enable,
    }).install;

    const { page } = yield* settings("sync");

    const enableHosting = Effect.sync(() =>
      Locator.fire(page.get(label("Sync on this device")), "click", { pointerType: "mouse" }),
    ).pipe(Effect.andThen(TestHost.settle));

    yield* enableHosting;
    expect(page.text()).toContain("Port 7520 is already in use by another-app (pid 4242)");
    expect(page.text()).not.toContain("failed:");
    yield* enableHosting;
    expect(page.text()).toContain("Check that the browser service is available.");
    yield* enableHosting;
    expect(page.text()).toContain(Str.repeat("x", 255) + "…");
    expect(page.text()).not.toContain(Str.repeat("x", 256));
  }).pipe(Effect.provide(layer)),
);

it.effect("connection failures pass through the cause but never echo the pairing ticket", () =>
  Effect.gen(function* () {
    const connect = vi.fn(() => {
      throw new Error("Host refused ticket " + testTicket);
    });

    yield* recordingBridge({ "hosting.connect": connect }).install;
    const { page, click, enter } = yield* settings("sync");
    yield* click(text("Enter pairing code"));
    yield* enter("Pairing code", testTicket);
    yield* click(text("Connect and sync"));
    expect(connect).toHaveBeenCalledExactlyOnceWith({ code: testTicket });
    expect(page.text()).toContain("Host refused ticket [pairing ticket]");
    expect(page.text()).not.toContain(testTicket);
  }).pipe(Effect.provide(layer)),
);

const active = {
  enabled: true,
  running: true,
  pairingRevision: "first",
  transportReady: true,
  crashes: 0,
  connectedDevices: [],
};

const stopped = { ...active, enabled: false, running: false };

const pairedDevices = [{ deviceId: "laptop", address: "100.64.0.2" }];

it.effect("sync shows one switch, copies the full device ID and keeps sync help with pairing", () =>
  Effect.gen(function* () {
    const nodeId = "12345678" + Str.repeat("a", 52) + "abcd";
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const bridge = recordingBridge({ "hosting.getStatus": () => ({ ...active, nodeId }) });
    yield* bridge.install;
    const { page, click } = yield* settings("sync");
    expect(page.all(Locator.attr("role", "switch"))).toHaveLength(1);
    expect(page.get(label("Sync on this device")).attrs?.["aria-checked"]).toBe("true");
    expect(page.text()).toContain("12345678…abcd");

    for (const hidden of [nodeId, "iroh", "Stop Hosting", "Sync devices", "vault", "sq-pair"]) {
      expect(page.text()).not.toContain(hidden);
    }

    expect(
      page.all(Locator.inside(Locator.className("sync-section"), label("Copy Sync prompt"))),
    ).toHaveLength(1);
    yield* click(label("Copy device ID"));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(nodeId);
    yield* click(label("Sync on this device"));
    yield* click(text("Cancel"));
    expect(
      Array.some(bridge.calls, ({ method }) => method === "hosting.stop" || method === "hosting.setEnabled"),
    ).toBe(false);
    bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status: { ...active, irohOnline: false } }));
    yield* TestHost.settle;
    expect(page.all(text("Offline"))).toHaveLength(1);
  }).pipe(Effect.provide(layer)),
);

it.effect("using another device’s code waits for sync to turn off and keeps the typed code", () =>
  Effect.gen(function* () {
    let status: Shell.HostingStatus = active;
    const connect = vi.fn(() => ({ ok: true }));

    const disable = vi.fn(() => {
      status = stopped;

      return { ok: true };
    });

    yield* recordingBridge({
      "hosting.getStatus": () => status,
      "hosting.setEnabled": disable,
      "hosting.connect": connect,
    }).install;
    const { page, click, enter } = yield* settings("sync");
    yield* click(text("Enter pairing code"));
    yield* enter("Pairing code", testTicket);
    expect(page.get(text("Connect and sync")).attrs?.disabled).toBeDefined();
    expect(disable).not.toHaveBeenCalled();
    yield* click(label("Sync on this device"));
    yield* click(text("Turn off sync"));
    expect(disable).toHaveBeenCalledExactlyOnceWith({ enabled: false });
    expect(HtmlLocator.value(page.get(label("Pairing code")))).toBe(testTicket);
    expect(connect).not.toHaveBeenCalled();
    yield* click(text("Connect and sync"));
    expect(connect).toHaveBeenCalledExactlyOnceWith({ code: testTicket });
  }).pipe(Effect.provide(layer)),
);

it.effect("a host shares the same single-use ticket as a QR and text and hides both on expiry", () =>
  Effect.gen(function* () {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const pairingCodeId = "invite";
    const image = Locator.attr("alt", "Single-use pairing QR code");

    yield* recordingBridge({
      "hosting.getStatus": () => ({ ...active, pairingActive: true, pairingCodeId }),
      "hosting.pair": () => ({ code: testTicket, pairingCodeId }),
    }).install;

    const { page, click } = yield* settings("sync");
    yield* click(text("Create pairing code"));
    expect(page.get(image).attrs?.src).toBe(
      encodeQR(testTicket, "data-url", { ecc: "medium", border: 4, scale: 4 }),
    );
    yield* click(label("Copy pairing code"));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(testTicket);
    expect(page.get(label("Pairing code copied")).attrs?.title).toBe("Pairing code copied");
    yield* TestClock.adjust("5 minutes");
    yield* TestHost.settle;
    expect(page.all(image)).toHaveLength(0);
    expect(page.all(label("Copy pairing code"))).toHaveLength(0);
    expect(page.text()).not.toContain(testTicket);
  }).pipe(Effect.provide(layer)),
);

it.effect("a saved pairing without a verified host identity needs a fresh code", () =>
  Effect.gen(function* () {
    yield* recordingBridge({
      "hosting.getStatus": () => ({ ...stopped, remoteHost: "192.168.0.2", repairRequired: true }),
    }).install;
    const { page } = yield* settings("sync");
    expect(page.text()).toContain("Revoke this device on the other computer, disconnect here and pair again");
    expect(page.text()).not.toContain("Reconnecting");
    expect(page.all(label("Disconnect 192.168.0.2"))).toHaveLength(1);
  }).pipe(Effect.provide(layer)),
);

it.effect("restoring hosting sends only the pairing revision", () =>
  Effect.gen(function* () {
    const restore = vi.fn(() => ({ ok: true }));

    yield* recordingBridge({
      "hosting.getStatus": () => ({ ...stopped, restoreRequired: true }),
      "hosting.restore": restore,
    }).install;
    const { page, click } = yield* settings("sync");
    expect(page.all(label("Host address"))).toHaveLength(0);
    yield* click(label("Restore sync"));
    yield* click(text("Confirm restore"));
    expect(restore).toHaveBeenCalledExactlyOnceWith({ pairingRevision: "first" });
  }).pipe(Effect.provide(layer)),
);

it.effect("enabling hosting sends no host address", () =>
  Effect.gen(function* () {
    const enable = vi.fn(() => ({ ok: true }));
    yield* recordingBridge({ "hosting.getStatus": () => stopped, "hosting.setEnabled": enable }).install;
    const { page } = yield* settings("sync");
    expect(page.all(label("Host address"))).toHaveLength(0);
    Locator.fire(page.get(label("Sync on this device")), "click", { pointerType: "mouse" });
    yield* TestHost.settle;
    expect(enable).toHaveBeenCalledExactlyOnceWith({ enabled: true });
  }).pipe(Effect.provide(layer)),
);

for (const [action, open, method, before, after] of [
  [
    "disconnect",
    "Disconnect 100.64.0.2",
    "hosting.disconnect",
    { ...stopped, remoteHost: "100.64.0.2" },
    { ...stopped, remoteHost: "100.64.0.3" },
  ],
  [
    "revoke",
    "Revoke laptop",
    "hosting.revoke",
    { ...active, pairedDevices },
    { ...active, pairedDevices: [{ deviceId: "laptop", address: "100.64.0.3" }] },
  ],
  [
    "restore",
    "Restore sync",
    "hosting.restore",
    { ...stopped, restoreRequired: true, pairedDevices },
    { ...stopped, restoreRequired: true, pairedDevices: [] },
  ],
  [
    "revoke",
    "Revoke laptop",
    "hosting.revoke",
    { ...active, pairedDevices },
    { ...active, pairedDevices, pairingRevision: "replacement" },
  ],
] as const) {
  it.effect(
    "confirming " +
      action +
      " rechecks the target before a delayed " +
      after.pairingRevision +
      " status event",
    () =>
      Effect.gen(function* () {
        let status: Shell.HostingStatus = before;
        const change = vi.fn(() => ({ ok: true }));
        const bridge = recordingBridge({ "hosting.getStatus": () => status, [method]: change });
        yield* bridge.install;
        const { page, click } = yield* settings("sync");
        yield* click(label(open));
        const at = bridge.calls.length;
        status = after;
        yield* click(text("Confirm " + action));
        expect(bridge.calls[at]?.method).toBe("hosting.getStatus");
        expect(change).not.toHaveBeenCalled();
        expect(page.all(text("Confirm " + action))).toHaveLength(0);
        expect(page.text()).toContain("Pairing changed");
      }).pipe(Effect.provide(layer)),
  );
}

it.effect("a replacement that arrives during the final status read cancels the mutation", () =>
  Effect.gen(function* () {
    const original = { ...active, pairedDevices };
    const read = Promise.withResolvers<Shell.HostingStatus>();
    let wait = false;
    const revoke = vi.fn(() => ({ ok: true }));

    const bridge = recordingBridge({
      "hosting.getStatus": () => (wait ? read.promise : original),
      "hosting.revoke": revoke,
    });

    yield* bridge.install;
    const { page, click } = yield* settings("sync");
    yield* click(label("Revoke laptop"));
    wait = true;
    yield* click(text("Confirm revoke"));
    const status = { ...original, pairingRevision: "next" };
    bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status }));
    yield* TestHost.settle;
    read.resolve(original);
    yield* TestHost.settle;
    expect(revoke).not.toHaveBeenCalled();
    expect(page.all(text("Confirm revoke"))).toHaveLength(0);
    expect(page.get(label("Revoke laptop")).attrs?.disabled).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);

it.effect("changing or removing a peer cancels its confirmation even when the device id returns", () =>
  Effect.gen(function* () {
    const deviceId = "laptop";
    const original = { ...active, pairedDevices: [{ deviceId, address: "100.64.0.2" }] };
    const replacement = { ...active, pairedDevices: [{ deviceId, address: "100.64.0.3" }] };
    let status: Shell.HostingStatus = original;
    const revoke = vi.fn(() => ({ ok: true }));
    const bridge = recordingBridge({ "hosting.getStatus": () => status, "hosting.revoke": revoke });
    yield* bridge.install;
    const { page, click } = yield* settings("sync");

    const change = (next: Shell.HostingStatus) => {
      status = next;
      bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status }));

      return TestHost.settle;
    };

    yield* click(label("Revoke laptop"));
    expect(page.all(text("Confirm revoke"))).toHaveLength(1);
    yield* change(replacement);
    expect(page.all(text("Confirm revoke"))).toHaveLength(0);
    yield* click(label("Revoke laptop"));
    yield* change({ ...active, pairedDevices: [] });
    yield* change(original);
    expect(page.all(text("Confirm revoke"))).toHaveLength(0);
    expect(revoke).not.toHaveBeenCalled();
    yield* click(label("Revoke laptop"));
    yield* click(text("Confirm revoke"));
    expect(revoke).toHaveBeenCalledExactlyOnceWith({ deviceId, pairingRevision: "first" });
  }).pipe(Effect.provide(layer)),
);

it.effect("a changed host cannot inherit a pending disconnect", () =>
  Effect.gen(function* () {
    const local = { ...active, enabled: false, running: false };
    const remote = { ...local, remoteHost: "100.64.0.2" };
    let status: Shell.HostingStatus = remote;
    const disconnect = vi.fn(() => ({ ok: true }));
    const bridge = recordingBridge({ "hosting.getStatus": () => status, "hosting.disconnect": disconnect });
    yield* bridge.install;
    const { page, click } = yield* settings("sync");
    yield* click(label("Disconnect 100.64.0.2"));
    expect(page.all(text("Confirm disconnect"))).toHaveLength(1);

    yield* Effect.forEach(
      [{ ...local, remoteHost: "100.64.0.3" }, remote],
      (next) => {
        status = next;
        bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status }));

        return TestHost.settle;
      },
      { concurrency: 1 },
    );

    expect(page.all(text("Confirm disconnect"))).toHaveLength(0);
    expect(disconnect).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer)),
);

it.effect("a used code cannot reappear when its creation reply is delayed", () =>
  Effect.gen(function* () {
    const issued = { code: testTicket, pairingCodeId: "first" };
    const reply = Promise.withResolvers<typeof issued>();
    let current = { ...active, pairingActive: false, pairingCodeId: "" };

    const bridge = recordingBridge({
      "hosting.getStatus": () => current,
      "hosting.pair": () => reply.promise,
    });

    yield* bridge.install;
    const { page, click } = yield* settings("sync");
    yield* click(text("Create pairing code"));

    yield* Effect.forEach(
      [true, false],
      (pairingActive) => {
        current = { ...active, pairingActive, pairingCodeId: pairingActive ? "first" : "" };
        bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status: current }));

        return TestHost.settle;
      },
      { concurrency: 1 },
    );

    reply.resolve(issued);
    yield* TestHost.settle;
    expect(page.all(label("Copy pairing code"))).toHaveLength(0);
    expect(page.text()).not.toContain(issued.code);
    expect(page.get(text("Create pairing code")).attrs?.disabled).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);

it.effect("replacing the active code in another window hides the old value immediately", () =>
  Effect.gen(function* () {
    const issued = { code: testTicket, pairingCodeId: "first" };
    let status = { ...active, pairingActive: true, pairingCodeId: issued.pairingCodeId };

    const bridge = recordingBridge({
      "hosting.getStatus": () => status,
      "hosting.pair": () => issued,
    });

    yield* bridge.install;
    const { page, click } = yield* settings("sync");
    yield* click(text("Create pairing code"));
    expect(page.text()).toContain(issued.code);
    status = { ...status, pairingCodeId: "second" };
    bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status }));
    yield* TestHost.settle;
    expect(page.all(label("Copy pairing code"))).toHaveLength(0);
    expect(page.text()).not.toContain(issued.code);
    expect(page.get(text("Create pairing code")).attrs?.disabled).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);

it.effect("an idle status before creation does not hide a subsequently issued valid code", () =>
  Effect.gen(function* () {
    const issued = { code: testTicket, pairingCodeId: "second" };
    const reply = Promise.withResolvers<typeof issued>();
    let status: Shell.HostingStatus = { ...active, pairingActive: false };

    const bridge = recordingBridge({
      "hosting.getStatus": () => status,
      "hosting.pair": () => reply.promise,
    });

    yield* bridge.install;
    const { page, click } = yield* settings("sync");
    yield* click(text("Create pairing code"));
    bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status }));
    yield* TestHost.settle;
    status = { ...active, pairingActive: true, pairingCodeId: issued.pairingCodeId };
    bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status }));
    yield* TestHost.settle;
    reply.resolve(issued);
    yield* TestHost.settle;
    expect(page.text()).toContain(issued.code);
  }).pipe(Effect.provide(layer)),
);

it.effect("a restoration prompt closes if the saved device list changes", () =>
  Effect.gen(function* () {
    const saved = { ...active, enabled: false, running: false, restoreRequired: true };
    let status: Shell.HostingStatus = saved;
    const restore = vi.fn(() => ({ ok: true }));
    const bridge = recordingBridge({ "hosting.getStatus": () => status, "hosting.restore": restore });
    yield* bridge.install;
    const { page, click } = yield* settings("sync");
    yield* click(label("Restore sync"));
    expect(page.all(text("Confirm restore"))).toHaveLength(1);
    status = { ...saved, pairedDevices: [{ deviceId: "laptop", address: "100.64.0.2" }] };
    bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status }));
    yield* TestHost.settle;
    expect(page.all(text("Confirm restore"))).toHaveLength(0);
    expect(restore).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer)),
);

it.effect("a status read finishing after replacement cannot revive the previous code", () =>
  Effect.gen(function* () {
    const issued = { code: testTicket, pairingCodeId: "one" };
    const read = Promise.withResolvers<Shell.HostingStatus>();
    const current = { ...active, pairingActive: true, pairingCodeId: "two" };
    let verifying = false;
    let reading = false;

    const bridge = recordingBridge({
      "hosting.getStatus": () => {
        if (verifying && !reading) {
          reading = true;

          return read.promise;
        }

        return verifying ? current : active;
      },
      "hosting.pair": () => {
        verifying = true;

        return issued;
      },
    });

    yield* bridge.install;
    const { page, click } = yield* settings("sync");
    yield* click(text("Create pairing code"));
    expect(reading).toBe(true);
    bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status: current }));
    yield* TestHost.settle;
    read.resolve({ ...current, pairingCodeId: issued.pairingCodeId });
    yield* TestHost.settle;
    expect(page.text()).not.toContain(issued.code);
    expect(page.get(text("Create pairing code")).attrs?.disabled).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);

it.effect("a failed companion check offers recovery without suggesting a guessed port", () =>
  Effect.gen(function* () {
    let online = false;
    const bridge = recordingBridge({
      "hosting.getStatus": () =>
        online
          ? { ...stopped, mcpPort: 8351 }
          : Promise.reject(new Error("Only available in the primary profile")),
      "agentAccess.listClients": () =>
        online ? { clients: [], pending: [] } : Promise.reject(new Error("Offline")),
    });
    yield* bridge.install;
    const { page, click } = yield* settings("agents");
    expect(page.text()).toContain("Agents");
    expect(page.text()).toContain("Connect an agent");
    expect(page.text()).toContain("Browser service unavailable");
    expect(page.text()).toContain("primary profile");
    expect(page.text()).not.toContain("127.0.0.1");
    expect(page.all(label("Copy Agent prompt"))).toHaveLength(0);
    expect(page.all(label("Copy MCP URL"))).toHaveLength(0);
    expect(page.all(text("View prompt"))).toHaveLength(0);
    online = true;
    yield* click(text("Check again"));
    expect(page.text()).toContain("Ready on this device");
    expect(page.text()).toContain("http://127.0.0.1:8351/mcp");
    expect(page.text()).toContain("No approved clients");
    expect(page.all(label("Copy Agent prompt"))).toHaveLength(1);
    expect(
      bridge.calls.filter(
        ({ method }) => method.startsWith("agentAccess.") && method !== "agentAccess.listClients",
      ),
    ).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect("a stopped companion hides stale connection instructions until it is ready again", () =>
  Effect.gen(function* () {
    const status = { ...stopped, mcpPort: 8137 };
    const bridge = recordingBridge({ "hosting.getStatus": () => status });
    yield* bridge.install;
    const { page, click } = yield* settings("agents");
    yield* click(text("Set up sq"));
    expect(page.text()).toContain("http://127.0.0.1:8137/mcp");
    for (const offline of [{ localBackendRunning: false }, { transportReady: false }]) {
      bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status: { ...status, ...offline } }));
      yield* TestHost.settle;
      expect(page.text()).not.toContain("8137");
      expect(page.text()).toContain("Check again");
      expect(page.all(label("Copy CLI prompt"))).toHaveLength(0);
      expect(page.all(label("Copy Agent prompt"))).toHaveLength(0);
      expect(page.all(label("Copy MCP URL"))).toHaveLength(0);
      bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status }));
      yield* TestHost.settle;
      expect(page.text()).toContain("http://127.0.0.1:8137/mcp");
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("a pasted sq-pair ticket connects with the ticket alone", () =>
  Effect.gen(function* () {
    const connect = vi.fn(() => ({ ok: true }));

    yield* recordingBridge({
      "hosting.getStatus": () => ({ ...stopped, nodeId: "node-1", irohOnline: true }),
      "hosting.connect": connect,
    }).install;
    const { page, click, enter } = yield* settings("sync");
    yield* click(text("Enter pairing code"));
    // The ticket is the only input: it carries the host's addressing.
    const inputs = page.all(Locator.inside(Locator.className("sync-setup"), Locator.tag("input")));
    expect(inputs).toEqual([page.get(label("Pairing code"))]);
    yield* enter("Pairing code", testTicket);
    expect(page.get(text("Connect and sync")).attrs?.disabled).toBeUndefined();
    expect(connect).not.toHaveBeenCalled();
    yield* click(text("Connect and sync"));
    expect(connect).toHaveBeenCalledExactlyOnceWith({ code: testTicket });
    expect(page.text()).not.toContain(testTicket);
  }).pipe(Effect.provide(layer)),
);

it.effect("generating a P2P ticket shares selected identities and copies the sq-pair ticket", () =>
  Effect.gen(function* () {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const ticket = "sq-pair:" + Str.repeat("pQr_s-789", 8);

    const vaults: readonly Shell.Vault[] = [
      { vaultId: "personal", name: "Personal", color: "#4f46e5", contextIds: [] },
      { vaultId: "work", name: "Work", color: "#0ea5e9", contextIds: [] },
    ];

    const pairingCodeId = "invite";

    let status: Shell.HostingStatus = {
      ...active,
      nodeId: "node-1",
      irohOnline: true,
      vaults,
      pairingActive: false,
      pairingCodeId: "",
    };

    const pair = vi.fn(() => {
      status = { ...status, pairingActive: true, pairingCodeId };

      return { code: ticket, pairingCodeId };
    });

    yield* recordingBridge({
      "hosting.getStatus": () => status,
      "hosting.pair": pair,
      "vaults.list": () => ({ vaults }),
    }).install;

    const { page, click } = yield* settings("sync");
    Locator.fire(page.get(label("Share identity Personal")), "change", { checked: false });
    yield* TestHost.settle;
    yield* click(text("Create pairing code"));
    expect(pair).toHaveBeenCalledExactlyOnceWith({ vaultIds: ["work"] });
    expect(page.text()).toContain(ticket);
    expect(page.text()).toContain("Expires in five minutes");
    yield* click(label("Copy pairing code"));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(ticket);
    expect(page.get(Locator.attr("alt", "Single-use pairing QR code")).attrs?.src).toMatch(
      /^data:image\/gif;base64,/,
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("a detached Default Space can be linked explicitly even with no saved Spaces", () =>
  Effect.gen(function* () {
    const vaults = [{ vaultId: "work", instanceId: "chosen", name: "Work", color: "#0ea5e9" }];
    const bind = vi.fn(() => ({ ok: true }));
    yield* recordingBridge({
      "hosting.getStatus": () => stopped,
      "vaults.list": () => ({ vaults, bindings: [] }),
      "spaces.list": () => ({ spaces: [] }),
      "vaults.bindContext": bind,
    }).install;
    const { page } = yield* settings("identities");
    expect(bind).not.toHaveBeenCalled();
    expect(page.text()).toContain("The Default Space is not syncing");
    const select = page.get(label("Add Space to Work"));
    expect(Locator.textOf(select)).toContain("Default");
    Locator.fire(select, "change", { value: "default" });
    yield* TestHost.settle;
    expect(bind).toHaveBeenCalledExactlyOnceWith({
      vaultId: "work",
      contextId: "default",
      instanceId: "chosen",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("identities list their bound Spaces and support creating and binding identities", () =>
  Effect.gen(function* () {
    let vaults: Shell.Vault[] = [
      { vaultId: "personal", name: "Personal", color: "#4f46e5" },
      { vaultId: "work", name: "Work", color: "#0ea5e9" },
    ];

    let bindings: Shell.ContextBinding[] = [{ contextId: "default", vaultId: "personal" }];

    const spaces: readonly Shell.Space[] = [
      { id: "default", label: "Personal", color: "#22b07d" },
      { id: "space-work", label: "Work", color: "#3b82f6" },
    ];

    const create = vi.fn(({ name }: { name: string }) => {
      const vault: Shell.Vault = { vaultId: "client", name, color: "#16a34a" };
      vaults = [...vaults, vault];

      return vault;
    });

    const bind = vi.fn(({ vaultId, contextId }: { vaultId: string; contextId: string }) => {
      bindings = [
        ...Array.filter(bindings, (binding) => binding.contextId !== contextId),
        { contextId, vaultId },
      ];

      return { ok: true };
    });

    yield* recordingBridge({
      "hosting.getStatus": () => ({
        ...stopped,
        nodeId: "node-1",
        irohOnline: true,
        vaults,
      }),
      "vaults.list": () => ({ vaults, bindings }),
      "spaces.list": () => ({ spaces }),
      "vaults.create": create,
      "vaults.bindContext": bind,
    }).install;

    const { page, click, enter } = yield* settings("identities");
    expect(page.text()).toContain("Identities");
    expect(page.text()).toContain("Personal");
    const personal = Locator.inside(label("Spaces for Personal"), Locator.className("space-pill"));
    expect(Array.map(page.all(personal), Locator.textOf)).toEqual(["Personal"]);
    expect(page.text()).toContain("No Spaces");
    Locator.fire(page.get(label("Add Space to Personal")), "change", { value: "space-work" });
    yield* TestHost.settle;
    expect(bind).toHaveBeenCalledExactlyOnceWith({ vaultId: "personal", contextId: "space-work" });
    expect(Array.map(page.all(personal), Locator.textOf)).toEqual(["Personal", "Work"]);
    expect(page.all(label("Add Space to Personal"))).toHaveLength(0);
    yield* enter("New identity name", "Client");
    yield* click(text("Add identity"));
    expect(create).toHaveBeenCalledExactlyOnceWith({ name: "Client" });
    expect(page.text()).toContain("Client");
  }).pipe(Effect.provide(layer)),
);

it.effect("stashed site conflicts can be restored or dismissed", () =>
  Effect.gen(function* () {
    let conflicts: Shell.SyncConflict[] = [
      {
        conflictId: "c1",
        vaultId: "work",
        siteKey: "github.com",
        winnerEpoch: 3,
        loserEpoch: 2,
        detectedAt: 1000,
      },
      {
        conflictId: "c2",
        vaultId: "personal",
        siteKey: "gitlab.com",
        winnerEpoch: 5,
        loserEpoch: 4,
      },
    ];

    const restore = vi.fn(({ conflictId }: { conflictId: string }) => {
      conflicts = Array.filter(conflicts, (conflict) => conflict.conflictId !== conflictId);

      return { ok: true };
    });

    const dismiss = vi.fn(({ conflictId }: { conflictId: string }) => {
      conflicts = Array.filter(conflicts, (conflict) => conflict.conflictId !== conflictId);

      return { ok: true };
    });

    yield* recordingBridge({
      "hosting.getStatus": () => stopped,
      "conflicts.list": () => ({ conflicts }),
      "conflicts.restore": restore,
      "conflicts.dismiss": dismiss,
    }).install;

    const { page, click } = yield* settings("sync");
    expect(page.text()).toContain("Sync conflicts");
    expect(page.text()).toContain("github.com");
    expect(page.text()).toContain("gitlab.com");
    yield* click(label("Restore conflict for github.com"));
    expect(restore).toHaveBeenCalledExactlyOnceWith({ conflictId: "c1" });
    expect(page.text()).not.toContain("github.com");
    expect(page.text()).toContain("gitlab.com");
    yield* click(label("Dismiss conflict for gitlab.com"));
    expect(dismiss).toHaveBeenCalledExactlyOnceWith({ conflictId: "c2" });
    expect(page.text()).not.toContain("gitlab.com");
    expect(page.text()).not.toContain("Sync conflicts");
  }).pipe(Effect.provide(layer)),
);

it.effect("headless tokens can be scoped to selected identities", () =>
  Effect.gen(function* () {
    const vaults: readonly Shell.Vault[] = [
      { vaultId: "personal", name: "Personal", color: "#4f46e5", contextIds: [] },
      { vaultId: "work", name: "Work", color: "#0ea5e9", contextIds: [] },
    ];

    const create = vi.fn(({ name, vaultIds }: { name: string; vaultIds?: readonly string[] }) => {
      const issued = { clientId: "client", name, token: "token", createdAt: 1 };

      return vaultIds === undefined ? issued : { ...issued, vaultIds };
    });

    yield* recordingBridge({
      "hosting.getStatus": () => ({ ...stopped, nodeId: "node-1", irohOnline: true, vaults }),
      "vaults.list": () => ({ vaults }),
      "agentAccess.listClients": () => ({ clients: [], pending: [] }),
      "agentAccess.createHeadlessToken": create,
    }).install;

    const { page, click, enter } = yield* settings("agents");
    yield* click(text("Manage"));
    yield* enter("Agent or script name", "Scoped");
    expect(page.get(text("Create token")).attrs?.disabled).toBeDefined();
    expect(page.get(label("Scope token to Personal")).props?.checked).toBe(false);
    expect(page.get(label("Scope token to Work")).props?.checked).toBe(false);
    for (const identity of ["Personal", "Work"]) {
      Locator.fire(page.get(label("Scope token to " + identity)), "change", { checked: true });
      yield* TestHost.settle;
    }
    Locator.fire(page.get(label("Scope token to Personal")), "change", { checked: false });
    yield* TestHost.settle;
    yield* click(text("Create token"));
    expect(create).toHaveBeenCalledExactlyOnceWith({ name: "Scoped", vaultIds: ["work"] });
  }).pipe(Effect.provide(layer)),
);

it.effect("a fresh install can restrict a grant to its one current Identity", () =>
  Effect.gen(function* () {
    const create = vi.fn(({ name }: { name: string }) => ({
      clientId: "client",
      name,
      token: "fixture",
      createdAt: 1,
    }));
    yield* recordingBridge({ "agentAccess.createHeadlessToken": create }).install;
    const { page, click, enter } = yield* settings("agents");
    expect(page.text()).toContain("No approved clients");
    yield* click(text("Manage"));
    expect(page.text()).not.toContain("all current and future Identities");
    expect(page.get(label("Scope token to Personal")).props?.checked).toBe(true);
    yield* click(text("Include future Identities"));
    expect(page.text()).toContain("all current and future Identities");
    yield* click(text("Limit to current Identities"));
    expect(page.text()).not.toContain("all current and future Identities");
    expect(create).not.toHaveBeenCalled();
    yield* enter("Agent or script name", "Test");
    yield* click(text("Create token"));
    expect(create).toHaveBeenCalledExactlyOnceWith({ name: "Test", vaultIds: ["personal"] });
    expect(page.text()).toContain("secret manager");
    expect(page.text()).toContain("Never paste");
  }).pipe(Effect.provide(layer)),
);

it.effect("Check requests finds a later request without approving or granting anything", () =>
  Effect.gen(function* () {
    let pending: Shell.AgentAccess["pending"] = [];
    const bridge = recordingBridge({ "agentAccess.listClients": () => ({ clients: [], pending }) });
    yield* bridge.install;
    const { page, click } = yield* settings("agents");
    expect(page.text()).not.toContain("No pending requests");
    yield* click(text("Check requests"));
    expect(page.text()).toContain("No pending requests");
    expect(page.text()).toContain("If asked for a token, choose Manage.");
    pending = [{ requestId: "abc123", clientName: "Test client", requestedAt: 1 }];
    expect(page.all(text("Review request"))).toHaveLength(0);
    yield* click(text("Check requests"));
    expect(page.text()).toContain("Request pending");
    expect(page.text()).toContain("Test client");
    yield* click(text("Review request"));
    expect(page.all(text("Deny"))).toHaveLength(1);
    expect(page.all(text("Approve"))).toHaveLength(1);
    expect(
      bridge.calls.filter(
        ({ method }) => method.startsWith("agentAccess.") && method !== "agentAccess.listClients",
      ),
    ).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect("reselecting every current Identity does not extend the grant to future ones", () =>
  Effect.gen(function* () {
    const vaults = [
      { vaultId: "personal", name: "Personal", color: "#4f46e5", contextIds: [] },
      { vaultId: "work", name: "Work", color: "#0ea5e9", contextIds: [] },
    ];
    const create = vi.fn(({ name }: { name: string }) => ({
      clientId: "client",
      name,
      token: "fixture",
      createdAt: 1,
    }));
    yield* recordingBridge({
      "vaults.list": () => ({ vaults }),
      "agentAccess.createHeadlessToken": create,
    }).install;
    const { page, click, enter } = yield* settings("agents");
    yield* click(text("Manage"));
    for (const identity of ["Personal", "Work"]) {
      Locator.fire(page.get(label("Scope token to " + identity)), "change", { checked: true });
      yield* TestHost.settle;
    }
    for (const checked of [false, true]) {
      Locator.fire(page.get(label("Scope token to Personal")), "change", { checked });
      yield* TestHost.settle;
      expect(page.text()).not.toContain("all current and future Identities");
    }
    expect(page.all(text("Include future Identities"))).toHaveLength(1);
    yield* enter("Agent or script name", "Scoped");
    yield* click(text("Create token"));
    expect(create).toHaveBeenCalledExactlyOnceWith({ name: "Scoped", vaultIds: ["work", "personal"] });
  }).pipe(Effect.provide(layer)),
);

it.effect("a saved grant, actual use and revocation show different next steps", () =>
  Effect.gen(function* () {
    let clients: Shell.AgentAccess["clients"] = [client(1)];
    yield* recordingBridge({ "agentAccess.listClients": () => ({ clients, pending: [] }) }).install;
    const { page, click } = yield* settings("agents");
    expect(page.text()).toContain("Access granted");
    expect(page.text()).not.toContain("Agent authenticated");
    clients = [{ ...client(1), lastUsedAt: 900 }];
    yield* click(text("Check requests"));
    expect(page.text()).toContain("Agent authenticated");
    expect(page.text()).toContain("close its test tab");
    clients = [];
    yield* click(text("Check requests"));
    expect(page.text()).not.toContain("Agent authenticated");
    expect(page.text()).toContain("No pending requests");
  }).pipe(Effect.provide(layer)),
);

it.effect("granting future Identities is explicit and resets for the next token", () =>
  Effect.gen(function* () {
    const create = vi.fn(({ name }: { name: string }) => ({
      clientId: "client", name, token: "fixture", createdAt: 1,
    }));
    yield* recordingBridge({ "agentAccess.createHeadlessToken": create }).install;
    const { page, click, enter } = yield* settings("agents");
    yield* click(text("Manage"));
    yield* click(text("Include future Identities"));
    yield* enter("Agent or script name", "All");
    yield* click(text("Create token"));
    expect(create).toHaveBeenCalledExactlyOnceWith({ name: "All" });
    yield* click(text("Done"));
    expect(page.text()).not.toContain("all current and future Identities");
    yield* enter("Agent or script name", "Next");
    yield* click(text("Create token"));
    expect(create).toHaveBeenLastCalledWith({ name: "Next", vaultIds: ["personal"] });
  }).pipe(Effect.provide(layer)),
);

it.effect("everyday settings show destinations, and opening one leaves unrelated controls behind", () =>
  Effect.gen(function* () {
    const bridge = recordingBridge({});
    yield* bridge.install;
    const page = yield* TestHost.mount(SettingsPage, { canImport: true });
    yield* TestHost.settle;
    const go = (name: string) =>
      Effect.sync(() => Locator.fire(page.get(name === "All settings" ? text(name) : label(name)), "click", { pointerType: "mouse" })).pipe(
        Effect.andThen(TestHost.settle),
      );
    for (const item of ["Agents", "Sync", "Identities", "Import from another browser", "Advanced"]) {
      expect(page.all(text(item))).toHaveLength(1);
    }
    for (const item of ["127.0.0.1", "MCP", "token", "pairing code", "Stock UI", "stdio"]) {
      expect(page.text()).not.toContain(item);
    }
    yield* go("Agents");
    expect(page.all(label("Copy Agent prompt"))).toHaveLength(1);
    expect(page.all(label("Sync on this device"))).toHaveLength(0);
    expect(page.all(label("Built UI directory"))).toHaveLength(0);
    yield* go("All settings");
    yield* go("Sync");
    expect(page.all(label("Sync on this device"))).toHaveLength(1);
    expect(page.all(label("Copy Agent prompt"))).toHaveLength(0);
    yield* go("All settings");
    yield* go("Advanced");
    expect(page.all(label("Built UI directory"))).toHaveLength(1);
    expect(page.all(label("Sync on this device"))).toHaveLength(0);
    expect(bridge.calls.filter(({ method }) => ["agentAccess.approveRequest", "hosting.setEnabled", "hosting.pair"].includes(method))).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect("Back discards the revealed token, broad scope, pasted ticket and generated QR", () =>
  Effect.gen(function* () {
    let status: Shell.HostingStatus = stopped;
    const bridge = recordingBridge({
      "hosting.getStatus": () => status,
      "hosting.pair": () => ({ code: testTicket, pairingCodeId: "preview" }),
      "agentAccess.createHeadlessToken": ({ name }) => ({ name, clientId: "job", token: "fixture", createdAt: 1 }),
    });
    yield* bridge.install;
    const { page, click, enter } = yield* settings("agents");
    yield* click(text("Manage"));
    yield* click(text("Include future Identities"));
    yield* enter("Agent or script name", "Test");
    yield* click(text("Create token"));
    expect(page.text()).toContain("fixture");
    yield* click(text("All settings"));
    expect(page.text()).not.toContain("fixture");
    yield* click(label("Agents"));
    yield* click(text("Manage"));
    expect(page.all(label("Copy token"))).toHaveLength(0);
    expect(page.text()).not.toContain("all current and future Identities");
    expect(HtmlLocator.value(page.get(label("Agent or script name")))).toBe("");
    yield* click(text("All settings"));
    yield* click(label("Sync"));
    yield* click(text("Enter pairing code"));
    yield* enter("Pairing code", testTicket);
    yield* click(text("All settings"));
    yield* click(label("Sync"));
    expect(page.all(label("Pairing code"))).toHaveLength(0);
    yield* click(text("Enter pairing code"));
    expect(HtmlLocator.value(page.get(label("Pairing code")))).toBe("");
    yield* click(text("All settings"));
    status = { ...active, pairingActive: true, pairingCodeId: "preview" };
    bridge.emit(Shell.Event.cases.HostingStatusChanged.make({ status }));
    yield* TestHost.settle;
    yield* click(label("Sync"));
    yield* click(text("Create pairing code"));
    expect(page.text()).toContain(testTicket);
    yield* click(text("All settings"));
    yield* click(label("Sync"));
    expect(page.text()).not.toContain(testTicket);
    expect(page.all(Locator.attr("alt", "Single-use pairing QR code"))).toHaveLength(0);
    expect(bridge.calls.some(({ method }) => method === "hosting.connect")).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect("a missing access list never claims readiness or a lack of requests", () =>
  Effect.gen(function* () {
    yield* recordingBridge({ "agentAccess.listClients": () => Promise.reject(new Error("offline")) }).install;
    const { page, click } = yield* settings("agents");
    expect(page.text()).toContain("Agent access unavailable");
    expect(page.text()).not.toContain("Ready on this device");
    expect(page.text()).not.toContain("No pending requests");
    expect(page.all(label("Copy Agent prompt"))).toHaveLength(0);
    yield* click(text("All settings"));
    expect(page.text()).toContain("Agent access unavailable");
  }).pipe(Effect.provide(layer)),
);

it.effect("waiting for sign-in is separate from use and each grant names its scope beside Revoke", () =>
  Effect.gen(function* () {
    let clients: Shell.AgentAccess["clients"] = [{ ...client(1), expiresAt: 5000, vaultIds: ["personal"] }];
    const bridge = recordingBridge({ "agentAccess.listClients": () => ({ clients, pending: [] }) });
    yield* bridge.install;
    const { page, click } = yield* settings("agents");
    expect(page.text()).toContain("Waiting for sign-in");
    expect(page.text()).toContain("Return to your agent to finish connecting.");
    expect(page.all(label("Copy Agent prompt"))).toHaveLength(0);
    expect(page.all(text("Check requests"))).toHaveLength(1);
    expect(page.text()).not.toContain("Access granted");
    expect(page.text()).not.toContain("Agent authenticated");
    yield* click(text("Manage"));
    clients = [...clients, { ...client(2), vaultIds: ["*"] }, { ...client(3), vaultIds: ["missing"] }, { ...client(4), vaultIds: [] }, client(5)];
    bridge.emit(Shell.Event.cases.AgentAccessChanged.make({}));
    yield* TestHost.settle;
    const rows = page.all(Locator.className("client")).map(Locator.textOf);
    expect(rows[0]).toContain("Personal (personal)");
    expect(rows[1]).toContain("All current and future Identities");
    expect(rows[2]).toContain("Identity ID · missing");
    expect(rows[3]).toContain("Identity scope unknown");
    expect(rows[4]).toContain("All current and future Identities");
    expect(page.all(label("Revoke Tool 1"))).toHaveLength(1);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { fields: { remoteOnline: false }, state: "Reconnecting" },
  { fields: { remoteRejected: true }, state: "Access denied" },
  { fields: { repairRequired: true }, state: "Pair again" },
  { fields: { remoteOnline: true }, state: "Connected" },
] as const)("the Sync row matches the paired device state %j", ({ fields, state }) =>
  Effect.gen(function* () {
    yield* recordingBridge({ "hosting.getStatus": () => ({ ...stopped, remoteHost: "desktop", ...fields }) }).install;
    const { page, click } = yield* settings("sync");
    expect(page.text()).toContain(state);
    yield* click(text("All settings"));
    expect(Locator.textOf(page.get(label("Sync")))).toContain(state);
  }).pipe(Effect.provide(layer)),
);

it.effect("closing Manage ends the one-time reveal without changing the grant", () =>
  Effect.gen(function* () {
    const bridge = recordingBridge({});
    yield* bridge.install;
    const { page, click, enter } = yield* settings("agents");
    yield* click(text("Manage"));
    yield* enter("Agent or script name", "Report");
    yield* click(text("Create token"));
    expect(page.all(label("Copy token"))).toHaveLength(1);
    yield* click(text("Manage"));
    yield* click(text("Manage"));
    expect(page.all(label("Copy token"))).toHaveLength(0);
    expect(page.all(label("Revoke Report"))).toHaveLength(1);
    expect(page.get(label("Scope token to Personal")).props?.checked).toBe(true);
    expect(bridge.calls.some(({ method }) => method === "agentAccess.revokeClient")).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect("a pending request replaces the copy action and identifies the client for keyboard review", () =>
  Effect.gen(function* () {
    const pending = [
      { requestId: "sample-a", clientName: "Editor", requestedAt: 1, vaultIds: ["personal"] },
      { requestId: "sample-b", clientName: "Editor", requestedAt: 2, vaultIds: ["*"] },
    ];
    yield* recordingBridge({ "agentAccess.listClients": () => ({ clients: [], pending }) }).install;
    const { page, click } = yield* settings("agents");
    expect(page.all(label("Copy Agent prompt"))).toHaveLength(0);
    expect(page.all(text("Review request"))).toHaveLength(2);
    yield* click(label("Review request from Editor · sample-a"));
    const consent = Locator.textOf(page.get(Locator.className("consent")));
    expect(consent).toContain("Personal (personal)");
    expect(consent).toContain("sample-a");
    expect(consent).not.toContain("sample-b");
    expect(consent).not.toContain("future Identities");
  }).pipe(Effect.provide(layer)),
);

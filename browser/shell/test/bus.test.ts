// @vitest-environment happy-dom
import { expect, it } from "@effect/vitest";
import { Array, Effect, Layer, Schedule, Stream } from "effect";
import { BrowserHost } from "effect/ui/html";
import { Shell } from "@squishy/shell";
import { ShellApp } from "../src/app.ts";
import { Bus, busLayer, nativeBus, ShellBus, shellBus, windowBus } from "../src/bus.ts";
import { memoryWorkspace, recordingBridge } from "./support.ts";

const params = (query: string) => new URLSearchParams(query);

it("a native window's layers find their bus in the shell URL's win parameter", () => {
  const fresh = () => "fresh";

  expect(shellBus(params("win=a"), true, fresh)).toBe(windowBus("a"));
  expect(shellBus(params("win=a&layer=overlay"), true, fresh)).toBe(windowBus("a"));
  expect(shellBus(params("win=b"), true, fresh)).not.toBe(windowBus("a"));
  expect(shellBus(params("tabId=7&bus=" + windowBus("a")), true, fresh)).toBe(windowBus("a"));
  // A host that gives its windows no win shares the one native bus.
  expect(shellBus(params(""), true, fresh)).toBe(nativeBus);
  // A browser page has no Layer 2 WebView and keeps a bus of its own.
  expect(shellBus(params(""), false, fresh)).toBe(nativeBus + ":fresh");
});

it.live("two windows on one shell origin never act on each other's bus messages", () =>
  Effect.gen(function* () {
    const { calls, install } = recordingBridge();
    yield* install;

    const windows = Array.map(["a", "b"], (win) => shellBus(params("win=" + win), true, () => ""));

    const services = Layer.mergeAll(Shell.layer);

    const props = (bus: string) => ({
      viewport: { width: 1280, height: 900 },
      origin: location.origin,
      native: true,
      bus,
    });

    // Each window's Layer 0, on a real BroadcastChannel.
    const roots = Array.map(windows, () => document.body.appendChild(document.createElement("div")));
    yield* Effect.addFinalizer(() => Effect.sync(() => Array.forEach(roots, (root) => root.remove())));

    // Each window is its own page, so each launches on its own.
    yield* Effect.forEach(
      windows,
      (bus, index) =>
        BrowserHost.mount(ShellApp, props(bus), roots[index] ?? document.body, { head: false }).pipe(
          Layer.provide([services, memoryWorkspace().layer, busLayer(bus)]),
          Layer.launch,
          Effect.forkScoped,
        ),
      { concurrency: 1 },
    );

    // Each window's Layer 2, which hears only its own Layer 0 answer its hello.
    const [overlayA, overlayB] = yield* Effect.forEach(windows, ShellBus.make, { concurrency: 1 });
    const created = () => Array.filter(calls, (call) => call.method === "tabs.create");

    const answered = (overlay: ShellBus["Service"]) =>
      Effect.raceFirst(
        Stream.runHead(Stream.filter(overlay.messages, Bus.guards.Stage)),
        Effect.forever(Effect.andThen(overlay.post(Bus.cases.Hello.make({})), Effect.sleep("20 millis"))),
      );

    yield* answered(overlayA);
    yield* answered(overlayB);

    // Window A's palette asks for a new tab; each Layer 0 handles its bus in order, so once both
    // have answered a later hello, any Layer 0 that heard the request has acted on it.
    yield* overlayA.post(Bus.cases.NewTab.make({ contextId: "default" }));
    yield* Effect.repeat(Effect.sync(created), {
      until: (found) => found.length > 0,
      schedule: Schedule.spaced("20 millis"),
      times: 250,
    });
    yield* answered(overlayA);
    yield* answered(overlayB);

    expect(created()).toHaveLength(1);
    expect(created()[0]?.params).toMatchObject({
      url: "about:blank",
      contextId: "default",
    });
  }),
);

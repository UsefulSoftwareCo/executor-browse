// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://shell.test/"}
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";
import "../src/reload-worker.ts";
import { preventChromeZoom } from "../src/chrome-events.ts";
import { watchShellVersion } from "../src/reload.ts";

it("cancels pinch gestures in capture while preserving ordinary scrolling", () => {
  const dispose = preventChromeZoom();

  const wheel = (ctrlKey: boolean) =>
    document.body.dispatchEvent(
      Object.assign(new WheelEvent("wheel", { cancelable: true, bubbles: true }), { ctrlKey }),
    );

  expect(wheel(false)).toBe(true);
  expect(wheel(true)).toBe(false);

  for (const name of ["gesturestart", "gesturechange"]) {
    expect(document.body.dispatchEvent(new Event(name, { cancelable: true, bubbles: true }))).toBe(false);
  }

  dispose();
  expect(wheel(true)).toBe(true);
});

it("reloads the shell exactly once across repeated version events and reconnects", () => {
  const events = new EventTarget();
  const close = vi.fn();
  const invoke = vi.fn(() => Promise.resolve());
  window.__malleableShell = { invoke, subscribe: () => () => undefined };
  vi.stubGlobal(
    "EventSource",
    class {
      constructor(url: string) {
        expect(url).toBe("/api/shell-reload");
      }
      addEventListener = events.addEventListener.bind(events);
      close = close;
    },
  );
  const version = (data: string) => events.dispatchEvent(new MessageEvent("version", { data }));
  watchShellVersion(() => void window.__malleableShell?.invoke("window.reloadShell", {}));
  version("abc");
  version("abc");
  expect(invoke).not.toHaveBeenCalled();
  version("def");
  version("ghi");
  expect(close).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledExactlyOnceWith("window.reloadShell", {});
  vi.unstubAllGlobals();
  delete window.__malleableShell;
});

it.live("shares one version stream across native windows and gives late arrivals the latest version", () =>
  Effect.gen(function* () {
    const events = new EventTarget();
    const close = vi.fn();
    const connected = vi.fn();
    vi.stubGlobal(
      "EventSource",
      class {
        constructor(url: string) {
          connected(url);
        }
        addEventListener = events.addEventListener.bind(events);
        close = close;
      },
    );
    vi.stubGlobal(
      "SharedWorker",
      class {
        readonly port: MessagePort;

        constructor() {
          const channel = new MessageChannel();
          this.port = channel.port1;
          window.dispatchEvent(new MessageEvent("connect", { ports: [channel.port2] }));
        }
      },
    );

    const changed = vi.fn();
    const version = (data: string) => events.dispatchEvent(new MessageEvent("version", { data }));
    const stop = watchShellVersion(changed);
    version("first");

    for (let i = 0; i < 7; i++) {
      watchShellVersion(changed);
    }

    expect(connected).toHaveBeenCalledExactlyOnceWith("/api/shell-reload");
    stop();
    version("second");
    yield* Effect.promise(() =>
      vi.waitFor(() => {
        expect(changed).toHaveBeenCalledTimes(7);
        expect(close).toHaveBeenCalledOnce();
      }),
    );
    vi.unstubAllGlobals();
  }),
);

it.each(["squishy-shell:", "chrome-untrusted:", "file:"])(
  "skips both reload transports on %s",
  (protocol) => {
    const transport = vi.fn();
    vi.stubGlobal("location", { protocol });
    vi.stubGlobal("SharedWorker", transport);
    vi.stubGlobal("EventSource", transport);

    try {
      watchShellVersion(vi.fn())();
      expect(transport).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it.live("the startup watchdog offers stock recovery even if Settings cannot mount", () =>
  Effect.gen(function* () {
    const root = document.createElement("div");
    root.id = "browser";
    document.body.append(root);
    const invoke = vi.fn(() => Promise.resolve({ ok: true }));
    window.__malleableShell = { invoke, subscribe: () => () => undefined };

    try {
      yield* Effect.promise(() => import("../src/watchdog.ts"));
      window.dispatchEvent(new Event("unhandledrejection"));
      const banner = document.getElementById("malleable-safe-fallback");
      const button = banner?.querySelectorAll("button").item(1);
      expect(button?.textContent).toBe("Recover Stock UI");
      button?.click();
      yield* Effect.promise(() => vi.waitFor(() => expect(button?.textContent).toBe("Stock UI restored")));
      expect(invoke).toHaveBeenCalledExactlyOnceWith("shell.resetToStockUi", {});
      root.append(document.createElement("main"));
      yield* Effect.promise(() => vi.waitFor(() => expect(banner?.isConnected).toBe(false)));
    } finally {
      root.remove();
      delete window.__malleableShell;
    }
  }),
);

// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { Shell, pageRole } from "../src/index.ts";

afterEach(() => {
  document.body.replaceChildren();
  delete window.__malleableShell;
  vi.unstubAllGlobals();
});

it("names each shell page's part in the native layout", () => {
  expect(pageRole({ pathname: "/", search: "" })).toBe("base");
  expect(pageRole({ pathname: "/index.html", search: "?bus=x" })).toBe("base");
  expect(pageRole({ pathname: "/", search: "?layer=overlay" })).toBe("overlay");
  expect(pageRole({ pathname: "/chrome/titlebar", search: "?tabId=1&bus=malleable-shell" })).toBe("none");
  expect(pageRole({ pathname: "/terminal", search: "?machine=desk" })).toBe("none");
});

it("a window titlebar page never sends a layout, even when Layer 2 broadcasts its overlays", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      // Every native titlebar used to answer Layer 2's broadcasts with an empty layout, removing every pane.
      history.replaceState(null, "", "/chrome/titlebar?tabId=7&bus=malleable-shell");
      const frames = vi.fn((_callback: FrameRequestCallback) => 0);
      vi.stubGlobal("requestAnimationFrame", frames);
      const invoke = vi.fn(() => Promise.resolve());
      window.__malleableShell = { invoke, subscribe: () => () => undefined };
      Shell.registerShellElements();

      const pane = document.createElement("malleable-pane");
      pane.setAttribute("tab", "7");
      const overlay = document.createElement("malleable-overlay");
      overlay.setAttribute("open", "");
      document.body.append(pane, overlay);

      // A second listener shows when the broadcast has been delivered to every page.
      const layer2 = new BroadcastChannel("malleable-shell-overlay-rects");
      const witness = new BroadcastChannel("malleable-shell-overlay-rects");
      const delivered = Promise.withResolvers<void>();
      witness.addEventListener("message", () => delivered.resolve());
      layer2.postMessage({ rects: [{ x: 1, y: 2, width: 3, height: 4 }] });
      window.dispatchEvent(new Event("resize"));
      pane.setAttribute("z", "3");
      yield* Effect.promise(() => delivered.promise);
      layer2.close();
      witness.close();

      expect(frames).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalledWith("shell.setLayout", expect.anything());
    }),
  ));

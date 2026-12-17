// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { Effect, Queue, Schema as S } from "effect";
import { Shell, Layout, type ShellEvent } from "../src/index.ts";

afterEach(() => {
  document.body.replaceChildren();
  delete window.__malleableShell;
  vi.unstubAllGlobals();
});

it("coalesces pane geometry, chrome, overlay hit regions and disconnects", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const layouts = yield* Queue.unbounded<Layout>();
      const listeners = new Set<(event: ShellEvent) => void>();
      vi.stubGlobal("requestAnimationFrame", vi.fn());
      window.__malleableShell = {
        invoke(method, params) {
          if (method === "shell.setLayout" && S.is(Layout)(params)) {
            Queue.offerUnsafe(layouts, params);
          }

          return Promise.resolve();
        },
        subscribe(listener) {
          listeners.add(listener);

          return () => listeners.delete(listener);
        },
      };
      Shell.registerShellElements();
      const original = customElements.get("malleable-pane");
      Shell.registerShellElements();
      expect(customElements.get("malleable-pane")).toBe(original);

      const pane = document.createElement("malleable-pane");
      pane.setAttribute("tab", "t1");
      pane.setAttribute("z", "7");
      pane.setAttribute("radius", "15");
      pane.setAttribute("shadow", "");
      pane.setAttribute("chrome", "/title");
      const measure = vi.fn(() => new DOMRect(10, 22, 600, 480));
      pane.getBoundingClientRect = measure;
      const overlay = document.createElement("malleable-overlay");
      overlay.getBoundingClientRect = () => new DOMRect(20, 55, 145, 280);
      document.body.append(pane, overlay);
      overlay.setAttribute("open", "");
      window.dispatchEvent(new Event("resize"));
      expect(measure).not.toHaveBeenCalled();
      yield* Effect.promise(() => Promise.resolve());
      expect(measure).toHaveBeenCalledOnce();
      expect(requestAnimationFrame).not.toHaveBeenCalled();
      const initial = yield* Queue.take(layouts);
      expect(initial).toEqual({
        panes: [
          {
            tabId: "t1",
            bounds: { x: 10, y: 22, width: 600, height: 480 },
            zIndex: 7,
            cornerRadius: 15,
            shadow: true,
            visible: true,
            chromeUrl: "/title",
            chromeHeight: 32,
          },
        ],
        overlayRects: [{ x: 20, y: 55, width: 145, height: 280 }],
      });
      expect(pane.shadowRoot?.querySelector("iframe")).toBeNull();

      const focus = vi.fn();
      const drag = vi.fn();
      const dismiss = vi.fn();
      pane.addEventListener("pane-focus", focus);
      pane.addEventListener("pane-drag", drag);
      overlay.addEventListener("overlay-dismiss", dismiss);
      pane.dispatchEvent(new PointerEvent("pointerdown"));
      expect(dismiss).toHaveBeenCalledOnce();
      dismiss.mockClear();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

      for (const send of listeners) {
        send(Shell.Event.cases.PaneDragDelta.make({ tabId: "t1", phase: "move", dx: 2, dy: 4 }));
      }

      expect(focus).toHaveBeenCalledOnce();
      expect(drag).toHaveBeenCalledOnce();
      expect(dismiss).toHaveBeenCalledOnce();
      overlay.removeAttribute("open");
      expect((yield* Queue.take(layouts)).overlayRects).toEqual([]);
      pane.setAttribute("chrome-height", "39");
      pane.hidden = true;
      const hidden = yield* Queue.take(layouts);
      expect(hidden).toMatchObject({ panes: [{ visible: false, chromeHeight: 39 }], overlayRects: [] });
      pane.remove();
      overlay.remove();
      const removed = yield* Queue.take(layouts);
      expect(removed).toEqual({ panes: [], overlayRects: [] });
      expect(listeners.size).toBe(0);
    }),
  ));

it("updates a browser iframe on navigation and routes registered accelerators", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      Shell.registerShellElements();
      expect(Shell.isNativeShell()).toBe(false);
      const tab = yield* Effect.promise(() => Shell.invoke("tabs.create", { url: "about:blank" }));
      const pane = document.createElement("malleable-pane");
      pane.setAttribute("tab", tab.id);
      document.body.append(pane);
      const frame = () => pane.shadowRoot?.querySelector("iframe");
      yield* Effect.promise(() => vi.waitFor(() => expect(frame()?.src).toBe("about:blank")));
      yield* Effect.promise(() => Shell.invoke("tabs.navigate", { tabId: tab.id, url: "about:blank#one" }));
      expect(frame()?.src).toBe("about:blank#one");
      yield* Effect.promise(() => Shell.invoke("tabs.navAction", { tabId: tab.id, action: "back" }));
      expect(frame()?.src).toBe("about:blank");
      const drag = vi.fn();
      pane.addEventListener("pane-drag", drag);
      pane.dispatchEvent(new PointerEvent("pointerdown", { clientX: 5, clientY: 10 }));
      pane.dispatchEvent(new PointerEvent("pointermove", { clientX: 7, clientY: 16 }));
      pane.dispatchEvent(new PointerEvent("pointerup", { clientX: 7, clientY: 16 }));
      expect(drag).toHaveBeenCalledTimes(3);
      expect(drag).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ detail: expect.objectContaining({ phase: "move", dx: 2, dy: 6 }) }),
      );
      pane.setAttribute("chrome", "about:blank#title");
      pane.setAttribute("chrome-height", "45");
      yield* Effect.promise(() => Shell.invoke("tabs.setPinned", { tabId: tab.id, pinned: true }));
      expect(pane.shadowRoot?.querySelectorAll("iframe")).toHaveLength(2);
      expect(pane.shadowRoot?.querySelector("iframe")?.style.height).toBe("45px");

      const captured: string[] = [];

      const stop = Shell.subscribe((event) => {
        if (Shell.Event.guards.Accelerator(event)) {
          captured.push(event.id);
        }
      });

      const key = () =>
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true }));

      yield* Effect.promise(() =>
        Shell.invoke("shortcuts.register", { id: "search", accelerator: "Ctrl+K" }),
      );
      expect(key()).toBe(false);
      yield* Effect.promise(() => Shell.invoke("shortcuts.unregister", { id: "search" }));
      expect(key()).toBe(true);
      expect(captured).toEqual(["search"]);
      stop();
      yield* Effect.promise(() => Shell.invoke("tabs.close", { tabId: tab.id }));
      expect(frame()).toBeNull();
    }),
  ));

it("sends a layout only when it changed, and ignores text and child churn such as a clock", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const layouts = yield* Queue.unbounded<Layout>();

      window.__malleableShell = {
        invoke(method, params) {
          if (method === "shell.setLayout" && S.is(Layout)(params)) {
            Queue.offerUnsafe(layouts, params);
          }

          return Promise.resolve();
        },
        subscribe: () => () => undefined,
      };

      Shell.registerShellElements();

      const clock = document.createElement("time");
      const pane = document.createElement("malleable-pane");
      pane.setAttribute("tab", "t1");
      const measure = vi.fn(() => new DOMRect(0, 0, 800, 600));
      pane.getBoundingClientRect = measure;
      document.body.append(clock, pane);
      yield* Effect.promise(() => Promise.resolve());
      const first = yield* Queue.take(layouts);
      expect(first.panes[0]?.bounds.width).toBe(800);

      // A clock tick, a spinner and a title change don't move a pane, so they schedule nothing.
      // Observers are told together, so once the witness hears of the change the shell has too.
      const witnessed = Promise.withResolvers<void>();
      const witness = new MutationObserver(() => witnessed.resolve());
      witness.observe(document.body, { childList: true, characterData: true, subtree: true });
      clock.textContent = "9:41";
      clock.append(document.createElement("i"));
      yield* Effect.promise(() => witnessed.promise);
      witness.disconnect();
      expect(measure).toHaveBeenCalledOnce();

      // A resize that leaves every pane where it was sends nothing: the next layout sent is the real change.
      window.dispatchEvent(new Event("resize"));
      yield* Effect.promise(() => Promise.resolve());
      expect(measure).toHaveBeenCalledTimes(2);
      pane.getBoundingClientRect = () => new DOMRect(0, 0, 640, 600);
      window.dispatchEvent(new Event("resize"));
      yield* Effect.promise(() => Promise.resolve());
      const second = yield* Queue.take(layouts);
      expect(second.panes[0]?.bounds.width).toBe(640);
      pane.remove();
      clock.remove();
      yield* Effect.promise(() => Promise.resolve());
    }),
  ));

it("reapplies unchanged panes once when stock chrome returns the tabs", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const listeners = new Set<(event: ShellEvent) => void>();
      const layouts = yield* Queue.unbounded<Layout>();
      window.__malleableShell = {
        invoke(method, params) {
          if (method === "shell.setLayout" && S.is(Layout)(params)) {
            Queue.offerUnsafe(layouts, params);
          }

          return Promise.resolve();
        },
        subscribe(listener) {
          listeners.add(listener);

          return () => listeners.delete(listener);
        },
      };
      Shell.registerShellElements();
      const pane = document.createElement("malleable-pane");
      pane.setAttribute("tab", "first");
      pane.getBoundingClientRect = () => new DOMRect(0, 0, 610, 400);
      document.body.append(pane);
      const initial = yield* Queue.take(layouts);
      expect(initial.panes[0]?.tabId).toBe("first");

      const change = (shellUiActive: boolean) => {
        const event = Shell.Event.cases.WindowStateChanged.make({
          state: {
            bounds: { x: 0, y: 0, width: 610, height: 400 },
            focused: true,
            fullscreen: false,
            maximized: false,
            displays: [],
            theme: "light",
            accentColor: "#444",
            shellUiActive,
          },
        });

        for (const notify of listeners) {
          notify(event);
        }
      };

      change(false);
      pane.setAttribute("tab", "second");
      yield* Effect.promise(() => Promise.resolve());
      const hiddenCount = yield* Queue.size(layouts);
      expect(hiddenCount).toBe(0);
      pane.setAttribute("tab", "first");
      change(true);
      const restored = yield* Queue.take(layouts);
      expect(restored).toEqual(initial);
      change(true);
      window.dispatchEvent(new Event("resize"));
      yield* Effect.promise(() => Promise.resolve());
      const redundantCount = yield* Queue.size(layouts);
      expect(redundantCount).toBe(0);
      pane.remove();
      expect(listeners.size).toBe(0);
    }),
  ));

it("fires a ⇧ shortcut once, when its key is pressed, and never for the bare modifier", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const bridge = Shell.createBrowserBridge();
      const fired: string[] = [];

      const stop = bridge.subscribe((event) => {
        if (Shell.Event.guards.Accelerator(event)) {
          fired.push(event.id);
        }
      });

      yield* Effect.promise(() =>
        bridge.invoke("shortcuts.register", { id: "newTab", accelerator: "CmdOrCtrl+T" }),
      );

      yield* Effect.promise(() =>
        bridge.invoke("shortcuts.register", { id: "reopenTab", accelerator: "CmdOrCtrl+Shift+T" }),
      );

      yield* Effect.promise(() =>
        bridge.invoke("shortcuts.register", { id: "sidebar", accelerator: "CmdOrCtrl+Shift+S" }),
      );

      const press = (key: string, shiftKey: boolean) =>
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key, ctrlKey: true, shiftKey, cancelable: true }),
        );

      // Holding Ctrl, then ⇧, then S: the ⇧ alone is not the shortcut.
      expect(press("Control", false)).toBe(true);
      expect(press("Shift", true)).toBe(true);
      expect(press("S", true)).toBe(false);
      expect(press("T", true)).toBe(false);
      expect(press("t", false)).toBe(false);
      expect(fired).toEqual(["sidebar", "reopenTab", "newTab"]);
      stop();
    }),
  ));

it("sends a pane's window and content insets only when it has them, and draws full-frame chrome around the page", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const layouts = yield* Queue.unbounded<Layout>();
      window.__malleableShell = {
        invoke(method, params) {
          if (method === "shell.setLayout" && S.is(Layout)(params)) {
            Queue.offerUnsafe(layouts, params);
          }

          return Promise.resolve();
        },
        subscribe: () => () => undefined,
      };
      Shell.registerShellElements();

      const framed = document.createElement("malleable-pane");
      framed.setAttribute("tab", "t1");
      framed.setAttribute("window", "w2");
      framed.setAttribute("chrome", "/chrome/window?window=w2");
      framed.setAttribute("chrome-height", "40");
      framed.setAttribute("insets", "40 0 0 220");
      framed.getBoundingClientRect = () => new DOMRect(100, 110, 900, 600);
      const plain = document.createElement("malleable-pane");
      plain.setAttribute("tab", "t2");
      // A malformed `insets` is left out rather than sent half-read.
      plain.setAttribute("insets", "40 nope");
      plain.getBoundingClientRect = () => new DOMRect(0, 0, 300, 200);
      document.body.append(framed, plain);

      const [first, second] = (yield* Queue.take(layouts)).panes;
      expect(first).toEqual({
        tabId: "t1",
        bounds: { x: 100, y: 110, width: 900, height: 600 },
        zIndex: 0,
        cornerRadius: 0,
        shadow: false,
        visible: true,
        windowId: "w2",
        contentInsets: { top: 40, right: 0, bottom: 0, left: 220 },
        chromeUrl: "/chrome/window?window=w2",
        chromeHeight: 40,
      });
      // A pane without a window or insets sends the layout a host from before windows knows.
      expect(second).toEqual({
        tabId: "t2",
        bounds: { x: 0, y: 0, width: 300, height: 200 },
        zIndex: 0,
        cornerRadius: 0,
        shadow: false,
        visible: true,
      });
      expect(S.is(Shell.PaneLayout)(first)).toBe(true);
    }),
  ));

it("a browser page with no native host draws the chrome page around an inset page", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const restore = Shell.setShellBridge(Shell.createBrowserBridge());
      Shell.registerShellElements();

      const tab = yield* Effect.promise(() =>
        Shell.invoke("tabs.create", { url: "about:blank#page", contextId: "default" }),
      );

      const pane = document.createElement("malleable-pane");
      pane.setAttribute("tab", tab.id);
      pane.setAttribute("chrome", "about:blank#titlebar");
      pane.setAttribute("chrome-height", "40");
      pane.setAttribute("insets", "40 0 0 220");
      document.body.append(pane);

      yield* Effect.promise(() =>
        vi.waitFor(() => expect(pane.shadowRoot?.querySelectorAll("iframe")).toHaveLength(2)),
      );
      const [chrome, page] = pane.shadowRoot?.querySelectorAll("iframe") ?? [];
      expect(chrome?.src).toBe("about:blank#titlebar");
      expect(page?.src).toBe("about:blank#page");
      expect(chrome?.style.position).toBe("absolute");
      expect(chrome?.style.height).toBe("100%");
      expect(page?.style.top).toBe("40px");
      expect(page?.style.left).toBe("220px");

      // Without insets the chrome page is a strip above the page, as before.
      pane.removeAttribute("insets");
      yield* Effect.promise(() => vi.waitFor(() => expect(chrome?.style.height).toBe("40px")));
      expect(page?.style.height).toBe("calc(100% - 40px)");
      restore();
    }),
  ));

it.each(["resolve", "reject"] as const)("drains only the latest bounds after a slow layout (%s)", (outcome) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const first = Promise.withResolvers<void>();
      const calls: number[] = [];
      const started = Promise.withResolvers<void>();
      const drained = Promise.withResolvers<void>();
      const error = vi.fn();
      document.addEventListener("shell-error", error);
      window.__malleableShell = {
        invoke(method, params) {
          if (method === "shell.setLayout" && S.is(Layout)(params)) {
            calls.push(params.panes[0]?.bounds.x ?? -1);

            if (calls.length === 1) {
              started.resolve();

              return first.promise;
            }

            drained.resolve();
          }

          return Promise.resolve();
        },
        subscribe: () => () => undefined,
      };
      Shell.registerShellElements();
      const pane = document.createElement("malleable-pane");
      let x = 0;
      const measure = vi.fn(() => new DOMRect(x, 0, 800, 600));
      pane.getBoundingClientRect = measure;
      pane.setAttribute("tab", "t1");
      document.body.append(pane);
      yield* Effect.promise(() => started.promise);

      for (let step = 1; step <= 10; step++) {
        x = step;
        window.dispatchEvent(new Event("resize"));
        yield* Effect.promise(() => Promise.resolve());
      }

      expect(measure).toHaveBeenCalledTimes(11);
      expect(calls).toEqual([0]);

      if (outcome === "resolve") {
        first.resolve();
      } else {
        first.reject(new Error("host busy"));
      }

      yield* Effect.promise(() => drained.promise);
      expect(calls).toEqual([0, 10]);
      expect(error).toHaveBeenCalledTimes(outcome === "resolve" ? 0 : 1);
      document.removeEventListener("shell-error", error);
    }),
  ),
);

it("declares the active slot without measuring panes and restores explicit layouts when undocked", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const layouts = yield* Queue.unbounded<Layout>();
      window.__malleableShell = {
        invoke(method, params) {
          if (method === "shell.setLayout" && S.is(Layout)(params)) {
            Queue.offerUnsafe(layouts, params);
          }

          return Promise.resolve();
        },
        subscribe: () => () => undefined,
      };
      Shell.registerShellElements();
      const host = document.createElement("malleable-layout");
      const pane = document.createElement("malleable-pane");
      pane.setAttribute("tab", "a");
      const measure = vi.fn(() => new DOMRect(40, 20, 400, 300));
      pane.getBoundingClientRect = measure;

      const slot = (left: number, top: number) => ({
        insets: { left, top, right: 0, bottom: 0 },
        hideOnBlank: true,
        visible: true,
        shadow: false,
        cornerRadius: 0,
      });

      const encode = S.encodeEffect(S.fromJsonString(Shell.ActivePaneSlot));

      const set = (left: number, top: number) =>
        encode(slot(left, top)).pipe(Effect.map((text) => host.setAttribute("active-pane", text)));

      yield* set(220, 40);
      document.body.append(host, pane);
      const initial = yield* Queue.take(layouts);
      expect(initial).toEqual({
        activePane: slot(220, 40),
        panes: [],
        overlayRects: [],
        overlayFullWindow: false,
      });
      yield* set(300, 70);
      expect((yield* Queue.take(layouts)).activePane).toEqual(slot(300, 70));
      const editor = document.createElement("malleable-overlay");
      editor.setAttribute("open", "");
      editor.getBoundingClientRect = () => new DOMRect(280, 5, 540, 30);
      document.body.append(editor);
      host.setAttribute("overlay-focus", "");
      const focused = yield* Queue.take(layouts);
      expect(focused).toEqual({
        activePane: slot(300, 70),
        panes: [],
        overlayRects: [{ x: 280, y: 5, width: 540, height: 30 }],
        overlayFullWindow: false,
        focusTarget: { kind: "overlay" },
      });
      host.removeAttribute("overlay-focus");
      expect((yield* Queue.take(layouts)).focusTarget).toBeUndefined();
      editor.remove();
      pane.setAttribute("tab", "b");
      host.setAttribute("overlay-full-window", "");
      const full = yield* Queue.take(layouts);
      expect(full).toEqual({
        activePane: slot(300, 70),
        panes: [],
        overlayRects: [],
        overlayFullWindow: true,
        focusTarget: { kind: "overlay" },
      });
      expect(measure).not.toHaveBeenCalled();
      host.removeAttribute("active-pane");
      host.removeAttribute("overlay-full-window");
      const explicit = yield* Queue.take(layouts);
      expect(explicit).toMatchObject({
        activePane: null,
        overlayFullWindow: false,
        panes: [{ tabId: "b", visible: true }],
      });
      expect(explicit.focusTarget).toBeUndefined();
      expect(measure).toHaveBeenCalledOnce();
    }),
  ));

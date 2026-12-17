// @vitest-environment happy-dom
import { expect, it } from "@effect/vitest";
import { Array as Arr, Effect, Fiber, Layer, Option } from "effect";
import { BrowserHost } from "effect/ui/html";
import { vi } from "vitest";
import { Shell } from "@squishy/shell";
import { ShellApp } from "../src/app.ts";

import { busLayer } from "../src/bus.ts";
import { Overlay } from "../src/overlay.ts";
import { contexts, memoryWorkspace, recordingBridge } from "./support.ts";

const query = <E extends Element>(selector: string, root: ParentNode = document) =>
  Option.getOrThrow(Option.fromNullishOr(root.querySelector<E>(selector)));

const waitFor = (check: () => void) => Effect.promise(() => vi.waitFor(check));

const click = (label: string) => query<HTMLButtonElement>(`[aria-label="${label}"]`).click();

const mountLayers = (bus: string) =>
  Effect.gen(function* () {
    const layer0 = document.createElement("div");
    const layer2 = document.createElement("div");
    document.body.append(layer0, layer2);

    const base = Layer.mergeAll(Shell.layer, busLayer(bus));

    const props = {
      viewport: { width: 1280, height: 900 },
      origin: location.origin,
      native: false,
      bus,
    };

    const workspace = memoryWorkspace();

    const app = BrowserHost.mount(ShellApp, props, layer0, { head: false }).pipe(
      Layer.provide([base, workspace.layer]),
    );

    const overlay = BrowserHost.mount(
      Overlay,
      { viewport: props.viewport, origin: location.origin, standalone: false },
      layer2,
      { head: false },
    ).pipe(Layer.provide(base));

    const running = yield* Layer.merge(app, overlay).pipe(Layer.launch, Effect.forkScoped);

    return { running, layer0, layer2, workspace };
  });

it.live("preview panes retain their frames through sidebar changes while overlays take focus", () =>
  Effect.gen(function* () {
    Shell.registerShellElements();
    const restore = Shell.setShellBridge(Shell.createBrowserBridge());
    yield* Effect.addFinalizer(() => Effect.sync(restore));

    const work = yield* Effect.promise(() =>
      Shell.invoke("tabs.create", { url: "about:blank#work", contextId: contexts.work }),
    );

    yield* Effect.promise(() =>
      Shell.invoke("tabs.create", {
        url: "about:blank#notes",
        contextId: contexts.personal,
        active: false,
      }),
    );

    const bus = "dom-test-" + work.id;
    const { running, layer0, layer2 } = yield* mountLayers(bus);
    yield* waitFor(() => expect(document.querySelectorAll("malleable-pane")).toHaveLength(2));
    const pane = query<HTMLElement>(`malleable-pane[tab="${work.id}"]`);
    yield* waitFor(() => expect(pane.shadowRoot?.querySelector("iframe")?.src).toBe("about:blank#work"));
    const frame = pane.shadowRoot?.querySelector("iframe");
    expect(pane.hidden).toBe(false);
    expect(query<HTMLElement>(`malleable-pane:not([tab="${work.id}"])`).hidden).toBe(true);

    expect(pane.hasAttribute("chrome")).toBe(false);
    expect(pane.hasAttribute("window")).toBe(false);
    click("Hide sidebar");
    yield* waitFor(() => expect(layer0.querySelector(".sidebar")).toBeNull());
    expect(pane.shadowRoot?.querySelector("iframe")).toBe(frame);
    click("Show sidebar");
    expect(document.querySelectorAll(".browser-window")).toHaveLength(1);
    expect(document.querySelectorAll(".os-bar")).toHaveLength(0);

    const spotlight = query<HTMLElement>("malleable-overlay.spotlight-layer");
    expect(spotlight.hasAttribute("open")).toBe(false);

    for (const name of ["Appearance", "Search (⌘K)", "Toggle Bookmarks Bar"]) {
      expect(layer0.querySelector(`.topbar [aria-label="${name}"]`)).toBeNull();
    }

    click("Address and search bar");
    yield* waitFor(() => expect(layer2.querySelector(".omnibox-card input:focus")).not.toBeNull());
    const editor = query<HTMLInputElement>(".omnibox-card input", layer2);
    editor.value = "https://unsubmitted.example/";
    editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
    const iframe = Option.getOrThrow(Option.fromNullishOr(frame));
    iframe.focus();
    yield* waitFor(() => expect(layer2.querySelector(".omnibox-card")).toBeNull());
    expect(pane.shadowRoot?.activeElement).toBe(iframe);
    expect(iframe.src).toBe(work.url);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    yield* waitFor(() => expect(spotlight.hasAttribute("open")).toBe(true));
    yield* waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("Spotlight search"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    yield* waitFor(() => expect(spotlight.hasAttribute("open")).toBe(false));

    yield* Fiber.interrupt(running);
    expect(document.querySelectorAll("malleable-pane")).toHaveLength(0);
    layer0.remove();
    layer2.remove();
  }),
);

it.live("the Extensions popover shares pins with the toolbar and anchors actions to its button", () =>
  Effect.gen(function* () {
    Shell.registerShellElements();

    const extension = {
      id: "lock",
      name: "Passwords",
      enabled: true,
      pinned: true,
      badgeText: "2",
      badgeColor: "#365bc9",
      iconDataUrl: "",
      hasPopup: true,
      version: "1",
    };

    const extensions = [
      { ...extension, id: "off", name: "Disabled", enabled: false },
      extension,
      { ...extension, id: "read", name: "Reader", pinned: false },
    ];

    const { install, calls, emit } = recordingBridge({
      "extensions.list": () => extensions,
      "extensions.triggerAction": () => undefined,
    });

    yield* install;

    const tab = yield* Effect.promise(() =>
      Shell.invoke("tabs.create", { url: "about:blank#work", contextId: contexts.work }),
    );

    const { layer0, layer2, workspace } = yield* mountLayers("extensions-test");
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        layer0.remove();
        layer2.remove();
      }),
    );

    const pinned = () =>
      Array.from(layer0.querySelectorAll(".extension"), (item) => item.getAttribute("aria-label"));

    yield* waitFor(() => expect(pinned()).toEqual(["Passwords"]));
    const button = query<HTMLButtonElement>('button[aria-label="Extensions"]', layer0);
    expect(button.title).toBe("Extensions");
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(1080, 6, 28, 28));
    const panel = () => layer2.querySelector("malleable-overlay.extensions-panel[open]");

    const show = () => {
      query<HTMLButtonElement>('button[aria-label="Extensions"]', layer0).click();

      return waitFor(() => expect(panel()).not.toBeNull());
    };

    yield* show();
    yield* waitFor(() => expect(layer2.querySelectorAll(".extension-row")).toHaveLength(3));
    expect(
      Array.from(layer2.querySelectorAll(".extension-action"), (item) => item.getAttribute("aria-label")),
    ).toEqual(["Passwords", "Reader", "Disabled"]);
    expect(query<HTMLButtonElement>('[aria-label="Disabled"]', layer2).disabled).toBe(true);
    expect(layer2.querySelector('[aria-label="Unpin Disabled"]')).toBeNull();
    click("Pin Reader");
    yield* waitFor(() => expect(pinned()).toEqual(["Passwords", "Reader"]));
    click("Unpin Passwords");
    yield* waitFor(() => expect(pinned()).toEqual(["Reader"]));
    yield* waitFor(() => expect(workspace.latest()?.pinnedExtensions).toEqual({ read: true, lock: false }));
    query<HTMLButtonElement>('[aria-label="Passwords"]', layer2).click();
    yield* waitFor(() =>
      expect(calls).toContainEqual({
        method: "extensions.triggerAction",
        params: { extensionId: "lock", tabId: tab.id, anchor: { x: 1080, y: 6, width: 28, height: 28 } },
      }),
    );
    expect(panel()).toBeNull();
    yield* show();
    click("Details for Reader");

    const created = (url: string) => ({
      method: "tabs.create",
      params: { url, contextId: "default", active: true },
    });

    yield* waitFor(() => expect(calls).toContainEqual(created("chrome://extensions/?id=read")));
    yield* show();
    click("Manage Extensions");
    yield* waitFor(() => expect(calls).toContainEqual(created("chrome://extensions")));
    yield* show();
    click("Manage Extensions");
    yield* waitFor(() => expect(panel()).toBeNull());
    const tabs = yield* Effect.promise(() => Shell.invoke("tabs.list", {}));
    const managers = Arr.filter(tabs, (item) => item.url === "chrome://extensions");
    expect(managers).toHaveLength(1);
    yield* waitFor(() =>
      expect(calls).toContainEqual({ method: "tabs.focus", params: { tabId: managers[0]?.id } }),
    );
    query(".extension", layer0).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    yield* waitFor(() => expect(layer2.textContent).toContain("Manage extension"));
    query<HTMLElement>('[role="menuitem"]', layer2).click();
    yield* waitFor(() => expect(pinned()).toEqual([]));
    extensions.length = 0;
    emit(Shell.Event.cases.ExtensionUpdated.make({ extensions }));
    yield* show();
    yield* waitFor(() => expect(layer2.textContent).toContain("No extensions installed"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    yield* waitFor(() => expect(panel()).toBeNull());
  }),
);

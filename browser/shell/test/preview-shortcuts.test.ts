// @vitest-environment happy-dom
import { expect, it } from "@effect/vitest";
import { Array, Effect, Layer, Option } from "effect";
import { BrowserHost } from "effect/ui/html";
import { vi } from "vitest";
import { Shell } from "@squishy/shell";
import { ShellApp } from "../src/app.ts";
import { Overlay } from "../src/overlay.ts";
import { Bus } from "../src/bus.ts";
import { memoryBus, memoryWorkspace, recordingBridge } from "./support.ts";

const waitFor = (check: () => void) => Effect.promise(() => vi.waitFor(check));

it.live("the preview handles one sidebar toggle and one tab switch per key press", () =>
  Effect.gen(function* () {
    Shell.registerShellElements();
    const { install, calls } = recordingBridge();
    yield* install;

    const first = yield* Effect.promise(() => Shell.invoke("tabs.create", { url: "about:blank#first" }));
    const second = yield* Effect.promise(() => Shell.invoke("tabs.create", { url: "about:blank#second" }));
    const workspace = memoryWorkspace();
    const bus = yield* memoryBus;
    const root = document.createElement("div");
    document.body.append(root);
    yield* Effect.addFinalizer(() => Effect.sync(() => root.remove()));

    const props = { viewport: { width: 1280, height: 800 }, origin: location.origin, native: false };
    yield* BrowserHost.mount(ShellApp, props, root, { head: false }).pipe(
      Layer.provide([Shell.layer, workspace.layer, bus.layer]),
      Layer.launch,
      Effect.forkScoped,
    );

    yield* waitFor(() => expect(workspace.latest()?.sidebarCollapsed).toBe(false));
    const start = workspace.saves.length;

    const editing = { key: "Tab", ctrlKey: true, bubbles: true, cancelable: true };
    document.dispatchEvent(new KeyboardEvent("keydown", { ...editing, isComposing: true }));
    const claimed = new KeyboardEvent("keydown", editing);
    claimed.preventDefault();
    document.dispatchEvent(claimed);

    for (const key of ["b", "Tab"]) {
      const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }

    const focus = () => Array.filter(calls, (call) => call.method === "tabs.focus");
    yield* waitFor(() => expect(workspace.saves.length).toBeGreaterThan(start));
    yield* waitFor(() => expect(focus().length).toBeGreaterThan(0));
    expect(focus()).toEqual([{ method: "tabs.focus", params: { tabId: first.id } }]);
    expect(workspace.saves.slice(start)).toEqual([expect.objectContaining({ sidebarCollapsed: true })]);
    yield* waitFor(() => expect(root.querySelector(".sidebar")).toBeNull());
    const tabs = yield* Effect.promise(() => Shell.invoke("tabs.list", {}));
    expect(Array.map(tabs, ({ id, active }) => [id, active])).toEqual([
      [first.id, true],
      [second.id, false],
    ]);
  }),
);

it.live("the virtual sidebar keeps a focused row alive, updates it and restores focus after a close", () =>
  Effect.gen(function* () {
    Shell.registerShellElements();
    const { install, emit } = recordingBridge();
    yield* install;

    const pages = yield* Effect.forEach(
      Array.range(1, 120),
      (i) =>
        Effect.promise(() => Shell.invoke("tabs.create", { url: "about:blank#item-" + i, active: i === 1 })),
      { concurrency: 1 },
    );

    const workspace = memoryWorkspace();
    const bus = yield* memoryBus;
    const root = document.createElement("div");
    document.body.append(root);
    yield* Effect.addFinalizer(() => Effect.sync(() => root.remove()));
    const props = { viewport: { width: 1280, height: 800 }, origin: location.origin, native: true };

    yield* BrowserHost.mount(ShellApp, props, root, { head: false }).pipe(
      Layer.provide([Shell.layer, workspace.layer, bus.layer]),
      Layer.launch,
      Effect.forkScoped,
    );

    const selected = () => root.querySelector<HTMLButtonElement>('.tab-main[aria-current="page"]');
    const row = (id: string) => root.querySelector<HTMLElement>('.tab-row[data-key="' + id + '"]');
    const shortcut = (id: string) => emit(Shell.Event.cases.Accelerator.make({ id, accelerator: id }));
    yield* waitFor(() => expect(selected()?.title).toBe(pages[0].url));
    const first = Option.getOrThrow(Option.fromNullishOr(selected()));
    first.focus();
    shortcut("lastTab");
    yield* waitFor(() => expect(selected()?.title).toBe(pages[119].url));
    expect(root.querySelectorAll(".tab-row").length).toBeLessThan(64);
    expect(first.isConnected).toBe(true);
    expect(document.activeElement).toBe(first);
    const renamed = { ...pages[0], title: "Pinned draft", audible: true };
    emit(Shell.Event.cases.TabUpdated.make({ tab: renamed }));
    yield* waitFor(() => expect(first.textContent).toContain("Pinned draft"));
    expect(row(renamed.id)?.querySelector(".tab-main")).toBe(first);
    expect(row(renamed.id)?.querySelector(".audio")?.getAttribute("aria-label")).toBe("Mute Pinned draft");

    const close = Option.getOrThrow(
      Option.fromNullishOr(row(pages[119].id)?.querySelector<HTMLButtonElement>(".close")),
    );

    close.focus();
    close.click();
    yield* waitFor(() => expect(selected()?.title).toBe(pages[118].url));
    yield* waitFor(() => expect(row(pages[118].id)?.contains(document.activeElement)).toBe(true));
    expect(row(pages[119].id)).toBeNull();
    shortcut("sidebar");
    yield* waitFor(() => expect(root.querySelector(".sidebar")).toBeNull());
    shortcut("sidebar");
    yield* waitFor(() => expect(selected()?.title).toBe(pages[118].url));
    expect(root.querySelectorAll(".tab-row").length).toBeLessThan(64);
  }),
);

const mountSearch = (root: HTMLElement, bus: Effect.Success<typeof memoryBus>) =>
  Effect.gen(function* () {
    const props = { viewport: { width: 1280, height: 800 }, origin: location.origin, standalone: false };
    const base = document.createElement("div");
    document.body.append(base);
    yield* Effect.addFinalizer(() => Effect.sync(() => base.remove()));
    yield* BrowserHost.mount(ShellApp, { ...props, native: false }, base, { head: false }).pipe(
      Layer.provide([Shell.layer, bus.layer, memoryWorkspace().layer]),
      Layer.launch,
      Effect.forkScoped,
    );
    yield* BrowserHost.mount(Overlay, props, root, { head: false }).pipe(
      Layer.provide([Shell.layer, bus.layer]),
      Layer.launch,
      Effect.forkScoped,
    );
  });

it.live("Tab Search keeps focus when filtering a long list and after closing the last visible row", () =>
  Effect.gen(function* () {
    Shell.registerShellElements();
    const { install, calls, emit } = recordingBridge();
    yield* install;

    const pages = yield* Effect.forEach(
      Array.range(1, 80),
      (i) => Effect.promise(() => Shell.invoke("tabs.create", { url: "about:blank#notes-" + i })),
      { concurrency: 1 },
    );

    const bus = yield* memoryBus;
    const root = document.createElement("div");
    document.body.append(root);
    yield* Effect.addFinalizer(() => Effect.sync(() => root.remove()));

    yield* mountSearch(root, bus);

    yield* waitFor(() => expect(calls).toContainEqual({ method: "tabs.list", params: {} }));

    const open = (id: string) => emit(Shell.Event.cases.Accelerator.make({ id, accelerator: id }));

    const focused = (name: string) =>
      waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe(name));

    open("tabSearch");
    yield* focused("Search tabs");
    open("tabSearch");
    yield* waitFor(() => expect(root.querySelector('[aria-label="Search tabs"]')).toBeNull());
    open("spotlight");
    yield* focused("Spotlight search");
    open("tabSearch");
    yield* focused("Search tabs");

    const input = Option.getOrThrow(
      Option.fromNullishOr(root.querySelector<HTMLInputElement>('[aria-label="Search tabs"]')),
    );

    const type = (value: string) => {
      input.value = value;
      input.dispatchEvent(new InputEvent("input", { bubbles: true, data: value }));
    };

    const selected = () => root.querySelector('[aria-selected="true"]');
    type("unmatched");
    yield* waitFor(() => expect(root.textContent).toContain("No matches."));
    expect(document.activeElement).toBe(input);
    type("");
    yield* waitFor(() => expect(selected()?.textContent).toContain("notes-1"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    yield* waitFor(() => expect(selected()?.textContent).toContain("notes-80"));
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-activedescendant")).toBe(selected()?.id);

    const close = Option.getOrThrow(
      Option.fromNullishOr(
        root.querySelector<HTMLButtonElement>('[aria-label="Close about:blank#notes-80"]'),
      ),
    );

    close.focus();
    close.click();
    yield* waitFor(() =>
      expect(calls).toContainEqual({ method: "tabs.close", params: { tabId: pages[79].id } }),
    );
    yield* waitFor(() => expect(document.activeElement).toBe(input));
    yield* waitFor(() => expect(selected()?.textContent).toContain("notes-79"));
    expect(input.getAttribute("aria-activedescendant")).toBe(selected()?.id);
  }),
);

it.live("closing a different tab keeps the highlighted recent session after the list refreshes", () =>
  Effect.gen(function* () {
    Shell.registerShellElements();
    const { install, calls, emit } = recordingBridge();
    yield* install;

    const create = (label: string) =>
      Effect.promise(() => Shell.invoke("tabs.create", { url: "about:blank#" + label }));

    yield* create("keep");
    const other = yield* create("other");
    const recent = yield* create("restore-me");
    yield* Effect.promise(() => Shell.invoke("tabs.close", { tabId: recent.id }));
    const [session] = yield* Effect.promise(() => Shell.invoke("sessions.recentlyClosed", {}));
    expect(session.url).toBe(recent.url);

    const bus = yield* memoryBus;
    const root = document.createElement("div");
    document.body.append(root);
    yield* Effect.addFinalizer(() => Effect.sync(() => root.remove()));

    yield* mountSearch(root, bus);

    yield* waitFor(() => expect(calls).toContainEqual({ method: "tabs.list", params: {} }));
    emit(Shell.Event.cases.Accelerator.make({ id: "tabSearch", accelerator: "CmdOrCtrl+Shift+A" }));
    yield* waitFor(() => expect(root.textContent).toContain("restore-me"));

    const input = Option.getOrThrow(
      Option.fromNullishOr(root.querySelector<HTMLInputElement>('[aria-label="Search tabs"]')),
    );

    const press = (key: string) =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

    const selected = () => root.querySelector('[aria-selected="true"]');
    press("ArrowUp");
    yield* waitFor(() => expect(selected()?.textContent).toContain("restore-me"));

    const close = Option.getOrThrow(
      Option.fromNullishOr(root.querySelector<HTMLButtonElement>('[aria-label="Close ' + other.url + '"]')),
    );

    close.click();
    yield* waitFor(() => expect(root.querySelectorAll('[data-key^="closed:"]')).toHaveLength(2));
    expect(selected()?.textContent).toContain("restore-me");
    expect(input.getAttribute("aria-activedescendant")).toBe(selected()?.id);
    expect(document.activeElement).toBe(input);
    press("Enter");
    yield* waitFor(() =>
      expect(calls).toContainEqual({ method: "sessions.restore", params: { sessionId: session.sessionId } }),
    );
  }),
);

it.live("Find focuses its input when the shortcut arrives before the selection", () =>
  Effect.gen(function* () {
    Shell.registerShellElements();

    const { install, calls } = recordingBridge({
      "tabs.findInPage": () => undefined,
      "shell.focusLayer": () => undefined,
    });

    yield* install;
    yield* Effect.promise(() => Shell.invoke("tabs.create", { url: "about:blank#first" }));

    const target = yield* Effect.promise(() =>
      Shell.invoke("tabs.create", { url: "about:blank#second", active: false }),
    );

    const { layer, bus, sent } = yield* memoryBus;
    const root = document.createElement("div");
    document.body.append(root);
    yield* Effect.addFinalizer(() => Effect.sync(() => root.remove()));

    const props = { viewport: { width: 1280, height: 800 }, origin: location.origin, standalone: true };
    yield* BrowserHost.mount(Overlay, props, root, { head: false }).pipe(
      Layer.provide([Shell.layer, layer]),
      Layer.launch,
      Effect.forkScoped,
    );
    yield* waitFor(() => expect(sent).toContainEqual(Bus.cases.Hello.make({})));
    yield* waitFor(() => expect(calls).toContainEqual({ method: "tabs.list", params: {} }));
    yield* bus.post(Bus.cases.PageShortcut.make({ id: "find", tabId: target.id }));
    yield* waitFor(() =>
      expect(calls).toContainEqual({ method: "shell.focusLayer", params: { layer: "overlay" } }),
    );
    const field = () => root.querySelector<HTMLInputElement>(".find-bar input");
    expect(field()).toBeNull();
    yield* Effect.promise(() => Shell.invoke("tabs.focus", { tabId: target.id }));
    yield* waitFor(() => expect(document.activeElement === field()).toBe(true));
    const input = Option.getOrThrow(Option.fromNullishOr(field()));
    input.value = "needle";
    input.dispatchEvent(new InputEvent("input", { bubbles: true, data: input.value }));
    yield* waitFor(() =>
      expect(calls).toContainEqual({
        method: "tabs.findInPage",
        params: { tabId: target.id, query: "needle" },
      }),
    );
  }),
);

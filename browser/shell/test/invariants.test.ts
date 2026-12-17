import { expect, it } from "@effect/vitest";
import { Array, Equal, Option, Schema } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { Shell } from "@squishy/shell";
import { ShellApp } from "../src/app.ts";
import { Bus } from "../src/bus.ts";
import { Msg } from "../src/model.ts";
import { watchBar } from "../src/new-tab.ts";
import { Overlay, OverlayMsg } from "../src/overlay.ts";
import { autocompleteUpdate, googleMatch, googleSearch } from "./support.ts";

const props = {
  viewport: { width: 1440, height: 900 },
  origin: "https://shell.test",
  native: true,
  bus: "invariants",
};

const x: Shell.Tab = {
  id: "x",
  windowId: "strip",
  contextId: "default",
  index: 0,
  url: "https://x.com/home",
  title: "X",
  active: true,
  loading: false,
  loadProgress: 1,
  audible: false,
  muted: false,
  pinned: false,
  discarded: false,
  crashed: false,
  canGoBack: false,
  canGoForward: false,
  zoomFactor: 1,
  sslState: "secure",
  lastActiveAt: 0,
};

const blank = (index: number): Shell.Tab => ({
  ...x,
  id: String(index),
  index,
  url: "about:blank",
  title: "",
});

const address = Locator.attr("aria-label", "Address and search bar");

const rows = Locator.and(Locator.className("tab-row"), Locator.className("active"));

/** Advance one input, host event or command completion. Nothing else drains between deliveries. */
function host() {
  const scene = HtmlScene.start(ShellApp, props);
  scene
    .loaded("tabs", [x])
    .loaded("access", { clients: [], pending: [] })
    .keepPending("extensions")
    .keepPending("downloads")
    .keepPending("window");

  const step = (deliver: () => void, stageTitle?: string) => {
    for (const { command } of scene.pending) {
      scene.keepPending(command);
    }

    const previous = scene.queryInfo;
    deliver();

    for (const key of ["history", "bookmarks", "hosting"] as const) {
      const args = Option.getOrUndefined(Array.findFirst(scene.queryInfo, (q) => q.name === key))?.args;

      if (
        args !== undefined &&
        !Equal.equals(Option.getOrUndefined(Array.findFirst(previous, (q) => q.name === key))?.args, args)
      ) {
        scene.keepPending(key);
      }
    }

    scene.expect(rows).toHaveCount(1);
    const label = Locator.textOf(scene.get(Locator.inside(rows, Locator.className("tab-title"))));
    const title = stageTitle ?? label;
    const isBlank = title === "New Tab";
    scene.expect(Locator.className("browser-window")).toHaveAttribute("aria-label", title);
    scene.expect(Locator.tag("malleable-pane")).toHaveCount(0);
    scene
      .expect(Locator.tag("malleable-layout"))
      .toHaveAttribute("active-pane", isBlank ? /"top":70/ : /"top":40/);

    scene.expect(Locator.className("bookmark-bar")).toHaveCount(isBlank ? 1 : 0);

    if (isBlank) {
      scene.expectMount(Locator.className("bookmark-bar"), watchBar({}));
      scene.expect(Locator.className("new-tab")).toHaveCount(1);
    }
  };

  step(() => scene.subscription("shell/initial-tabs", Msg.InitialTabs({ tabs: [x] })));
  const shortcut = (id: string) => step(() => scene.subscription("shell/shortcut", Msg.Shortcut({ id })));

  const changed = (tabs: readonly Shell.Tab[], revision: number) =>
    step(() => scene.subscription("shell/tabs", Msg.TabsChanged({ tabs, revision })));

  const updated = (tab: Shell.Tab, revision: number) =>
    step(() => scene.subscription("shell/tabUpdated", Msg.TabUpdated({ tab, revision })));

  const reply = (tab: Shell.Tab) => step(() => scene.resolve(Shell.CreateTab, tab));

  const overlay = HtmlScene.start(Overlay, {
    viewport: props.viewport,
    origin: props.origin,
    standalone: true,
  });

  overlay.loaded("tabs", [x]);

  const edit = (deliver: () => void) => {
    for (const { command } of overlay.pending) {
      overlay.keepPending(command);
    }

    const args = () =>
      Option.getOrUndefined(Array.findFirst(overlay.queryInfo, (q) => q.name === "suggestions"))?.args;

    const previous = args();
    deliver();

    if (args() !== undefined && !Equal.equals(previous, args())) {
      overlay.keepPending("suggestions");
    }
  };

  const open = (id: string) => {
    if (id === "click") {
      step(() => scene.click(address));
    } else {
      shortcut(id);
    }

    step(() =>
      scene.resolve(
        HtmlCommand.Measure,
        Option.some({ x: 220, y: 5, width: 1000, height: 30, left: 220, right: 1220, top: 5, bottom: 35 }),
      ),
    );

    const args = Option.getOrThrow(Array.findLast(scene.pending, ({ command }) => posted(command.args)))
      .command.args;

    if (!posted(args)) {
      throw new Error("Missing Layer 2 open request");
    }

    edit(() => overlay.subscription("shell/bus", OverlayMsg.Received(args)));
    overlay
      .expect(Locator.className("omnibox-card"))
      .toHaveStyle({ left: "220px", top: "5px", width: "1000px" });
    scene.expect(Locator.tag("input")).toHaveCount(0);
  };

  const type = (draft: string) => edit(() => overlay.type(address, draft));

  const enter = () => {
    edit(() => overlay.keydown(address, "Enter"));

    const args = Option.getOrThrow(Array.findLast(overlay.pending, ({ command }) => done(command.args)))
      .command.args;

    if (!done(args)) {
      throw new Error("Missing omnibox submission");
    }

    step(() => scene.subscription("shell/bus", Msg.Received(args)));
    overlay.expect(address).toBeAbsent();
  };

  return { scene, step, shortcut, changed, updated, reply, overlay, edit, open, type, enter };
}

it("only ordered snapshots can change strip membership, position or activation", () => {
  const { scene, updated, changed } = host();
  updated(x, 1);
  changed([{ ...x, active: false }, blank(1)], 2);
  expect(Locator.textOf(scene.get(rows))).toContain("New Tab");
  updated({ ...x, title: "Updated", windowId: "old", contextId: "other", index: 9, openerTabId: "old" }, 2);
  updated(blank(2), 2);
  changed([x], 1);
  updated(x, 1);
  scene.expect(rows).toHaveText(/New Tab/);
  scene.expect(Locator.className("tab-row")).toHaveCount(2);
});

function permutations<T>(items: readonly T[]): T[][] {
  return items.length === 0
    ? [[]]
    : Array.flatMap(items, (item, index) =>
        Array.map(permutations(Array.remove(items, index)), (tail) => [item, ...tail]),
      );
}

it("⌘T never adopts the old URL across all 24 orders of focus, blur, activation and create reply", () => {
  const orders = permutations(["focus", "blur", "activation", "reply"] as const);
  expect(orders).toHaveLength(24);

  for (const order of orders) {
    const { scene, overlay, open, edit, changed, reply } = host();
    open("focusOmnibox");
    overlay.expect(address).toHaveValue(x.url);
    open("newTab");
    overlay.expect(address).toHaveValue("");

    const actions = {
      focus: () => edit(() => overlay.fireWindow("focus")),
      blur: () => edit(() => overlay.fireWindow("blur")),
      activation: () => changed([{ ...x, active: false }, blank(1)], 2),
      reply: () => reply(blank(1)),
    };

    for (const action of order) {
      actions[action]();
      scene.expect(Locator.tag("malleable-layout")).toHaveAttribute("overlay-focus", "");
      scene.expect(Locator.tag("malleable-layout")).toHaveAttribute("overlay-full-window", false);
      overlay.expect(address).toHaveValue("");
    }
  }
});

it("switching back before the create reply dismisses the new tab editor", () => {
  const { scene, open, changed, reply } = host();
  open("newTab");
  changed([{ ...x, active: false }, blank(1)], 1);
  changed([x, { ...blank(1), active: false }], 2);
  scene.expect(Locator.tag("malleable-layout")).toHaveAttribute("overlay-focus", false);
  scene.expect(Locator.tag("malleable-layout")).toHaveAttribute("overlay-full-window", false);
  reply(blank(1));
  scene.expect(Locator.tag("malleable-layout")).toHaveAttribute("overlay-focus", false);
  scene.expect(Locator.tag("malleable-layout")).toHaveAttribute("overlay-full-window", false);
});

it("clicking through a nonmodal editor releases it without moving focus back to the old tab", () => {
  const { overlay, edit, open, type } = host();
  open("focusOmnibox");
  type("unfinished");
  edit(() => overlay.fireWindow("blur"));
  edit(() => overlay.resolve(HtmlCommand.WaitForPaint, undefined));
  overlay.expect(address).toBeAbsent();
  expect(overlay.pending).toContainEqual(
    expect.objectContaining({
      command: expect.objectContaining({
        args: expect.objectContaining({
          message: expect.objectContaining(Bus.cases.OmniboxDone.make({ version: 1, restoreFocus: false })),
        }),
      }),
    }),
  );
});

it("a window switch preserves an unfinished address and a later editor ignores stale blur", () => {
  const { overlay, edit, open, type } = host();
  open("focusOmnibox");
  type("unfinished");
  edit(() => overlay.fireWindow("blur"));
  edit(() => overlay.subscription("shell/windowState", OverlayMsg.WindowFocus({ focused: false })));
  edit(() => overlay.resolve(HtmlCommand.WaitForPaint, undefined));
  overlay.expect(address).toHaveValue("unfinished");
  edit(() => overlay.subscription("shell/windowState", OverlayMsg.WindowFocus({ focused: true })));
  edit(() => overlay.fireWindow("focus"));
  edit(() => overlay.fireWindow("blur"));
  open("newTab");
  edit(() => overlay.resolve(HtmlCommand.WaitForPaint, undefined));
  overlay.expect(address).toHaveValue("");
});

it("Enter during opening queues the whole draft for the returned ID, even when the snapshot trails it", () => {
  const { scene, overlay, open, edit, reply, type, changed, enter } = host();
  open("newTab");
  let draft = "";

  for (const letter of "example.org") {
    draft += letter;
    type(draft);
    edit(() => overlay.fireWindow("blur"));
    edit(() => overlay.fireWindow("focus"));
    overlay.expect(address).toHaveValue(draft);
  }

  enter();
  expect(Array.some(scene.pending, ({ command }) => command.name === "tabs.navigate")).toBe(false);
  reply(blank(1));
  expect(scene.pending).toContainEqual(
    expect.objectContaining({
      command: expect.objectContaining({
        name: "tabs.navigate",
        args: { tabId: "1", url: "https://example.org" },
      }),
    }),
  );
  changed([{ ...x, active: false }, blank(1)], 2);
  scene.expect(address).toHaveText(/Search or enter address/);
});

const strip = (count: number) => [
  { ...x, active: count === 0 },
  ...Array.makeBy(count, (i) => ({ ...blank(i + 1), active: i === count - 1 })),
];

it("five creates followed by five closes stay consistent before any close reply or snapshot", () => {
  const { scene, shortcut, reply, changed, updated } = host();

  for (let i = 1; i <= 5; i++) {
    shortcut("newTab");
    changed(strip(i), i);
    reply(blank(i));
    scene.expect(address).toHaveText(/Search or enter address/);
  }

  for (let i = 5; i > 0; i--) {
    shortcut("closeTab");
    expect(scene.pending).toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({
          name: "tabs.close",
          args: { tabId: String(i), nextTabId: i === 1 ? "x" : String(i - 1) },
        }),
      }),
    );
    scene.expect(Locator.className("tab-row")).toHaveCount(i);
    scene.expect(address).toHaveText(i === 1 ? /x.com\/home/ : /Search or enter address/);
  }

  expect(Array.some(scene.pending, ({ command }) => command.name === "tabs.focus")).toBe(false);

  for (let i = 4; i >= 0; i--) {
    updated(blank(i + 1), 5);
    changed(strip(i), 10 - i);
    scene.expect(Locator.className("tab-row")).toHaveCount(1);
    scene.expect(address).toHaveText(/x.com\/home/);
  }

  changed(strip(5), 5);
  scene.expect(Locator.className("editing")).toBeAbsent();
  scene.expect(address).toHaveText(/x.com\/home/);
});

it("five closes before any create replies never close the original tab", () => {
  const { scene, shortcut, reply, changed } = host();

  for (let i = 0; i < 5; i++) {
    shortcut("newTab");
  }

  for (let i = 0; i < 5; i++) {
    shortcut("closeTab");
  }

  for (let i = 1; i <= 5; i++) {
    changed(strip(i), i);
    reply(blank(i));
  }

  const closed = Array.filter(scene.pending, ({ command }) => command.name === "tabs.close");
  expect(Array.map(closed, ({ command }) => command.args)).toEqual(
    Array.makeBy(5, (i) => ({ tabId: String(i + 1), nextTabId: "x" })),
  );
  changed([x], 11);
  scene.expect(address).toHaveText(/x.com\/home/);
  scene.expect(Locator.className("editing")).toBeAbsent();
});

const posted = Schema.is(Schema.Struct({ message: Bus.cases.Omnibox }));

const done = Schema.is(Schema.Struct({ message: Bus.cases.OmniboxDone }));

it("Layer 2 keeps all prior rows through keystrokes and partial replies, while Enter ignores stale matches", () => {
  const { scene, overlay, open, edit, type, enter } = host();

  const render = () => {
    overlay.expect(Locator.attr("role", "option")).toHaveCount(2);

    return { pending: overlay.get(Locator.className("omnibox-dropdown")).attrs?.["aria-busy"] === "true" };
  };

  const stream = (
    id: number,
    input: string,
    matches: readonly Shell.AutocompleteMatch[],
    complete: boolean,
  ) =>
    edit(() =>
      overlay.subscription(
        "shell/autocompleteUpdated",
        OverlayMsg.AutocompleteUpdated({ event: autocompleteUpdate(id, input, matches, complete) }),
      ),
    );

  open("focusOmnibox");
  type("g");
  stream(1, "g", [googleMatch, googleSearch], true);
  expect(render().pending).toBe(false);

  for (const [index, draft] of ["go", "goo", "good"].entries()) {
    type(draft);
    expect(render().pending).toBe(true);
    stream(index + 2, draft, [], false);
    expect(render().pending).toBe(true);
    stream(index + 2, draft, [googleMatch], false);
    expect(render().pending).toBe(true);
    stream(index + 2, draft, [googleMatch, googleSearch], true);
    expect(render().pending).toBe(false);
  }

  type("good.example");
  expect(render().pending).toBe(true);
  enter();
  expect(scene.pending).toContainEqual(
    expect.objectContaining({
      command: expect.objectContaining({
        name: "tabs.navigate",
        args: { tabId: x.id, url: "https://good.example" },
      }),
    }),
  );
});

it("the blank stage owns shortcuts, bookmarks and the Executor Browse mark until the first real navigation", () => {
  const { scene, changed, updated, step } = host();
  changed(strip(1), 1);
  scene
    .loaded("history", [
      { url: "https://docs.example/b", title: "Notes", visitCount: 3, lastVisitTime: 1 },
      { url: "https://news.example/", title: "News", visitCount: 5, lastVisitTime: 2 },
      { url: "https://docs.example/a", title: "Docs", visitCount: 4, lastVisitTime: 3 },
      { url: "about:blank", title: "Blank", visitCount: 99, lastVisitTime: 4 },
    ])
    .loaded("bookmarks", [
      { id: "root", title: "Bar", children: [{ id: "1", title: "Mail", url: "https://mail.example/" }] },
    ]);
  scene.expect(Locator.inside(rows, Locator.className("blank-icon"))).toHaveAttribute("src", "/mark.svg");
  scene.expect(Locator.className("new-tab-mark")).toHaveAttribute("src", "/mark.svg");
  scene.expect(Locator.inside(rows, Locator.className("letter"))).toBeAbsent();
  scene.expect(Locator.className("top-sites")).toBeAbsent();
  scene.loaded("window", {
    bounds: { x: 0, y: 0, ...props.viewport },
    fullscreen: false,
    focused: true,
    maximized: false,
    incognito: false,
    displays: [],
    theme: "light",
    accentColor: "#408afe",
  });
  expect(
    Array.map(
      scene.all(Locator.inside(Locator.className("top-sites"), Locator.tag("button"))),
      (node) => node.attrs?.title,
    ),
  ).toEqual(["https://docs.example/a", "https://news.example/"]);
  step(() => scene.mounted(watchBar, 0));
  scene.expect(Locator.className("bookmark-overflow")).toHaveText("»");
  step(() => scene.mounted(watchBar, 1));
  scene.expect(Locator.className("bookmark-overflow")).toBeAbsent();
  step(() => scene.click(Locator.attr("aria-label", "Mail")));
  expect(scene.pending).toContainEqual(
    expect.objectContaining({
      command: expect.objectContaining({
        name: "tabs.navigate",
        args: { tabId: "1", url: "https://mail.example/" },
      }),
    }),
  );
  step(() => scene.click(Locator.attr("aria-label", "Docs")));
  expect(scene.pending).toContainEqual(
    expect.objectContaining({
      command: expect.objectContaining({
        name: "tabs.navigate",
        args: { tabId: "1", url: "https://docs.example/a" },
      }),
    }),
  );
  updated({ ...blank(1), url: "https://docs.example/a", title: "Docs" }, 2);
  scene.expect(Locator.tag("malleable-layout")).toHaveAttribute("active-pane", /"top":40/);
  scene.expect(Locator.className("new-tab")).toBeAbsent();
  scene.expect(Locator.className("browser-window")).toHaveAttribute("aria-label", "Docs");
  scene.expect(Locator.attr("src", "/mark.svg")).toBeAbsent();
});

it("a click highlights immediately and a docked activation replaces New Tab without LayoutApplied", () => {
  const { scene, step, changed } = host();
  changed([{ ...x, active: false }, blank(1)], 1);
  scene.expect(Locator.className("new-tab")).toHaveCount(1);
  scene.expect(rows).toHaveText(/New Tab/);

  step(() => scene.click(Locator.attr("title", x.url)), "New Tab");
  expect(scene.pending).toContainEqual(
    expect.objectContaining({
      command: expect.objectContaining({ name: "tabs.focus", args: { tabId: "x" } }),
    }),
  );
  scene.expect(Locator.className("new-tab")).toHaveCount(1);

  scene.expect(rows).toHaveText(/X/);
  step(() => scene.subscription("shell/tabs", Msg.TabsChanged({ tabs: strip(1), revision: 2 })), "New Tab");
  scene.expect(rows).toHaveText(/X/);
  changed([x, { ...blank(1), active: false }], 3);
  scene.expect(address).toHaveText(/x.com\/home/);
  scene.expect(rows).toHaveText(/X/);
  scene.expect(Locator.className("browser-window")).toHaveAttribute("aria-label", "X");
  scene.expect(Locator.tag("malleable-layout")).toHaveAttribute("active-pane", /"top":40/);
  scene.expect(Locator.className("new-tab")).toBeAbsent();
});

it("⌘W between a create reply and its activation closes the returned ID", () => {
  const { scene, shortcut, changed, reply } = host();
  shortcut("newTab");
  reply(blank(1));
  shortcut("closeTab");
  expect(
    Array.map(
      Array.filter(scene.pending, ({ command }) => command.name === "tabs.close"),
      ({ command }) => command.args,
    ),
  ).toEqual([{ tabId: "1", nextTabId: "x" }]);
  changed(strip(1), 1);
  changed([x], 2);
  scene.expect(address).toHaveText(/x.com\/home/);
  scene.expect(Locator.className("editing")).toBeAbsent();
});

it("unprompted focus leaves a resting URL alone and activation dismisses another tab's draft", () => {
  const { scene, open, overlay, edit, changed, type } = host();
  scene.expect(address).toHaveText(/x.com\/home/);
  open("click");
  overlay.expect(address).toHaveValue(x.url);
  type("private draft");
  changed(strip(1), 1);
  scene.expect(address).toHaveText(/Search or enter address/);
  const close = Schema.is(Schema.Struct({ message: Bus.cases.OmniboxClose }));

  const args = Option.getOrThrow(Array.findLast(scene.pending, ({ command }) => close(command.args))).command
    .args;

  if (!close(args)) {
    throw new Error("Missing Layer 2 dismissal");
  }

  edit(() => overlay.subscription("shell/bus", OverlayMsg.Received(args)));
  overlay.expect(address).toBeAbsent();
  scene.expect(Locator.tag("malleable-layout")).toHaveAttribute("overlay-full-window", false);
});

it("delayed snapshots cannot bring back tabs already closed by their create replies", () => {
  const { scene, shortcut, changed, reply } = host();

  for (let i = 1; i <= 5; i++) {
    shortcut("newTab");
    reply(blank(i));
  }

  for (let i = 0; i < 5; i++) {
    shortcut("closeTab");
  }

  for (let i = 1; i <= 5; i++) {
    changed(strip(i), i);
    scene.expect(Locator.className("tab-row")).toHaveCount(1);
    scene.expect(address).toHaveText(/x.com\/home/);
  }

  changed([x], 10);
  scene.expect(Locator.className("editing")).toBeAbsent();
});

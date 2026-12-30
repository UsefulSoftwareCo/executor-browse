import { Array, Effect, Match, Option, Order, Predicate, Schema as S } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Checkbox, Collapsible, Dialog, Progress } from "effect/ui/kit";
import type { ImportLeftOut } from "@squishy/shell";
import {
  ImportCount,
  ImportInstallStatus,
  installExtension,
  ImportKind,
  ImportResult,
  ImportSource,
  inspectSource,
  listSources,
  runImport,
} from "./import-service.ts";
import { icon, type IconName } from "./view.ts";
import "./browser-import.css";

export const BrowserImportEvents = UiSchema.TaggedEnum({
  Closed: {},
  Finished: {},
  Refreshed: {},
  StorePage: { extensionId: S.String },
});

const Msg = UiSchema.TaggedEnum({
  Close: {},
  Discover: {},
  Discovered: { sources: S.Array(ImportSource) },
  Unavailable: {},
  Inspect: { source: ImportSource },
  Inspected: { counts: S.Array(ImportCount) },
  Unreadable: {},
  Toggle: { kind: ImportKind, checked: S.Boolean },
  ToggleAll: {},
  Start: {},
  Install: { extensionId: S.NullOr(S.String) },
  InstallResult: { extensionId: S.String, status: ImportInstallStatus },
  Reported: { result: ImportResult },
  Interrupted: {},
  ShowExtensions: { open: S.Boolean },
  Store: { extensionId: S.String },
});

type H = Html.H<typeof Msg.Type>;

const State = S.TaggedUnion({
  Discovering: {},
  Unavailable: {},
  Sources: { sources: S.Array(ImportSource) },
  Inspecting: { source: ImportSource },
  Unreadable: { source: ImportSource },
  Selection: { source: ImportSource, counts: S.Array(ImportCount), selected: S.Array(ImportKind) },
  Importing: {
    source: ImportSource,
    kinds: S.Array(ImportKind),
    previous: S.NullOr(ImportResult),
    failedIds: S.Array(S.String),
  },
  Report: {
    source: ImportSource,
    result: ImportResult,
    extensionsOpen: S.Boolean,
    queue: S.Array(S.String),
    failedIds: S.Array(S.String),
  },
});

type State = typeof State.Type;

const discover = Command.make("shell/DiscoverBrowsers", {}, () =>
  Effect.tryPromise({ try: listSources, catch: () => Msg.Unavailable() }).pipe(
    Effect.match({
      onSuccess: (sources) => Msg.Discovered({ sources }),
      onFailure: (unavailable) => unavailable,
    }),
  ),
);

const inspect = Command.make("shell/InspectBrowser", { args: { id: S.String } }, ({ id }) =>
  Effect.tryPromise({ try: () => inspectSource(id), catch: () => Msg.Unreadable() }).pipe(
    Effect.match({ onSuccess: (counts) => Msg.Inspected({ counts }), onFailure: (unreadable) => unreadable }),
  ),
);

const transfer = Command.make(
  "shell/ImportBrowser",
  { args: { id: S.String, kinds: S.Array(ImportKind) } },
  ({ id, kinds }) =>
    runImport(id, kinds).pipe(
      Effect.match({ onSuccess: (result) => Msg.Reported({ result }), onFailure: () => Msg.Interrupted() }),
    ),
);

const install = Command.make(
  "shell/InstallImportedExtension",
  { args: { extensionId: S.String } },
  ({ extensionId }) =>
    Effect.tryPromise({ try: () => installExtension(extensionId), catch: () => "failed" as const }).pipe(
      Effect.match({
        onSuccess: (status) => Msg.InstallResult({ extensionId, status }),
        onFailure: (status) => Msg.InstallResult({ extensionId, status }),
      }),
    ),
);

const kinds = {
  bookmarks: { label: "Bookmarks", image: "bookmark" },
  history: { label: "Browsing history", image: "history" },
  cookies: { label: "Cookies & signed-in sessions", image: "lock" },
  tabs: { label: "Open tabs", image: "tab" },
  pinnedTabs: { label: "Pinned tabs", image: "pin" },
  addresses: { label: "Autofill addresses", image: "appearance" },
  extensions: { label: "Extensions", image: "puzzle" },
} satisfies Record<ImportKind, { label: string; image: IconName }>;

const byRecency = Order.mapInput(Order.Number, (source: ImportSource) => -source.lastUsed);

const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

const numbers = new Intl.NumberFormat();

const failed = (result: ImportResult) =>
  Array.map(
    Array.filter(result.items, (item) => item.error !== undefined),
    (item) => item.kind,
  );

function completed(result: ImportResult) {
  return (
    failed(result).length === 0 &&
    (Array.some(result.items, (item) => item.kind !== "extensions" && item.imported + item.skipped > 0) ||
      ((result.ublock === "imported" || Array.some(result.extensions, (entry) => entry.installed === true)) &&
        pending(result).length === 0))
  );
}

function report(state: typeof State.cases.Importing.Type, result?: ImportResult): ImportResult {
  const old = state.previous;

  const items = Array.map(state.kinds, (kind) => {
    const previous = Option.getOrUndefined(Array.findFirst(old?.items ?? [], (item) => item.kind === kind));
    const current = Option.getOrUndefined(Array.findFirst(result?.items ?? [], (item) => item.kind === kind));

    if (current === undefined) {
      return { kind, imported: 0, skipped: 0, ...previous, error: "Couldn’t confirm the import. Try again." };
    }

    if (previous === undefined || kind === "extensions") {
      return current;
    }

    // Retrying reads the whole category. Earlier successes now appear as duplicates.
    return {
      ...current,
      imported: previous.imported + current.imported,
      skipped: Math.max(previous.skipped, current.skipped - previous.imported),
    };
  });

  const from = Array.contains(state.kinds, "extensions") ? result : old;

  return {
    items: [...Array.filter(old?.items ?? [], (item) => !Array.contains(state.kinds, item.kind)), ...items],
    extensions: from?.extensions ?? [],
    ...(from?.leftOut !== undefined && { leftOut: from.leftOut }),
    ...(from?.ublock !== undefined && { ublock: from.ublock }),
    ...(from?.ublockOff !== undefined && { ublockOff: from.ublockOff }),
  };
}

const browserIcons = import.meta.glob<string>("./browser-icons/*.webp", {
  eager: true,
  import: "default",
  query: "?inline",
});

function browserIcon(h: H, source: ImportSource) {
  const src = browserIcons["./browser-icons/" + source.browser + ".webp"];

  return src === undefined ? icon(h, "globe") : h.img.class("import-icon").attr("src", src).attr("alt", "");
}

function profile(h: H, source: ImportSource) {
  return h.div
    .class("import-profile")
    .children(
      browserIcon(h, source),
      h.div.children(h.b(source.name), source.profile !== "" && h.small(h.bdi(source.profile))),
    );
}

function sourceList(h: H, sources: readonly ImportSource[]) {
  return h.div.class("import-list").children(
    Array.map(sources, (source) =>
      h.button
        .class("import-source")
        .key(source.id)
        .on("click", Msg.Inspect({ source }))
        .children(
          profile(h, source),
          h.span
            .class("import-meta")
            .children(
              source.isDefault && h.b("Default"),
              source.lastUsed > 0 &&
                source.lastUsed <= 8.64e15 &&
                h.small("Last used ", dates.format(source.lastUsed)),
            ),
          icon(h, "forward"),
        ),
    ),
  );
}

const checkedByDefault = (item: ImportCount) => item.count !== 0;

// Matches the native importer's kMaxTabs.
const tabLimit = 500;

const limitWarning = (omitted: number) =>
  numbers.format(omitted) + " omitted due to the " + tabLimit + "-tab limit.";

function availability(count: ImportCount["count"], omitted: number) {
  const warning = omitted > 0 ? limitWarning(omitted) : undefined;

  return count === undefined
    ? warning
    : numbers.format(count) + " available." + (warning !== undefined ? " " + warning : "");
}

const selectable = (counts: readonly ImportCount[]) =>
  Array.map(
    Array.filter(counts, (item) => item.count !== 0),
    (item) => item.kind,
  );

function selectionHeader(h: H, state: typeof State.cases.Selection.Type) {
  const available = selectable(state.counts);

  return h.div.class("import-tools").children(
    profile(h, state.source),
    available.length > 0 &&
      h.button
        .class("import-action")
        .on("click", Msg.ToggleAll())
        .children(state.selected.length === available.length ? "Clear all" : "Select all"),
  );
}

function categories(h: H, state: typeof State.cases.Selection.Type) {
  const { counts, selected } = state;
  const both = Array.contains(selected, "tabs") && Array.contains(selected, "pinnedTabs");

  return h.div.class("import-list").children(
    Array.map(counts, (item) => {
      const { kind, count } = item;

      // Inspection shares the cap across both kinds. Each gets the full allowance on its own.
      const omitted =
        !both && item.omitted !== undefined && count !== undefined
          ? Math.max(0, count - tabLimit)
          : (item.omitted ?? 0);

      return Checkbox(h, {
        key: kind,
        props: { checked: Array.contains(selected, kind), disabled: count === 0 },
        onEmit: { Toggled: ({ checked }) => Msg.Toggle({ kind, checked }) },
        view: (box) =>
          box
            .root(
              h.button
                .class("import-kind")
                .attr("aria-label", kinds[kind].label)
                .attr("aria-description", availability(count, omitted)),
            )
            .children(
              icon(h, kinds[kind].image),
              h.span.children(kinds[kind].label, omitted > 0 && h.small(limitWarning(omitted))),
              count !== undefined && h.span.class("import-count").children(numbers.format(count)),
              box.indicator(h.span.class("import-check")),
            ),
      });
    }),
  );
}

const leftOutReasons = {
  folder: "Loaded from a folder. In Manage Extensions, turn on Developer mode and choose Load unpacked.",
  theme: "Themes aren’t imported.",
  app: "Chrome apps aren’t imported.",
  blocked: "Blocked as unsafe.",
  other: "Not from the Chrome Web Store. Install it again from where you got it.",
} satisfies Record<ImportLeftOut["reason"], string>;

const ublockNotes = {
  imported: "Built into Executor Browse. Your filter lists, custom filters and trusted sites came along.",
  none: "Built into Executor Browse.",
  failed: "Built into Executor Browse. Your settings couldn’t be brought over.",
} satisfies Record<NonNullable<ImportResult["ublock"]>, string>;

const pending = (result: ImportResult) =>
  Array.filter(result.extensions, (extension) => extension.installed !== true && extension.disabled !== true);

function extensionStatus(result: ImportResult, remaining: number, failures: number) {
  const disabled = Array.filter(
    result.extensions,
    (entry) => entry.disabled === true && entry.installed !== true,
  ).length;

  const total = result.extensions.length - disabled;
  const installed = numbers.format(total - remaining);
  const missing = result.leftOut?.length ?? 0;
  const leftOut = missing > 0 ? " · " + numbers.format(missing) + " not imported" : "";

  if (remaining === 0) {
    return installed + " installed" + (disabled > 0 ? " · " + disabled + " disabled" : "") + leftOut;
  }

  const progress = installed + " of " + numbers.format(total) + " installed";

  return (failures > 0 ? progress + " · " + numbers.format(failures) + " failed" : progress) + leftOut;
}

function note(h: H, id: string, name: string, text: string) {
  return h.div
    .key(id)
    .class("import-tools")
    .children(h.span.class("import-note").children(h.bdi(name), h.small(text)));
}

function results(h: H, state: typeof State.cases.Report.Type) {
  const { result, extensionsOpen, queue, failedIds } = state;
  const outstanding = pending(result);
  const remaining = outstanding.length;
  const failures = Array.filter(outstanding, ({ id }) => Array.contains(failedIds, id)).length;

  return h.div.class("import-list").children(
    Array.map(result.items, ({ kind, imported, skipped, omitted = 0, error }) => {
      const summary = [
        icon(h, kinds[kind].image),
        h.span.children(
          kinds[kind].label,
          omitted > 0 && h.small(limitWarning(omitted)),
          error !== undefined && h.small.attr("role", "alert").children(error),
        ),
        h.span
          .class("import-count")
          .children(
            kind === "extensions"
              ? extensionStatus(result, remaining, failures)
              : numbers.format(imported) + " imported",
            skipped > 0 && " · " + numbers.format(skipped) + " skipped",
          ),
      ];

      const leftOut = result.leftOut ?? [];

      if (
        kind !== "extensions" ||
        (result.extensions.length === 0 && leftOut.length === 0 && result.ublock === undefined)
      ) {
        return h.div.key(kind).class("import-kind").children(summary);
      }

      return Collapsible(h, {
        key: kind,
        props: { open: extensionsOpen },
        onEmit: { Toggled: ({ open }) => Msg.ShowExtensions({ open }), Settled: () => undefined },
        view: (list) =>
          list.root(h.div).children(
            list.trigger(h.button.class("import-kind")).children(summary, icon(h, list.open ? "up" : "down")),
            queue.length === 0 &&
              remaining > 0 &&
              h.div.class("import-tools", "import-resume").children(
                h.p(failures > 0 ? "Some installs failed." : "Installation paused."),
                h.button
                  .class("import-action")
                  .on("click", Msg.Install({ extensionId: null }))
                  .children(failures === remaining ? "Retry" : "Resume"),
              ),
            list.panel(h.div.class("import-extensions"))?.children(
              result.ublock !== undefined &&
                note(
                  h,
                  "ublock",
                  "uBlock Origin",
                  ublockNotes[result.ublock] +
                    (result.ublockOff === true ? " Off, as in " + state.source.name + "." : ""),
                ),
              result.extensions.length > 0 && h.p("Select a name to open the Chrome Web Store."),
              Array.map(result.extensions, ({ id, name, installed, disabled }) =>
                h.div
                  .key(id)
                  .class("import-tools")
                  .children(
                    h.button
                      .class("import-source")
                      .on("click", Msg.Store({ extensionId: id }))
                      .children(
                        h.span.children(
                          h.bdi(name),
                          disabled === true &&
                            installed !== true &&
                            h.small("Disabled in " + state.source.name),
                        ),
                        icon(h, "external"),
                      ),
                    h.button
                      .class("import-action")
                      .attr("aria-label", (installed === true ? "Installed " : "Install ") + name)
                      .disabled(installed === true || queue.length > 0)
                      .on("click", Msg.Install({ extensionId: id }))
                      .children(
                        installed === true || queue[0] === id
                          ? installed === true
                            ? "Installed"
                            : "Installing…"
                          : Array.contains(failedIds, id)
                            ? "Retry"
                            : "Install",
                      ),
                  ),
              ),
              leftOut.length > 0 && h.p("Not imported from " + state.source.name + ":"),
              Array.map(leftOut, ({ id, name, reason, disabled }) =>
                note(
                  h,
                  id,
                  name,
                  leftOutReasons[reason] + (disabled ? " Disabled in " + state.source.name + "." : ""),
                ),
              ),
            ),
          ),
      });
    }),
  );
}

function selectionNotes(h: H, state: typeof State.cases.Selection.Type) {
  const cookies = Array.contains(state.selected, "cookies");
  const tabs = Array.some(state.selected, (kind) => kind === "tabs" || kind === "pinnedTabs");

  return (
    (cookies || tabs) &&
    h.p(
      cookies &&
        "Executor Browse copies signed-in sessions from " +
          state.source.name +
          ". Your computer may ask to allow access.",
      cookies && tabs && " ",
      tabs && "Tabs open in the background. Websites may load.",
    )
  );
}

function progress(h: H, label: string) {
  return Progress(h, {
    props: { value: null },
    view: (p) =>
      p
        .root(h.div.class("import-progress"))
        .children(p.label(h.span).children(label), p.track(h.div).children(p.indicator(h.div))),
  });
}

function headline(state: State) {
  if (!Predicate.isTagged(state, "Report")) {
    return Predicate.isTagged(state, "Selection") ? "Choose what to import" : "Import from another browser";
  }

  const { items, extensions } = state.result;
  const errors = failed(state.result);

  if (state.queue.length > 0) {
    return "Installing extensions";
  }

  if (errors.length > 0) {
    return Array.some(items, (item) => item.imported > 0 || item.error === undefined)
      ? "Partially imported"
      : "Import failed";
  }

  if (pending(state.result).length > 0) {
    return "Review extensions";
  }

  return state.result.ublock === "imported" ||
    Array.some(extensions, (entry) => entry.installed === true) ||
    Array.some(items, (item) => item.kind !== "extensions" && item.imported > 0)
    ? "Import complete"
    : "No new items";
}

function content(h: H, state: State) {
  const cancel = () => h.button.on("click", Msg.Close()).children("Cancel");
  const back = () => h.button.on("click", Msg.Discover()).children("Back");
  const retry = () => h.button.class("primary").on("click", Msg.Discover()).children("Try again");

  return Match.value(state).pipe(
    Match.tagsExhaustive({
      Discovering: () => ({
        body: progress(h, "Looking for browsers on this device…"),
        actions: undefined,
      }),
      Unavailable: () => ({
        body: h.p.attr("role", "alert").children("Executor Browse couldn’t list browser profiles."),
        actions: [cancel(), retry()],
      }),
      Sources: ({ sources }) => ({
        body: [
          h.p(
            sources.length > 0
              ? "Choose a profile. You’ll review what to copy before importing."
              : "No supported browser profiles found on this device.",
          ),
          sources.length > 0 && sourceList(h, sources),
        ],
        actions: [cancel(), sources.length === 0 && retry()],
      }),
      Inspecting: ({ source }) => ({
        body: [profile(h, source), progress(h, "Checking what’s available…")],
        actions: undefined,
      }),
      Unreadable: ({ source }) => ({
        body: [
          profile(h, source),
          h.p
            .attr("role", "alert")
            .children("Executor Browse couldn’t read this profile. Close the other browser and try again."),
        ],
        actions: [
          back(),
          h.button.class("primary").on("click", Msg.Inspect({ source })).children("Try again"),
        ],
      }),
      Selection: (selection) => ({
        body: [
          selectionHeader(h, selection),
          categories(h, selection),
          Array.every(selection.counts, (item) => item.count === 0)
            ? h.p("No items found in this profile.")
            : selectionNotes(h, selection),
        ],
        actions: [
          back(),
          h.button
            .class("primary")
            .disabled(selection.selected.length === 0)
            .on("click", Msg.Start())
            .children("Import"),
        ],
      }),
      Importing: ({ source }) => ({
        body: [
          profile(h, source),
          progress(h, "Importing your selection…"),
          h.p(
            "Keep this window open to see the results. If you quit, Executor Browse may finish saving items in the background.",
          ),
        ],
        actions: undefined,
      }),
      Report: (report) => ({
        body: [
          profile(h, report.source),
          results(h, report),
          report.queue.length > 0 &&
            h.p.attr("aria-live", "polite").children("Closing stops the remaining installs."),
          Array.some(
            report.result.items,
            (item) => item.imported > 0 && (item.kind === "tabs" || item.kind === "pinnedTabs"),
          ) && h.p("Find your restored tabs in the sidebar."),
        ],
        actions: [
          report.queue.length === 0 && h.button.on("click", Msg.Discover()).children("Import another"),
          report.queue.length === 0 &&
            failed(report.result).length > 0 &&
            h.button.on("click", Msg.Start()).children("Retry failed items"),
          h.button
            .class("primary")
            .on("click", Msg.Close())
            .children(report.queue.length > 0 ? "Close" : "Done"),
        ],
      }),
    }),
  );
}

export const BrowserImport = Html.component({
  name: "BrowserImport",
  props: S.Struct({ open: S.Boolean }),
  restore: false,
  model: State,
  message: Msg,
  events: BrowserImportEvents,
}).make({
  init: ($) => $.set(State.cases.Discovering.make({})).run(discover.make()),
  update: {
    Close: ($) => {
      if (Predicate.isTagged($.model, "Importing")) {
        return $.model;
      }

      const closed = $.emit(BrowserImportEvents.Closed());

      if (Predicate.isTagged($.model, "Report") && $.model.queue.length > 0) {
        return closed.set(State.cases.Discovering.make({})).run(Command.interrupt(install), discover.make());
      }

      return Predicate.isTagged($.model, "Discovering") || Predicate.isTagged($.model, "Sources")
        ? closed
        : closed
            .set(State.cases.Discovering.make({}))
            .run(Command.interrupt(inspect), Command.interrupt(install), discover.make());
    },
    Discover: ($) => $.set(State.cases.Discovering.make({})).run(discover.make()),
    Discovered: ($, { sources }) =>
      $.set(State.cases.Sources.make({ sources: Array.sort(sources, byRecency) })),
    Unavailable: ($) => $.set(State.cases.Unavailable.make({})),
    Inspect: ($, { source }) =>
      $.set(State.cases.Inspecting.make({ source })).run(inspect.make({ id: source.id })),
    Inspected: ($, { counts }) => {
      const state = $.model;

      if (!Predicate.isTagged(state, "Inspecting")) {
        return state;
      }

      const selected = Array.map(Array.filter(counts, checkedByDefault), (item) => item.kind);

      return $.set(State.cases.Selection.make({ source: state.source, counts, selected }));
    },
    Unreadable: ($) =>
      Predicate.isTagged($.model, "Inspecting")
        ? $.set(State.cases.Unreadable.make({ source: $.model.source }))
        : $.model,
    Toggle: ($, { kind, checked }) => {
      const state = $.model;

      if (
        !Predicate.isTagged(state, "Selection") ||
        !Array.some(state.counts, (item) => item.kind === kind && item.count !== 0)
      ) {
        return state;
      }

      const selected = Array.filter(state.selected, (k) => k !== kind);

      return { ...state, selected: checked ? [...selected, kind] : selected };
    },
    ToggleAll: ($) => {
      const state = $.model;

      if (!Predicate.isTagged(state, "Selection")) {
        return state;
      }

      const all = selectable(state.counts);

      return { ...state, selected: all.length === state.selected.length ? [] : all };
    },
    Start: ($) => {
      const state = $.model;

      if (!Predicate.isTagged(state, "Selection") && !Predicate.isTagged(state, "Report")) {
        return state;
      }

      const previous = Predicate.isTagged(state, "Report") ? state.result : null;
      const kinds = Predicate.isTagged(state, "Selection") ? state.selected : failed(state.result);

      const failedIds =
        Predicate.isTagged(state, "Report") && !Array.contains(kinds, "extensions") ? state.failedIds : [];

      return kinds.length === 0
        ? state
        : $.set(State.cases.Importing.make({ source: state.source, kinds, previous, failedIds })).run(
            transfer.make({ id: state.source.id, kinds }),
          );
    },
    Reported: ($, { result }) => {
      const state = $.model;

      if (!Predicate.isTagged(state, "Importing")) {
        return state;
      }

      const combined = report(state, result);

      const queue =
        Array.contains(state.kinds, "extensions") && !Array.contains(failed(combined), "extensions")
          ? Array.map(pending(combined), (entry) => entry.id)
          : [];

      const next = $.set(
        State.cases.Report.make({
          source: state.source,
          result: combined,
          extensionsOpen: false,
          queue,
          failedIds: state.failedIds,
        }),
      );

      const updated = next.emit(
        completed(combined) ? BrowserImportEvents.Finished() : BrowserImportEvents.Refreshed(),
      );

      return Array.isReadonlyArrayNonEmpty(queue)
        ? updated.run(install.make({ extensionId: queue[0] }))
        : updated;
    },
    Interrupted: ($) =>
      Predicate.isTagged($.model, "Importing")
        ? $.set(
            State.cases.Report.make({
              source: $.model.source,
              result: report($.model),
              extensionsOpen: false,
              queue: [],
              failedIds: $.model.failedIds,
            }),
          ).emit(BrowserImportEvents.Refreshed())
        : $.model,
    Install: ($, { extensionId }) => {
      const state = $.model;

      if (!Predicate.isTagged(state, "Report") || state.queue.length > 0) {
        return state;
      }

      const queue = Array.map(
        Array.filter(
          state.result.extensions,
          (entry) =>
            entry.installed !== true &&
            (extensionId === null ? entry.disabled !== true : entry.id === extensionId),
        ),
        ({ id }) => id,
      );

      return Array.isReadonlyArrayNonEmpty(queue)
        ? $.set({ ...state, queue }).run(install.make({ extensionId: queue[0] }))
        : state;
    },
    InstallResult: ($, { extensionId, status }) => {
      const state = $.model;

      if (!Predicate.isTagged(state, "Report") || state.queue[0] !== extensionId) {
        return state;
      }

      const extensions = Array.map(state.result.extensions, (entry) =>
        entry.id === extensionId && status === "installed" ? { ...entry, installed: true } : entry,
      );

      // One declined or failed install must not stop the rest of the queue.
      const queue = Array.drop(state.queue, 1);
      const failedIds = Array.filter(state.failedIds, (id) => id !== extensionId);

      const result = { ...state.result, extensions };

      const next = $.set({
        ...state,
        queue,
        result,
        failedIds: status === "failed" ? [...failedIds, extensionId] : failedIds,
      });

      const updated =
        !completed(state.result) && completed(result) ? next.emit(BrowserImportEvents.Finished()) : next;

      return Array.isReadonlyArrayNonEmpty(queue)
        ? updated.run(install.make({ extensionId: queue[0] }))
        : updated;
    },
    ShowExtensions: ($, { open }) =>
      Predicate.isTagged($.model, "Report") ? { ...$.model, extensionsOpen: open } : $.model,
    Store: ($, { extensionId }) =>
      Predicate.isTagged($.model, "Report") &&
      /^[a-p]{32}$/.test(extensionId) &&
      Array.some($.model.result.extensions, (extension) => extension.id === extensionId)
        ? $.emit(BrowserImportEvents.StorePage({ extensionId }))
        : $.model,
  },
  view: (h, state) => {
    if (!h.props.open) {
      return h.div.attr("hidden", "");
    }

    const { body, actions } = content(h, state);

    return Dialog(h, {
      props: {
        open: true,
        disablePointerDismissal:
          Predicate.isTagged(state, "Importing") ||
          (Predicate.isTagged(state, "Report") && state.queue.length > 0),
      },
      onEmit: { RequestedClose: () => Msg.Close(), RequestedOpen: () => undefined, Settled: () => undefined },
      view: (dialog) =>
        h.div.children(
          dialog
            .portal(h.div)
            ?.children(
              dialog
                .viewport(h.div.class("dialog-layer"))
                .children(
                  dialog
                    .popup(h.div.class("browser-import"))
                    .children(
                      h.header.children(
                        dialog.title(h.h2).attr("aria-live", "polite").children(headline(state)),
                        !Predicate.isTagged(state, "Importing") &&
                          dialog
                            .close(h.button.class("icon").attr("aria-label", "Close import"))
                            .children(icon(h, "close")),
                      ),
                      h.div.key(state._tag).class("import-body").children(body),
                      h.footer.class("actions").children(actions),
                    ),
                ),
            ),
        ),
    });
  },
});

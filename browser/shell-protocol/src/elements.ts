import { Array, Option, Schema as S, String as Str } from "effect";
import { getShellBridge, invoke, isNativeShell, subscribe } from "./bridge.ts";
import {
  ActivePaneSlot,
  type Insets,
  Layout,
  Rect,
  ShellEvent,
  type PaneLayout,
  type TabSnapshot,
} from "./protocol.ts";

function bounds(element: HTMLElement) {
  const { x, y, width, height } = element.getBoundingClientRect();

  return { x, y, width, height };
}

function visible(element: HTMLElement) {
  const style = getComputedStyle(element);

  return element.hidden === false && style.display !== "none" && style.visibility !== "hidden";
}

function number(element: HTMLElement, name: string, fallback = 0) {
  const value = Number(element.getAttribute(name) ?? fallback);

  return Number.isFinite(value) ? value : fallback;
}

/** The `insets` attribute, `top right bottom left` as CSS writes them, when it is there and well formed. */
function insets(pane: HTMLElement): Option.Option<Insets> {
  const values = Array.map(Str.split(Str.trim(pane.getAttribute("insets") ?? ""), /\s+/), Number);
  const [top, right, bottom, left] = values;

  return values.length === 4 &&
    top !== undefined &&
    right !== undefined &&
    bottom !== undefined &&
    left !== undefined &&
    Array.every(values, (value) => Number.isFinite(value) && value >= 0)
    ? Option.some({ top, right, bottom, left })
    : Option.none();
}

function layout(pane: HTMLElement): PaneLayout {
  const chromeUrl = pane.getAttribute("chrome");
  const windowId = pane.getAttribute("window");
  const rect = bounds(pane);

  const base: PaneLayout = {
    tabId: pane.getAttribute("tab") ?? "",
    bounds: rect,
    zIndex: number(pane, "z"),
    cornerRadius: number(pane, "radius"),
    shadow: pane.hasAttribute("shadow"),
    visible: visible(pane) && rect.width > 0 && rect.height > 0,
  };

  // A pane leaves out what it doesn't have, so a host from before windows sees the layout it knows.
  const owned = windowId === null ? base : { ...base, windowId };

  const inset = Option.match(insets(pane), {
    onNone: () => owned,
    onSome: (contentInsets) => ({ ...owned, contentInsets }),
  });

  return chromeUrl === null
    ? inset
    : { ...inset, chromeUrl, chromeHeight: number(pane, "chrome-height", 32) };
}

function notify<A>(target: EventTarget, type: string, detail: A) {
  target.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
}

function source(url: string) {
  const resolved = new URL(url, document.baseURI);

  return ["https:", "http:", "about:"].includes(resolved.protocol) ? resolved.href : "about:blank";
}

/**
 * What a shell page does with the native layout. Only the base page (Layer 0) owns
 * `shell.setLayout`, which replaces every pane in the window: the overlay page (Layer 2) hands its
 * hit regions to the base page, and any other page, such as a window titlebar or a terminal, never
 * touches the layout. Without this a titlebar would answer every overlay broadcast with an empty
 * layout and remove every pane.
 */
export type PageRole = "base" | "overlay" | "none";

export function pageRole(location: Pick<Location, "pathname" | "search">): PageRole {
  if (new URLSearchParams(location.search).get("layer") === "overlay") {
    return "overlay";
  }

  return location.pathname === "/" || location.pathname === "/index.html" ? "base" : "none";
}

/** The attributes that can move, hide or reshape a pane or an overlay. Text and child churn can't. */
const geometryAttributes = ["class", "style", "hidden", "open", "data-layout"];

const sameLayout = S.toEquivalence(Layout);

const decodeSlot = S.decodeUnknownOption(S.fromJsonString(ActivePaneSlot));

const OverlayRegions = S.Struct({ rects: S.Array(Rect), fullWindow: S.optional(S.Boolean) });

const sameRegions = S.toEquivalence(OverlayRegions);

const decodeRegions = S.decodeUnknownOption(OverlayRegions);

export function registerShellElements(channel = "malleable-shell") {
  const registry = globalThis.customElements;

  if (
    registry === undefined ||
    (registry.get("malleable-pane") !== undefined && registry.get("malleable-overlay") !== undefined)
  ) {
    return;
  }

  const role = pageRole(location);
  const panes = new Set<HTMLElement>();
  const overlays = new Set<HTMLElement>();
  const hosts = new Set<HTMLElement>();
  let remote: typeof OverlayRegions.Type = { rects: [] };
  let scheduled = false;
  // What this page last sent, so an unchanged layout or set of rects is never sent again.
  let sentLayout = Option.none<Layout>();
  let sentRegions = Option.none<typeof OverlayRegions.Type>();

  const overlayChannel =
    role === "none" || globalThis.BroadcastChannel === undefined
      ? undefined
      : new globalThis.BroadcastChannel(channel + "-overlay-rects");

  let inFlight = false;
  let pending = Option.none<Layout>();
  let active = true;
  let stopListening = Option.none<() => void>();

  const send = (payload: Layout) => {
    if (!active) {
      return;
    }

    // Even a return to the in-flight bounds must replace an older pending move.
    if (inFlight) {
      pending = Option.some(payload);

      return;
    }

    if (Option.exists(sentLayout, (last) => sameLayout(last, payload))) {
      return;
    }

    inFlight = true;
    sentLayout = Option.some(payload);
    void invoke("shell.setLayout", payload)
      .then(() => {
        notify(document, "shell-layout", payload);
      })
      .catch((error) => {
        // Send the next layout even if it matches, since the host may hold none of this one.
        sentLayout = Option.none();
        notify(document, "shell-error", error);
      })
      .finally(() => {
        inFlight = false;
        const next = pending;
        pending = Option.none();

        if (Option.isSome(next)) {
          send(next.value);
        }
      });
  };

  const schedule = () => {
    if (scheduled || role === "none" || !isNativeShell()) {
      return;
    }

    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      mutations.takeRecords();

      if (!isNativeShell()) {
        return;
      }

      const localOverlayRects = Array.map(
        Array.filter([...overlays], (item) => item.hasAttribute("open") && visible(item)),
        bounds,
      );

      const host = hosts.values().next().value;
      const fullWindow = host?.hasAttribute("overlay-full-window");

      if (role === "overlay") {
        const regions = { rects: localOverlayRects, fullWindow };

        if (!Option.exists(sentRegions, (last) => sameRegions(last, regions))) {
          sentRegions = Option.some(regions);
          overlayChannel?.postMessage(regions);
        }

        return;
      }

      const activePane = Option.getOrNull(decodeSlot(host?.getAttribute("active-pane")));
      const overlayFullWindow = fullWindow === true || remote.fullWindow === true;

      const layoutFields: Layout = {
        panes:
          activePane === null
            ? Array.map(
                Array.filter([...panes], (item) => Boolean(item.getAttribute("tab"))),
                layout,
              )
            : [],
        overlayRects: [...localOverlayRects, ...remote.rects],
      };

      const base = host === undefined ? layoutFields : { ...layoutFields, activePane };

      if (overlayFullWindow || host?.hasAttribute("overlay-focus") === true) {
        send({ ...base, overlayFullWindow, focusTarget: { kind: "overlay" } });
      } else {
        send(host === undefined && remote.fullWindow === undefined ? base : { ...base, overlayFullWindow });
      }
    });
  };

  if (role === "base") {
    overlayChannel?.addEventListener("message", (event) => {
      const parsed = Option.getOrUndefined(decodeRegions(event.data));

      if (parsed !== undefined) {
        remote = parsed;
        schedule();
      }
    });
  }

  const resize = globalThis.ResizeObserver && new ResizeObserver(schedule);
  const mutations = new MutationObserver(schedule);

  function observe(element: HTMLElement, group: Set<HTMLElement>) {
    if (role === "base" && isNativeShell() && Option.isNone(stopListening)) {
      stopListening = Option.some(
        getShellBridge().subscribe((event) => {
          if (!ShellEvent.guards.WindowStateChanged(event)) {
            return;
          }

          // Stock chrome detaches every pane. The DOM and its measurements
          // can stay identical when the shell takes the tabs back.
          if (event.state.shellUiActive === false) {
            active = false;
            sentLayout = Option.none();
            pending = Option.none();
          } else if (!active) {
            active = true;
            schedule();
          }
        }),
      );
    }

    group.add(element);
    resize?.observe(element);
    mutations.observe(document.documentElement, {
      attributes: true,
      attributeFilter: geometryAttributes,
      subtree: true,
    });
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    schedule();
  }

  function remove(element: HTMLElement, group: Set<HTMLElement>) {
    group.delete(element);
    resize?.unobserve(element);

    if (panes.size === 0 && overlays.size === 0 && hosts.size === 0) {
      if (Option.isSome(stopListening)) {
        stopListening.value();
        stopListening = Option.none();
      }

      active = true;
      mutations.disconnect();
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
    }

    schedule();
  }

  class LayoutHost extends HTMLElement {
    static observedAttributes = ["active-pane", "overlay-full-window", "overlay-focus"];
    connectedCallback() {
      observe(this, hosts);
    }
    attributeChangedCallback() {
      schedule();
    }
    disconnectedCallback() {
      remove(this, hosts);
    }
  }

  class Pane extends HTMLElement {
    static observedAttributes = [
      "tab",
      "z",
      "radius",
      "shadow",
      "chrome",
      "chrome-height",
      "window",
      "insets",
    ];
    private readonly root = this.attachShadow({ mode: "open" });
    private unsubscribe?: () => void;
    private frame?: HTMLIFrameElement;
    private titlebar?: HTMLIFrameElement;
    private pointer?: PointerEvent;
    private version = 0;

    constructor() {
      super();
      const style = document.createElement("style");
      style.textContent =
        ":host{display:block;position:relative} :host([hidden]){display:none} iframe{display:block;width:100%;height:100%;border:0;border-radius:inherit}";
      this.root.append(style, document.createElement("slot"));
      this.addEventListener("pointerdown", (event) => {
        this.focusPane();

        if (!isNativeShell() && event.button === 0) {
          this.pointer = event;

          if (this.hasPointerCapture?.(event.pointerId) === false && event.isTrusted) {
            this.setPointerCapture(event.pointerId);
          }

          this.drag(event, "start");
        }
      });
      this.addEventListener("pointermove", (event) => this.drag(event, "move"));
      this.addEventListener("pointerup", (event) => this.drag(event, "end"));
      this.addEventListener("pointercancel", (event) => this.drag(event, "end"));
      this.addEventListener("lostpointercapture", (event) => this.drag(event, "end"));
      this.addEventListener("focusin", () => this.focusPane());
    }
    private drag(event: PointerEvent, phase: "start" | "move" | "end") {
      const previous = this.pointer;
      const tabId = this.getAttribute("tab");

      if (previous === undefined || previous.pointerId !== event.pointerId || tabId === null) {
        return;
      }

      if (phase === "end") {
        delete this.pointer;
      } else {
        this.pointer = event;
      }

      notify(
        this,
        "pane-drag",
        ShellEvent.cases.PaneDragDelta.make({
          tabId,
          phase,
          dx: event.clientX - previous.clientX,
          dy: event.clientY - previous.clientY,
        }),
      );
    }
    private focusPane() {
      const tabId = this.getAttribute("tab");

      if (tabId !== null) {
        notify(this, "pane-focus", { tabId });
      }
    }
    connectedCallback() {
      observe(this, panes);
      this.unsubscribe = subscribe((event) => {
        const tabId = this.getAttribute("tab");

        if (ShellEvent.guards.PaneDragDelta(event) && event.tabId === tabId) {
          notify(this, "pane-drag", event);
        }

        if (!isNativeShell() && ShellEvent.guards.TabsChanged(event)) {
          this.version++;
          this.renderFrame(event.tabs);
        }
      });
      this.refresh();
    }
    disconnectedCallback() {
      remove(this, panes);
      this.unsubscribe?.();
      delete this.unsubscribe;
      delete this.pointer;
      this.version++;
    }
    attributeChangedCallback() {
      schedule();

      if (this.isConnected) {
        this.refresh();
      }
    }
    private refresh() {
      if (isNativeShell()) {
        return;
      }

      const version = ++this.version;
      void invoke("tabs.list", {})
        .then((tabs) => {
          if (version === this.version) {
            this.renderFrame(tabs);
          }
        })
        .catch((error) => notify(this, "shell-error", error));
    }
    /** The pane's chrome page, loading `url`. */
    private chrome(url: string) {
      if (this.titlebar === undefined) {
        this.titlebar = document.createElement("iframe");
        this.titlebar.title = "Pane controls";
        this.root.prepend(this.titlebar);
      }

      if (this.titlebar.getAttribute("src") !== url) {
        this.titlebar.src = url;
      }

      return this.titlebar;
    }
    private renderFrame(tabs: readonly TabSnapshot[]) {
      const pane = layout(this);
      const tab = Option.getOrUndefined(Array.findFirst(tabs, (item) => item.id === pane.tabId));

      if (tab === undefined || tab.discarded) {
        this.frame?.remove();
        delete this.frame;
        this.titlebar?.remove();
        delete this.titlebar;

        return;
      }

      if (this.frame === undefined) {
        this.frame = document.createElement("iframe");
        this.frame.setAttribute(
          "sandbox",
          "allow-forms allow-scripts allow-same-origin allow-popups allow-downloads",
        );
        this.frame.addEventListener("load", () => {
          const page = this.frame?.contentDocument;
          const tabId = this.getAttribute("tab");

          if (page === null || page === undefined || tabId === null) {
            return;
          }

          const target = getShellBridge().targetUrl;
          page.addEventListener("mouseover", (event) => {
            const link = page.elementFromPoint(event.clientX, event.clientY)?.closest("a");
            target?.(tabId, link?.href ?? "");
          });
          page.addEventListener("mouseleave", () => target?.(tabId, ""));
        });
        this.frame.addEventListener("focus", () => this.focusPane());
        this.root.prepend(this.frame);
      }

      if (pane.chromeUrl === undefined) {
        this.titlebar?.remove();
        delete this.titlebar;
        this.frame.style.cssText = "height:100%";
      } else if (pane.contentInsets !== undefined && pane.contentInsets.top + pane.contentInsets.left > 0) {
        // Full-frame chrome: the chrome page fills the pane and the page sits inset within it.
        const { top, right, bottom, left } = pane.contentInsets;
        const titlebar = this.chrome(source(pane.chromeUrl));
        titlebar.style.cssText = "position:absolute;inset:0;width:100%;height:100%;border-radius:inherit";
        this.frame.style.cssText =
          "position:absolute;top:" +
          top +
          "px;right:" +
          right +
          "px;bottom:" +
          bottom +
          "px;left:" +
          left +
          "px;width:auto;height:auto";
      } else {
        const height = String(pane.chromeHeight ?? 32) + "px";
        this.chrome(source(pane.chromeUrl)).style.cssText = "height:" + height;
        this.frame.style.cssText = "height:calc(100% - " + height + ")";
      }

      this.frame.title = tab.title;
      this.frame.style.borderRadius = pane.cornerRadius + "px";
      this.frame.style.boxShadow = pane.shadow ? "0 8px 30px #0003" : "none";
      this.frame.style.zoom = String(tab.zoomFactor);
      this.style.zIndex = String(pane.zIndex);
      const safe = source(tab.url);

      if (tab.loading || this.frame.getAttribute("src") !== safe) {
        this.frame.src = safe;
      }
    }
  }

  class Overlay extends HTMLElement {
    constructor() {
      super();
      const style = document.createElement("style");
      style.textContent = ":host{display:block} :host(:not([open])),:host([hidden]){display:none!important}";
      this.attachShadow({ mode: "open" }).append(style, document.createElement("slot"));
    }
    private readonly dismiss = (event: Event) => {
      const open = Array.filter([...overlays], (item) => item.hasAttribute("open"));

      if (open.at(-1) === this && !event.defaultPrevented) {
        notify(this, "overlay-dismiss", {});
      }
    };
    private readonly escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        this.dismiss(event);
      }
    };
    private readonly outside = (event: PointerEvent) => {
      if (!event.composedPath().includes(this)) {
        this.dismiss(event);
      }
    };
    connectedCallback() {
      observe(this, overlays);
      document.addEventListener("keydown", this.escape);
      document.addEventListener("pointerdown", this.outside, true);
    }
    disconnectedCallback() {
      remove(this, overlays);
      document.removeEventListener("keydown", this.escape);
      document.removeEventListener("pointerdown", this.outside, true);
    }
  }

  if (registry.get("malleable-layout") === undefined) {
    registry.define("malleable-layout", LayoutHost);
  }

  if (registry.get("malleable-pane") === undefined) {
    registry.define("malleable-pane", Pane);
  }

  if (registry.get("malleable-overlay") === undefined) {
    registry.define("malleable-overlay", Overlay);
  }
}

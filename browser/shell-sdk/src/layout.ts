import type { ShellLayer } from "./bridge.ts";
import type { Layout, PaneLayout, Rect } from "./protocol.ts";

/** Everything about a pane but its bounds, which come from the element. `undefined` drops the pane. */
export type PaneSpec = Omit<PaneLayout, "bounds">;

export type GetPaneSpec = (rect: Rect) => PaneSpec | undefined;

interface LayoutTarget {
  readonly layer: ShellLayer;
  readonly window: { readonly setLayout: (layout: Layout) => Promise<void> };
}

export interface LayoutControllerOptions {
  /** Defers a flush; defaults to `requestAnimationFrame` so many DOM changes send one layout. */
  readonly schedule?: (flush: () => void) => void;
  /** Called when the host rejects a layout (an unknown tab, a tab of another window, stock chrome on). */
  readonly onError?: (error: Error) => void;
}

const roundRect = (rect: Rect): Rect => {
  const x = Math.round(rect.x);
  const y = Math.round(rect.y);

  return {
    x,
    y,
    width: Math.max(0, Math.round(rect.x + rect.width) - x),
    height: Math.max(0, Math.round(rect.y + rect.height) - y),
  };
};

const elementRect = (element: Element): Rect => {
  const box = element.getBoundingClientRect();

  return roundRect({ x: box.left, y: box.top, width: box.width, height: box.height });
};

const defaultSchedule = (flush: () => void) => {
  if ("requestAnimationFrame" in globalThis) {
    globalThis.requestAnimationFrame(() => flush());

    return;
  }

  queueMicrotask(flush);
};

/**
 * Keeps `shell.setLayout` in step with DOM elements that stand in for panes.
 *
 * - Watches each element with `ResizeObserver`, the document with `MutationObserver`, and window
 *   resize and scroll, then rebuilds the layout once per frame.
 * - Sends only when the panes or overlay rects actually changed, so the host never re-lays out
 *   for nothing.
 * - Sends only from Layer 0. On Layer 2 or a pane titlebar it stays silent: those pages must never
 *   replace the base layer's panes.
 */
export class LayoutController {
  readonly enabled: boolean;
  private readonly sources = new Map<Element, GetPaneSpec>();
  private readonly resize?: ResizeObserver;
  private readonly mutations?: MutationObserver;
  private overlayRects: ReadonlyArray<Rect> = [];
  private last?: string;
  private pending = false;
  private disposed = false;
  private readonly onWindowChange = () => this.schedule();

  constructor(
    private readonly shell: LayoutTarget,
    private readonly options: LayoutControllerOptions = {},
  ) {
    this.enabled = shell.layer === "base";

    if (!this.enabled) {
      return;
    }

    const schedule = this.onWindowChange;

    if ("ResizeObserver" in globalThis) {
      this.resize = new ResizeObserver(schedule);
    }

    if ("MutationObserver" in globalThis && "document" in globalThis) {
      this.mutations = new MutationObserver(schedule);
      this.mutations.observe(globalThis.document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["style", "class", "hidden"],
      });
    }

    globalThis.addEventListener?.("resize", schedule);
    globalThis.addEventListener?.("scroll", schedule, true);
  }

  /** Makes `element`'s rect a pane. Returns a function that removes it. */
  observe(element: Element, getSpec: GetPaneSpec) {
    if (!this.enabled || this.disposed) {
      return () => undefined;
    }

    this.sources.set(element, getSpec);
    this.resize?.observe(element);
    this.schedule();

    return () => {
      this.sources.delete(element);
      this.resize?.unobserve(element);
      this.schedule();
    };
  }

  /** Sets the Layer 0 regions that should capture input above the panes. */
  setOverlayRects(rects: ReadonlyArray<Rect>) {
    this.overlayRects = rects.map(roundRect);
    this.schedule();
  }

  /** Asks for a rebuild on the next frame, e.g. after a change the observers cannot see. */
  schedule() {
    if (!this.enabled || this.pending || this.disposed) {
      return;
    }

    this.pending = true;
    (this.options.schedule ?? defaultSchedule)(() => {
      this.pending = false;
      void this.flush();
    });
  }

  /** The layout the observed elements describe right now. */
  current(): Layout {
    const panes: Array<PaneLayout> = [];

    for (const [element, getSpec] of this.sources) {
      if (!element.isConnected) {
        continue;
      }

      const bounds = elementRect(element);
      const spec = getSpec(bounds);

      if (spec !== undefined) {
        panes.push({ ...spec, bounds });
      }
    }

    panes.sort((a, b) => a.zIndex - b.zIndex);

    return { panes, overlayRects: this.overlayRects };
  }

  /** Builds the layout now and sends it if it changed. Resolves whether it sent. */
  async flush(): Promise<boolean> {
    if (!this.enabled || this.disposed) {
      return false;
    }

    const layout = this.current();
    const key = JSON.stringify(layout);

    if (key === this.last) {
      return false;
    }

    this.last = key;

    try {
      await this.shell.window.setLayout(layout);

      return true;
    } catch (error) {
      this.last = undefined;
      this.options.onError?.(new Error("The host rejected shell.setLayout", { cause: error }));

      return false;
    }
  }

  dispose() {
    this.disposed = true;
    this.resize?.disconnect();
    this.mutations?.disconnect();
    this.sources.clear();
    globalThis.removeEventListener?.("resize", this.onWindowChange);
    globalThis.removeEventListener?.("scroll", this.onWindowChange, true);
  }
}

const controllers = new WeakMap<LayoutTarget, LayoutController>();

/**
 * Makes `element`'s rect the bounds of the pane `getSpec` describes, sharing one
 * `LayoutController` per shell. A no-op off Layer 0. Returns a function that removes the pane.
 */
export function observePaneRect(shell: LayoutTarget, element: Element, getSpec: GetPaneSpec) {
  const controller = controllers.get(shell) ?? new LayoutController(shell);
  controllers.set(shell, controller);

  return controller.observe(element, getSpec);
}

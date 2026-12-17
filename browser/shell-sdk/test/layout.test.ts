// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { LayoutController, observePaneRect, type Layout, type Rect } from "../src/index.ts";

afterEach(() => {
  document.body.replaceChildren();
});

/** A shell stand-in that records every layout it is sent. */
function target(layer: "base" | "overlay" | "titlebar" = "base") {
  const sent: Array<Layout> = [];
  const state = { reject: false };

  return {
    sent,
    state,
    shell: {
      layer,
      window: {
        setLayout: async (layout: Layout) => {
          if (state.reject) {
            throw new Error("pane.tabId must be a tab id string");
          }

          sent.push(layout);
        },
      },
    },
  };
}

/** An element whose `getBoundingClientRect` reports `rect`, since happy-dom does no layout. */
function paneElement(rect: Rect) {
  const element = document.createElement("div");
  const box = { ...rect };
  element.getBoundingClientRect = () =>
    DOMRect.fromRect({ x: box.x, y: box.y, width: box.width, height: box.height });
  document.body.append(element);

  return { element, box };
}

/** Collects scheduled flushes so the test decides when a frame runs. */
function frames() {
  const queue: Array<() => void> = [];

  return {
    schedule: (flush: () => void) => queue.push(flush),
    queue,
  };
}

const spec = (tabId: string) => () => ({
  tabId,
  windowId: "42",
  zIndex: 1,
  cornerRadius: 12,
  shadow: true,
  visible: true,
  contentInsets: { top: 36, left: 0, right: 0, bottom: 0 },
});

describe("LayoutController", () => {
  it("sends a layout only when panes or overlay rects change", async () => {
    const { shell, sent } = target();
    const clock = frames();
    const controller = new LayoutController(shell, { schedule: clock.schedule });
    const { element, box } = paneElement({ x: 10.4, y: 40.6, width: 800.2, height: 600 });

    controller.observe(element, spec("7"));
    expect(clock.queue).toHaveLength(1);

    await expect(controller.flush()).resolves.toBe(true);
    await expect(controller.flush()).resolves.toBe(false);
    await expect(controller.flush()).resolves.toBe(false);

    box.width = 900;
    await expect(controller.flush()).resolves.toBe(true);

    controller.setOverlayRects([{ x: 0, y: 0, width: 300, height: 200 }]);
    await expect(controller.flush()).resolves.toBe(true);
    await expect(controller.flush()).resolves.toBe(false);

    expect(sent).toEqual([
      {
        panes: [{ ...spec("7")(), bounds: { x: 10, y: 41, width: 801, height: 600 } }],
        overlayRects: [],
      },
      {
        panes: [{ ...spec("7")(), bounds: { x: 10, y: 41, width: 900, height: 600 } }],
        overlayRects: [],
      },
      {
        panes: [{ ...spec("7")(), bounds: { x: 10, y: 41, width: 900, height: 600 } }],
        overlayRects: [{ x: 0, y: 0, width: 300, height: 200 }],
      },
    ]);
    controller.dispose();
  });

  it("coalesces many changes into one scheduled frame", async () => {
    const { shell, sent } = target();
    const clock = frames();
    const controller = new LayoutController(shell, { schedule: clock.schedule });
    const a = paneElement({ x: 0, y: 0, width: 100, height: 100 });
    const b = paneElement({ x: 100, y: 0, width: 100, height: 100 });

    controller.observe(a.element, spec("1"));
    controller.observe(b.element, spec("2"));
    controller.schedule();
    expect(clock.queue).toHaveLength(1);

    clock.queue.shift()?.();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.panes.map((pane) => pane.tabId)).toEqual(["1", "2"]);
    controller.dispose();
  });

  it("drops panes whose spec is undefined, removed panes and disconnected elements", async () => {
    const { shell, sent } = target();
    const controller = new LayoutController(shell, { schedule: () => undefined });
    const a = paneElement({ x: 0, y: 0, width: 100, height: 100 });
    const b = paneElement({ x: 0, y: 0, width: 100, height: 100 });
    const c = paneElement({ x: 0, y: 0, width: 100, height: 100 });

    controller.observe(a.element, spec("1"));
    const removeB = controller.observe(b.element, spec("2"));
    controller.observe(c.element, () => undefined);
    await controller.flush();
    removeB();
    a.element.remove();
    await controller.flush();

    expect(sent.map((layout) => layout.panes.map((pane) => pane.tabId))).toEqual([["1", "2"], []]);
    controller.dispose();
  });

  it("never sends from the overlay layer or a pane titlebar", async () => {
    for (const layer of ["overlay", "titlebar"] as const) {
      const { shell, sent } = target(layer);
      const clock = frames();
      const controller = new LayoutController(shell, { schedule: clock.schedule });
      const { element } = paneElement({ x: 0, y: 0, width: 100, height: 100 });

      controller.observe(element, spec("1"));
      controller.setOverlayRects([{ x: 0, y: 0, width: 1, height: 1 }]);

      expect(controller.enabled).toBe(false);
      expect(clock.queue).toHaveLength(0);
      await expect(controller.flush()).resolves.toBe(false);
      expect(sent).toEqual([]);

      observePaneRect(shell, element, spec("1"));
      expect(sent).toEqual([]);
    }
  });

  it("reports a rejected layout and sends it again on the next flush", async () => {
    const { shell, sent, state } = target();
    const errors: Array<string> = [];

    const controller = new LayoutController(shell, {
      schedule: () => undefined,
      onError: (error) => errors.push(error.message),
    });

    const { element } = paneElement({ x: 0, y: 0, width: 100, height: 100 });
    controller.observe(element, spec("1"));

    state.reject = true;
    await expect(controller.flush()).resolves.toBe(false);
    state.reject = false;
    await expect(controller.flush()).resolves.toBe(true);

    expect(errors).toEqual(["The host rejected shell.setLayout"]);
    expect(sent).toHaveLength(1);
    controller.dispose();
  });
});

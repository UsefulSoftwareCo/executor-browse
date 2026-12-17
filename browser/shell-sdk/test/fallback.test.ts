// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSafeFallback } from "../src/index.ts";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

const banner = () => document.getElementById("malleable-safe-fallback");

describe("installSafeFallback", () => {
  it("shows a recovery banner when nothing rendered before the timeout", () => {
    const reasons: Array<string> = [];
    const reloads: Array<string> = [];
    const root = document.createElement("main");
    document.body.append(root);

    const fallback = installSafeFallback({
      root,
      timeoutMs: 500,
      fallbackUrl: "/starter.html",
      reload: () => {
        reloads.push("reload");
      },
      onFallback: (reason) => reasons.push(reason),
    });

    vi.advanceTimersByTime(499);
    expect(banner()).toBeNull();
    vi.advanceTimersByTime(1);

    expect(reasons).toEqual(["nothing rendered after 500 ms"]);
    expect(banner()?.getAttribute("role")).toBe("alert");
    const found = banner()?.querySelectorAll("button");
    const buttons = Array.from(found ?? [], (button) => button.textContent);
    expect(buttons).toEqual(["Reload", "Open fallback shell"]);
    banner()?.querySelector("button")?.click();
    expect(reloads).toEqual(["reload"]);

    fallback.dispose();
    expect(banner()).toBeNull();
  });

  it("stays quiet when the shell rendered or called markReady", () => {
    const root = document.createElement("main");
    document.body.append(root);
    const rendered = installSafeFallback({ root, timeoutMs: 100 });
    root.append(document.createElement("nav"));
    vi.advanceTimersByTime(100);
    expect(banner()).toBeNull();
    rendered.dispose();

    const empty = document.createElement("section");
    document.body.append(empty);
    const ready = installSafeFallback({ root: empty, timeoutMs: 100 });
    ready.markReady();
    vi.advanceTimersByTime(100);
    expect(banner()).toBeNull();
    ready.dispose();
  });

  it("shows the banner as soon as boot throws, once", () => {
    const reasons: Array<string> = [];
    const fallback = installSafeFallback({ timeoutMs: 10_000, onFallback: (reason) => reasons.push(reason) });

    window.dispatchEvent(new ErrorEvent("error", { message: "App is not defined" }));
    window.dispatchEvent(new ErrorEvent("error", { message: "second" }));

    expect(reasons).toEqual(["App is not defined"]);
    expect(document.querySelectorAll("#malleable-safe-fallback")).toHaveLength(1);
    fallback.dispose();
  });

  it("ignores errors after markReady", () => {
    const reasons: Array<string> = [];
    const fallback = installSafeFallback({ onFallback: (reason) => reasons.push(reason) });

    fallback.markReady();
    window.dispatchEvent(new ErrorEvent("error", { message: "late" }));

    expect(reasons).toEqual([]);
    fallback.dispose();
  });
});

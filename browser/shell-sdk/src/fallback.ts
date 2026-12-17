export interface SafeFallbackOptions {
  /** The element the shell renders into. Defaults to `document.body`. */
  readonly root?: Element;
  /** How long boot may take before the watchdog checks the root. Defaults to 4000 ms. */
  readonly timeoutMs?: number;
  /** A known-good shell (e.g. the starter you forked from) the banner offers to open instead. */
  readonly fallbackUrl?: string;
  /** Whether the shell drew real content. Defaults to "the root has visible elements or text". */
  readonly isRendered?: (root: Element) => boolean;
  /** Reloads the shell. Defaults to `location.reload()`; pass `shell.window.reloadShell` natively. */
  readonly reload?: () => void | Promise<void>;
  /** Runs when the banner appears, with why. */
  readonly onFallback?: (reason: string) => void;
}

export interface SafeFallback {
  /** Call once the shell is up; cancels the watchdog. */
  markReady(): void;
  /** Shows the recovery banner now. */
  trigger(reason: string): void;
  /** Removes listeners, the timer and any banner. */
  dispose(): void;
}

const BANNER_ID = "malleable-safe-fallback";

const hasContent = (root: Element) =>
  [...root.children].some((child) => child.id !== BANNER_ID && child.tagName !== "SCRIPT") ||
  (root.textContent ?? "").trim() !== "";

/**
 * A boot watchdog for shells you are editing live. If the page throws while booting, or has drawn
 * nothing after `timeoutMs`, it shows a banner with Reload and (with `fallbackUrl`) a way back to
 * a known-good shell, so a bad edit never leaves the window blank. The native `Cmd+Alt+Shift+R`
 * rail still reloads the shell from anywhere.
 */
export function installSafeFallback(options: SafeFallbackOptions = {}): SafeFallback {
  const doc = globalThis.document;
  const status = { ready: false, shown: false };
  const root = () => options.root ?? doc.body;
  const isRendered = options.isRendered ?? hasContent;

  const render = (reason: string) => {
    const banner = doc.createElement("div");
    banner.id = BANNER_ID;
    banner.setAttribute("role", "alert");
    banner.style.cssText =
      "position:fixed;inset:12px 12px auto 12px;z-index:2147483647;padding:12px 14px;border-radius:10px;" +
      "background:#2b1215;color:#ffd7d9;font:13px/1.4 system-ui,sans-serif;display:flex;gap:10px;" +
      "align-items:center;box-shadow:0 8px 30px rgba(0,0,0,.45);-webkit-app-region:no-drag";
    const text = doc.createElement("span");
    text.style.flex = "1";
    text.textContent = `The shell did not start: ${reason}. Cmd+Alt+Shift+R also reloads it.`;
    const reload = doc.createElement("button");
    reload.textContent = "Reload";
    reload.addEventListener("click", () => {
      if (options.reload === undefined) {
        globalThis.location.reload();

        return;
      }

      void options.reload();
    });
    banner.append(text, reload);
    const fallbackUrl = options.fallbackUrl;

    if (fallbackUrl !== undefined) {
      const back = doc.createElement("button");
      back.textContent = "Open fallback shell";
      back.addEventListener("click", () => globalThis.location.replace(fallbackUrl));
      banner.append(back);
    }

    (doc.body ?? doc.documentElement).append(banner);
  };

  const trigger = (reason: string) => {
    if (status.shown) {
      return;
    }

    status.shown = true;
    render(reason);
    options.onFallback?.(reason);
  };

  const onError = (event: ErrorEvent) => {
    if (!status.ready) {
      trigger(event.message === "" ? "a script error" : event.message);
    }
  };

  const onRejection = () => {
    if (!status.ready) {
      trigger("an unhandled promise rejection");
    }
  };

  globalThis.addEventListener("error", onError);
  globalThis.addEventListener("unhandledrejection", onRejection);

  const timer = globalThis.setTimeout(() => {
    if (!status.ready && !isRendered(root())) {
      trigger(`nothing rendered after ${options.timeoutMs ?? 4000} ms`);
    }
  }, options.timeoutMs ?? 4000);

  const stopWatching = () => {
    globalThis.clearTimeout(timer);
    globalThis.removeEventListener("error", onError);
    globalThis.removeEventListener("unhandledrejection", onRejection);
  };

  return {
    markReady() {
      status.ready = true;
      stopWatching();
    },
    trigger,
    dispose() {
      stopWatching();
      doc.getElementById(BANNER_ID)?.remove();
    },
  };
}

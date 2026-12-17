import type { ShellBridge } from "./protocol.ts";

/** Which of the shell's pages this document is. */
export type ShellLayer = "base" | "overlay" | "titlebar";

/** Whether `value` has the bridge's shape. The host-global boundary: nothing else here is untyped. */
export const isShellBridge = (value: unknown): value is ShellBridge =>
  typeof value === "object" &&
  value !== null &&
  "invoke" in value &&
  typeof value.invoke === "function" &&
  "subscribe" in value &&
  typeof value.subscribe === "function";

/** The bridge the native host installed before the page's first script, if this page has one. */
export function nativeBridge(): ShellBridge | undefined {
  const candidate: unknown = Object.getOwnPropertyDescriptor(globalThis, "__malleableShell")?.value;

  return isShellBridge(candidate) ? candidate : undefined;
}

/**
 * Where this document sits in the compositor. The host loads Layer 0 at `<shellUrl>?win=<id>`, Layer 2
 * at `<shellUrl>?layer=overlay&win=<id>` and a pane's titlebar (`chromeUrl`) with `?tabId=<id>`.
 */
export function layerOf(search: string): ShellLayer {
  const query = new URLSearchParams(search);

  if (query.get("layer") === "overlay") {
    return "overlay";
  }

  return query.has("tabId") ? "titlebar" : "base";
}

/** The `win=` window id the host appends to Layer 0 and Layer 2, if any. */
export const windowIdOf = (search: string) => new URLSearchParams(search).get("win") ?? undefined;

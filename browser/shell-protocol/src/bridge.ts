import { Option, Schema as S } from "effect";
import { createBrowserBridge } from "./browser.ts";
import { Methods, ShellEvent, type Method, type Params, type Response } from "./protocol.ts";

export { createBrowserBridge };

export interface ShellBridge {
  readonly native?: boolean;
  readonly targetUrl?: (tabId: string, url: string) => void;
  invoke<K extends Method>(method: K, params: Params<K>): Promise<Response<Method>>;
  subscribe(listener: (event: ShellEvent) => void): () => void;
}

declare global {
  interface Window {
    __malleableShell?: ShellBridge;
  }
}

interface Runtime {
  override: Option.Option<ShellBridge>;
  fallback?: ShellBridge;
}

const runtime: Runtime = { override: Option.none() };

export function setShellBridge(bridge?: ShellBridge) {
  const previous = runtime.override;
  runtime.override = Option.fromNullishOr(bridge);

  return () => {
    runtime.override = previous;
  };
}

const native = () => Option.getOrUndefined(runtime.override) ?? globalThis.window?.__malleableShell;

export function isNativeShell() {
  const current = native();

  return current !== undefined && current.native !== false;
}

export const getShellBridge = () => native() ?? (runtime.fallback ??= createBrowserBridge());

/**
 * Calls `method` on the shell bridge, validating both sides. Context ids such as `"default"` or a
 * context's UUID pass through unchanged: which context a space uses is the app's to decide.
 */
export function invoke<K extends Method>(
  method: K,
  params: Params<K>,
  bridge = getShellBridge(),
): Promise<Response<K>> {
  const spec = Methods[method];

  return S.decodePromise(spec.args)(params)
    .then((args) => bridge.invoke(method, args))
    .then((raw) =>
      S.decodeUnknownPromise(spec.success)(raw === null && spec.success === S.Void ? undefined : raw),
    );
}

export function subscribe(listener: (event: ShellEvent) => void, bridge = getShellBridge()) {
  const valid = S.is(ShellEvent);

  return bridge.subscribe((event) => {
    if (!valid(event)) {
      throw new Error("Invalid shell event");
    }

    listener(event);
  });
}

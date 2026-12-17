import { preventChromeZoom, suppressChromeMenu } from "./chrome-events.ts";
import "./watchdog.ts";
import { Effect, Layer } from "effect";
import { SecureRandom } from "effect/crypto";
import { BrowserHost } from "effect/ui/html";
import { Shell } from "@squishy/shell";
import { ShellApp } from "./app.ts";
import { busLayer, shellBus } from "./bus.ts";
import { Overlay } from "./overlay.ts";
import { WorkspaceClient, workspaceLayer } from "./persist.ts";
import "./style.css";

const root = document.getElementById("browser");

if (root === null) {
  throw new Error("Missing browser root");
}

const params = new URL(location.href).searchParams;

const native = Shell.isNativeShell();

const viewport = { width: innerWidth, height: innerHeight };

const origin = location.origin;

// A native window's Layer 0 and Layer 2 share its channel; a browser page keeps its own.
const bus = shellBus(params, native, () => SecureRandom.uuidV4Unsafe());

Shell.registerShellElements(bus);

preventChromeZoom();

const overlayLayer = (element: HTMLElement, standalone: boolean) =>
  BrowserHost.mount(Overlay, { viewport, origin, standalone, autoReload: native && standalone }, element, {
    head: false,
  });

function page(root: HTMLElement) {
  if (params.get("layer") === "overlay") {
    document.documentElement.classList.add("overlay-page");

    return overlayLayer(root, true).pipe(Layer.provide([Shell.layer, busLayer(bus)]));
  }

  const shell = BrowserHost.mount(ShellApp, { viewport, origin, native }, root, { head: false }).pipe(
    Layer.provide([
      Shell.layer,
      busLayer(bus),
      workspaceLayer.pipe(Layer.provideMerge(WorkspaceClient.forHost(native))),
    ]),
  );

  if (native) {
    return shell;
  }

  // A regular browser has no Layer 2 WebView, so the overlays render in this page above the panes.
  const overlay = document.createElement("div");
  overlay.id = "overlay";
  document.body.append(overlay);

  return Layer.merge(shell, overlayLayer(overlay, false).pipe(Layer.provide([Shell.layer, busLayer(bus)])));
}

void page(root).pipe(Layer.launch, Effect.runPromise);

document.addEventListener("contextmenu", suppressChromeMenu);

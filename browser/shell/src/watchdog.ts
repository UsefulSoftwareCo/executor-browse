import { invoke } from "@squishy/shell/bridge";
import { installSafeFallback } from "@squishy/shell-sdk/fallback";

const root = document.getElementById("browser");

const bridge = window.__malleableShell;

const recovery = installSafeFallback({
  root: root ?? document.body,
  isRendered: () => root !== null && root.firstElementChild !== null,
  reload: () => (bridge === undefined ? location.reload() : void bridge.invoke("window.reloadShell", {})),
  onFallback: () => {
    const banner = document.getElementById("malleable-safe-fallback");
    const reload = banner?.querySelector("button");

    if (reload !== undefined && reload !== null) {
      reload.textContent = "Reload Shell";
    }

    if (bridge !== undefined && banner !== null) {
      const recover = document.createElement("button");
      recover.textContent = "Recover Stock UI";
      recover.addEventListener("click", () => {
        void invoke("shell.resetToStockUi", {}, bridge).then(
          ({ ok }) => {
            recover.textContent = ok ? "Stock UI restored" : "Recovery failed";
          },
          () => {
            recover.textContent = "Recovery unavailable";
          },
        );
      });

      const stock = document.createElement("button");
      stock.textContent = "Toggle Stock Chrome";
      stock.addEventListener("click", () => {
        void bridge.invoke("window.toggleStockChrome", {});
      });
      banner.append(recover, stock);
    }
  },
});

if (root !== null) {
  const observer = new MutationObserver(() => {
    if (root.firstElementChild !== null) {
      observer.disconnect();
      recovery.dispose();
    }
  });

  observer.observe(root, { childList: true });
}

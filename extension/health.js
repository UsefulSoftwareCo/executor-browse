"use strict";

function syncHealth(state) {
  const { paused, summary, error, busy, lastSyncAt } = state;
  const devices = (summary?.p2p?.peers || []).filter((p) => !p.revoked);
  const online = devices.filter((p) => p.connected).length;
  const total = devices.length;
  if (state.consented === false) return "off";
  if (paused) return "paused";
  if (error) return "error";
  if (state.connecting) return "connecting";
  if (state.reconnecting) return "reconnecting";
  if (!summary?.p2p) return "offline";
  // A site warning is amber. Device outages outrank it, like every red state above.
  if (total && !online) return "waiting";
  if (online < total) return "partial";
  if (state.captureWarnings?.length) return "warning";
  if (!total) return "unpaired";
  if (busy) return "syncing";
  if (!lastSyncAt) return "initial";
  if (Date.now() - lastSyncAt > 180000) return "stale";
  return "healthy";
}

function toolbarHealth(state) {
  const kind = syncHealth(state);
  const badges = {
    off: ["", "#60606D", "Sync off · Open to set up"],
    healthy: ["✓", "#137653", "Up to date"],
    paused: ["Ⅱ", "#60606D", "Sync paused"],
    connecting: ["…", "#696177", "Connecting…"],
    reconnecting: ["…", "#696177", "Reconnecting…"],
    offline: ["×", "#C03647", "Can’t reach the companion on this computer"],
    error: ["!", "#C03647", "Sync issue · Open Settings → Advanced"],
    warning: ["!", "#A85B00", "Some site data needs attention"],
    waiting: ["×", "#C03647", "No other device online · Open Devices for help"],
    partial: ["!", "#A85B00", "Some devices are offline · Open Devices for help"],
    unpaired: ["+", "#696177", "Add a device"],
    syncing: ["…", "#7054BA", "Syncing"],
    initial: ["…", "#696177", "Waiting for first sync"],
    stale: ["!", "#A85B00", "No recent sync"],
  };
  let [text, color, detail] = badges[kind];
  const count = state.pendingReloadOrigins?.length || 0;
  if (count) {
    detail += " · " + count + (count === 1 ? " site needs a reload" : " sites need a reload");
    if (kind === "healthy" || kind === "syncing") {
      text = count > 99 ? "99+" : String(count);
      color = "#7054BA";
    }
  }
  // Another device waiting on a sign-in here outranks everything but a stopped
  // or failing sync, which would keep the live view from opening anyway.
  const asks = state.pendingTakeovers || [];
  if (asks.length && !["off", "paused", "error"].includes(kind)) {
    const [first] = asks;
    text = asks.length > 9 ? "9+" : asks.length === 1 ? "!" : String(asks.length);
    color = "#2563EB";
    detail = "Sign-in requested" + (first.siteKey ? " for " + first.siteKey : "") +
      (first.deviceName ? " on " + first.deviceName : "") +
      (asks.length > 1 ? " · " + (asks.length - 1) + " more" : "");
  }
  return { text, color, title: "Executor Browse · " + detail };
}

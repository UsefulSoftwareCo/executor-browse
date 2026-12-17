"use strict";

function watchTabs(s) {
  for (const event of [
    chrome.tabs.onCreated,
    chrome.tabs.onRemoved,
    chrome.tabs.onMoved,
    chrome.tabs.onUpdated,
    chrome.tabs.onActivated,
  ]) {
    listen(s, event, () => schedule(s, "tabs", 300, () => sendTabs(s)));
  }
  listen(s, chrome.tabs.onUpdated, (tabId, change, tab) => {
    if (change.status === "complete" && !tab.incognito && allowed(tab.url)) {
      const site = siteKeyForHost(new URL(tab.url).hostname);
      schedule(s, "site:" + site, 900, () => flushSite(s, site, false));
    }
  });
}

function tabInfo(tab) {
  return {
    tabId: tab.id,
    url: tab.url,
    title: tab.title || tab.url,
    pinned: !!tab.pinned,
    active: !!tab.active,
  };
}

async function visibleTabs(s) {
  guard(s);
  const tabs = await chrome.tabs.query({});
  guard(s);
  return tabs.filter((tab) => !tab.incognito && allowed(tab.url));
}

async function sendTabs(s) {
  if (s.accepted?.has("tabs-sync"))
    scoped(s, { tag: "TabsSnapshot", tabs: (await visibleTabs(s)).map(tabInfo) });
}

// MV3 prohibits running code supplied by a remote command. Only bundled,
// read-only DOM expressions can run in an extension tab.
function inspectPage(expected, expression) {
  if (location.origin !== expected) return { error: "Tab navigated." };
  if (expression === null)
    return { title: document.title, url: location.href, text: document.body.innerText };
  const fields = {
    "document.title": document.title,
    "location.href": location.href,
    "location.origin": location.origin,
    "document.body.innerText": document.body.innerText,
    "document.body.textContent": document.body.textContent,
  };
  if (Object.hasOwn(fields, expression)) return { value: fields[expression] };
  const match = /^document\.querySelector\((["'])(.*?)\1\)\.(innerText|textContent|href|title)$/.exec(
    expression,
  );
  if (match) return { value: document.querySelector(match[2])?.[match[3]] ?? null };
  return { error: "Unsupported Chrome expression. Use a read-only DOM property." };
}

async function command(s, { requestId, method, params = {} }) {
  const reply = { tag: "CommandResponse", requestId };
  try {
    if (!s.accepted.has("tab-commands")) throw Error("Tab commands are disabled.");
    let result;
    if (method === "browser_open_tab") {
      if (!allowed(params.url)) throw Error("Site unavailable.");
      const tab = await chrome.tabs.create({ url: params.url });
      result = tabInfo({ ...tab, url: tab.url || params.url });
    } else {
      const tabs = await visibleTabs(s);
      const tab = tabs.find((t) => (params.tabId != null ? String(t.id) === String(params.tabId) : t.active));
      guard(s);
      if (method === "browser_list_tabs") result = { tabs: tabs.map(tabInfo) };
      else if (!tab || tab.pendingUrl) throw Error("Tab unavailable.");
      else if (method === "browser_close_tab") {
        if (params.tabId == null) throw Error("Missing tab ID.");
        await chrome.tabs.remove(tab.id);
        result = { closed: true };
      } else if (["browser_snapshot", "browser_eval"].includes(method)) {
        const [{ result: data }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: inspectPage,
          args: [new URL(tab.url).origin, method === "browser_snapshot" ? null : String(params.expression)],
        });
        if (!data || data.error) throw Error(data?.error || "Cannot inspect page.");
        result = data;
      } else throw Error("Unknown tab command.");
    }
    send(s, { ...reply, ok: true, result });
  } catch (e) {
    send(s, { ...reply, ok: false, error: e.message });
  }
}

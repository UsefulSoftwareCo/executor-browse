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

async function visibleTabs(s, query = {}) {
  guard(s);
  const tabs = await chrome.tabs.query(query);
  guard(s);
  return tabs.filter((tab) => !tab.incognito && allowed(tab.url));
}

async function sendTabs(s) {
  if (s.accepted?.has("tabs-sync"))
    scoped(s, { tag: "TabsSnapshot", tabs: (await visibleTabs(s)).map(tabInfo) });
}

// MV3 prohibits running code supplied by a remote command. Keep browser_eval read-only.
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

async function actOnPage({ origin, params }) {
  if (location.origin !== origin) return { error: "Tab navigated." };
  const { action, selector, x, y, text, enter } = params;
  const atPoint = () => Number.isFinite(x) && Number.isFinite(y) && document.elementFromPoint(x, y);
  const press = (target, key) => {
    if (!target || typeof key !== "string" || !key) return { error: "Missing key." };
    const init = { key: key === "Space" ? " " : key, bubbles: true, cancelable: true, composed: true };
    target.dispatchEvent(new KeyboardEvent("keydown", init));
    target.dispatchEvent(new KeyboardEvent("keyup", init));
    return {};
  };
  if (action === "press") return press(document.activeElement, params.key);
  if (action === "scroll") {
    const { deltaX = 0, deltaY = 600 } = params;
    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) return { error: "Invalid scroll distance." };
    let target;
    if (x != null || y != null) {
      target = atPoint();
      if (!target) return { error: "Invalid scroll point." };
      while (target) {
        const style = getComputedStyle(target);
        if ((deltaY && target.scrollHeight > target.clientHeight && /auto|scroll/.test(style.overflowY)) ||
            (deltaX && target.scrollWidth > target.clientWidth && /auto|scroll/.test(style.overflowX))) break;
        target = target.parentElement;
      }
    }
    (target || window).scrollBy({ left: deltaX, top: deltaY, behavior: "instant" });
    return {};
  }
  if (action !== "type" && action !== "click") return { error: "Unknown action." };
  if (selector != null && (typeof selector !== "string" || !selector.trim()))
    return { error: "Invalid selector." };
  const el = selector ? document.querySelector(selector) : action === "click" ? atPoint() : document.activeElement;
  if (!el || el.matches(":disabled")) return { error: "Target unavailable." };
  if (selector) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  if (action === "click") {
    const control = el.closest("button, a[href], input, textarea, select, [tabindex], [contenteditable]");
    if (control?.matches(":disabled")) return { error: "Target unavailable." };
    if (control) control.focus();
    else document.activeElement?.blur();
    if (!el.isConnected || !el.click) return { error: "Cannot click target." };
    el.click();
    return {};
  }
  if ((!text && enter !== true) || (text != null && typeof text !== "string"))
    return { error: "Missing text." };
  if (!el.isContentEditable && (!el.matches("input, textarea") || el.readOnly))
    return { error: "Target is not editable." };
  el.focus();
  await Promise.resolve();
  if (document.activeElement !== el) return { error: "Target lost focus." };
  if (text && !document.execCommand("insertText", false, text)) return { error: "Cannot insert text." };
  if (enter !== true) return {};
  await Promise.resolve();
  if (document.activeElement !== el) return { error: "Target lost focus." };
  return press(el, "Enter");
}

async function command(s, { requestId, method, params = {} }) {
  const reply = { tag: "CommandResponse", requestId };
  try {
    if (!s.accepted.has("tab-commands")) throw Error("Tab commands are disabled.");
    let result;
    if (method === "browser_open_tab") {
      if (!allowed(params.url)) throw Error("Site unavailable.");
      const tab = await chrome.tabs.create({ url: params.url, active: params.active !== false });
      result = tabInfo({ ...tab, url: tab.url || params.url });
    } else {
      const implicit = method !== "browser_list_tabs" && params.tabId == null;
      const tabs = await visibleTabs(s, implicit ? { active: true, lastFocusedWindow: true } : {});
      const tab = tabs.find((t) => (params.tabId != null ? String(t.id) === String(params.tabId) : t.active));
      guard(s);
      if (method === "browser_list_tabs") result = { tabs: tabs.map(tabInfo) };
      else if (!tab || tab.pendingUrl) throw Error("Tab unavailable.");
      else if (method === "browser_close_tab") {
        if (params.tabId == null) throw Error("Missing tab ID.");
        await chrome.tabs.remove(tab.id);
        result = { closed: true };
      } else if (method === "browser_action") {
        if (params.action === "navigate") {
          if (!allowed(params.url)) throw Error("Site unavailable.");
          await chrome.tabs.update(tab.id, { url: params.url });
          result = { tabId: tab.id, url: params.url };
        } else {
          const [frame] = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: actOnPage,
            args: [{ origin: new URL(tab.url).origin, params }],
          });
          if (!frame?.result || frame.result.error)
            throw Error(frame?.result?.error || "Cannot perform action.");
          result = { tabId: tab.id };
        }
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

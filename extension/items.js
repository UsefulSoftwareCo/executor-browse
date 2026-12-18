"use strict";

// Compare native results to the post-write baseline, including delayed Chrome events.
// Queue both directions together so a remote event never observes a half-applied batch.
function itemTask(s, fn) {
  const task = s.queue.then(() => {
    guard(s);
    return fn();
  });
  s.queue = task.catch((e) => report(s, e));
  return task;
}

function watchItems(s) {
  for (const event of [
    chrome.bookmarks.onCreated,
    chrome.bookmarks.onChanged,
    chrome.bookmarks.onMoved,
    chrome.bookmarks.onRemoved,
  ]) {
    listen(s, event, () => schedule(s, "bookmarks", 300, () => itemTask(s, () => syncBookmarks(s))));
  }
  const visits = new Map();
  function flushVisits() {
    schedule(s, "history", 300, () =>
      itemTask(s, async () => {
        const changed = new Map(visits);
        visits.clear();
        await syncHistory(s, changed);
      }),
    );
  }
  listen(s, chrome.history.onVisited, (item) => {
    if (!allowed(item.url)) return;
    visits.set(item.url, item);
    flushVisits();
  });
  listen(s, chrome.history.onVisitRemoved, ({ allHistory, urls }) => {
    if (allHistory) {
      visits.clear();
      return itemTask(s, () => syncHistory(s));
    }
    for (const url of urls) if (allowed(url)) visits.set(url, null);
    flushVisits();
  });
}

function cleanText(value, max) {
  return String(value || "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim()
    .slice(0, max);
}

function validItemUrl(url) {
  return typeof url === "string" && url.length <= 8192 && !/[\u0000-\u001f\u007f-\u009f]/.test(url) && allowed(url);
}

async function readBookmarks(s) {
  guard(s);
  const [root] = await chrome.bookmarks.getTree();
  const items = new Map();
  const folders = new Map();
  function visit(node, folder) {
    if (node.url) {
      if (validItemUrl(node.url))
        items.set(node.id, {
          title: cleanText(node.title, 4096),
          url: node.url,
          folder: cleanText(folder, 4096),
        });
    } else {
      const path = folder ? folder + " / " + node.title : node.title;
      folders.set(path, node.id);
      for (const child of node.children || []) visit(child, path);
    }
  }
  for (const child of root.children || []) visit(child, "");
  return { items, folders };
}

async function readHistory(s) {
  guard(s);
  const entries = await chrome.history.search({ text: "", startTime: 0, maxResults: 2147483647 });
  const items = new Map();
  for (const { url, title, lastVisitTime, visitCount } of entries) {
    if (validItemUrl(url))
      items.set(url, { url, title: cleanText(title, 4096), lastVisitTime, visitCount });
  }
  return items;
}

function tombstone(id) {
  const deletedAt = Date.now();
  return { id, itemKey: id, hlc: deletedAt, deletedAt };
}

const ITEM_BATCH = 500;

function sendItemBatches(s, tag, upserts, deletes) {
  if (upserts.length + deletes.length <= ITEM_BATCH) {
    scoped(s, { tag, upserts, deletes });
    return;
  }
  for (let i = 0; i < upserts.length; i += ITEM_BATCH) {
    scoped(s, { tag, upserts: upserts.slice(i, i + ITEM_BATCH), deletes: [] });
  }
  for (let i = 0; i < deletes.length; i += ITEM_BATCH) {
    scoped(s, { tag, upserts: [], deletes: deletes.slice(i, i + ITEM_BATCH) });
  }
}

async function syncBookmarks(s) {
  const { items } = await readBookmarks(s);
  const next = new Map(),
    delta = [],
    tombstones = [];
  for (const [nativeId, item] of items) {
    const prev = s.bookmarks.get(nativeId);
    const id = prev?.id || config.deviceId + ":" + nativeId;
    const hash = await digest(item);
    if (!allowed(item.url)) continue;
    next.set(nativeId, { id, hash, url: item.url });
    const updatedAt = Date.now();
    if (prev?.hash !== hash) delta.push({ ...item, id, hlc: updatedAt, updatedAt });
  }
  for (const [id, prev] of s.bookmarks) {
    if (next.has(id)) continue;
    if (!allowed(prev.url)) next.set(id, prev);
    else tombstones.push(tombstone(prev.id));
  }
  if (!delta.length && !tombstones.length) return;
  sendItemBatches(s, "BookmarksDelta", delta, tombstones);
  s.bookmarks = next;
  await saveState(s);
}

async function syncHistory(s, changed) {
  const items = changed || (await readHistory(s));
  const next = new Map(s.history),
    delta = [],
    tombstones = [];
  if (!changed) for (const url of s.history.keys()) if (!items.has(url) && allowed(url)) items.set(url, null);
  for (const [url, item] of items) {
    if (!item) {
      if (next.delete(url)) tombstones.push(tombstone(url));
      continue;
    }
    const { title, lastVisitTime, visitCount } = item;
    if (!validItemUrl(url)) continue;
    const prev = s.history.get(url);
    next.set(url, lastVisitTime);
    if (!prev || prev !== lastVisitTime)
      delta.push({
        url,
        title: cleanText(title, 4096),
        lastVisitTime: Number.isFinite(lastVisitTime) ? lastVisitTime : Date.now(),
        visitCount: Number.isFinite(visitCount) ? Math.trunc(visitCount) : 1,
        hlc: Math.floor(Number.isFinite(lastVisitTime) ? lastVisitTime : Date.now()),
      });
  }
  if (!delta.length && !tombstones.length) return;
  sendItemBatches(s, "HistoryDelta", delta, tombstones);
  s.history = next;
  await saveState(s);
}

async function syncItems(s) {
  await syncBookmarks(s);
  await syncHistory(s);
}

function resolveRootFolder(folders, title) {
  const lower = title.toLowerCase();
  const aliases =
    lower === "bookmark_bar" || lower === "bookmarks bar"
      ? ["bookmarks bar", "bookmark_bar"]
      : lower === "other" || lower === "other bookmarks"
        ? ["other bookmarks", "other"]
        : lower === "synced" || lower === "mobile" || lower === "mobile bookmarks"
          ? ["mobile bookmarks", "synced", "mobile"]
          : [lower];
  for (const [path] of folders) {
    if (!path.includes(" / ") && aliases.includes(path.toLowerCase())) return path;
  }
  return title;
}

function normalizeFolderPath(folders, folder) {
  const parts = (folder || "").split(" / ").filter(Boolean);
  if (!parts.length) return "";
  parts[0] = resolveRootFolder(folders, parts[0]);
  return parts.join(" / ");
}

async function parentFolder(s, folders, folder) {
  let parentId = folders.values().next().value;
  let path = "";
  const parts = normalizeFolderPath(folders, folder).split(" / ").filter(Boolean);
  for (const title of parts) {
    path = path ? path + " / " + title : title;
    if (!folders.has(path)) {
      guard(s);
      const node = await chrome.bookmarks.create({ parentId, title });
      folders.set(path, node.id);
    }
    parentId = folders.get(path);
  }
  return parentId;
}

async function applyBookmarks(s, changes) {
  const { items, folders } = await readBookmarks(s);
  const touched = new Map();
  for (const { url, title, folder, id: remoteId, deleted } of changes) {
    if (!remoteId) throw Error("Missing bookmark ID.");
    const normalizedFolder = normalizeFolderPath(folders, folder);
    const match = [...s.bookmarks].find(([, entry]) => entry.id === remoteId);
    let id =
      match?.[0] ||
      [...items].find(([, entry]) => entry.url === url && (!normalizedFolder || entry.folder === normalizedFolder))?.[0];
    guard(s);
    if (deleted) {
      if (id && items.has(id)) {
        await chrome.bookmarks.remove(id);
        s.bookmarks.delete(id);
      }
      continue;
    }
    if (!allowed(url)) continue;
    const details = { title: title || url, url };
    if (id && items.has(id)) {
      await chrome.bookmarks.update(id, details);
      if (normalizedFolder && normalizedFolder !== items.get(id).folder) {
        const parentId = await parentFolder(s, folders, normalizedFolder);
        guard(s);
        await chrome.bookmarks.move(id, { parentId });
      }
    } else {
      const parentId = await parentFolder(s, folders, normalizedFolder);
      guard(s);
      id = (await chrome.bookmarks.create({ ...details, parentId })).id;
    }
    touched.set(id, remoteId);
  }
  const after = await readBookmarks(s);
  for (const [id, remoteId] of touched) {
    if (after.items.has(id))
      s.bookmarks.set(id, {
        id: remoteId,
        url: after.items.get(id).url,
        hash: await digest(after.items.get(id)),
      });
  }
}

async function applyHistory(s, changes) {
  const items = await readHistory(s);
  const touched = new Set();
  for (const item of changes) {
    const url = item.url || item.id;
    if (!allowed(url)) continue;
    guard(s);
    if (item.deleted) {
      if (items.has(url)) await chrome.history.deleteUrl({ url });
      s.history.delete(url);
    } else {
      if (!items.has(url) || item.lastVisitTime > items.get(url).lastVisitTime)
        await chrome.history.addUrl({ url });
      touched.add(url);
    }
  }
  const after = await readHistory(s);
  for (const url of touched) {
    if (after.has(url)) s.history.set(url, after.get(url).lastVisitTime);
  }
}

async function applyItems(s, msg) {
  const changes = [
    ...(msg.items || []),
    ...(msg.deletes || msg.tombstones || []).map((item) => ({
      id: typeof item === "string" ? item : item.id || item.itemKey || item.url,
      deleted: true,
    })),
  ];
  // A reconnect can send an empty first page for each collection.
  if (!changes.length) return;
  if (msg.tag === "BookmarksSync") await applyBookmarks(s, changes);
  else await applyHistory(s, changes);
  await saveState(s);
}

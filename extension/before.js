"use strict";

// Runs before a page's own scripts, on a site another device has already synced
// and this one has not. It notes whether the page can be a first visit, so that
// what it stores by itself is not mistaken for a session. Anything that hints
// at a session counts as one: the update then goes through sq, which keeps both.
(() => {
  const key = Symbol.for("executor-browse.before");
  if (globalThis[key]) return;
  const note = globalThis[key] = { own: true, databases: true };
  const send = (message) => { try { chrome.runtime.sendMessage(message).catch(() => {}); } catch {} };
  // A page that opened and never said how it ended can have been used.
  const open = () => send({ type: "siteOpened" });
  if (globalThis.document?.prerendering) document.addEventListener("prerenderingchange", open, { once: true });
  else open();
  addEventListener("pageshow", (event) => { if (event.persisted) open(); });
  // A frame of the page can have had the clicks. Nobody knows when.
  let told = false;
  addEventListener("pagehide", () => send({ type: "siteLeft", late: told || navigator.userActivation?.hasBeenActive !== false }));
  // Someone is here. What changes from now on can be their sign-in.
  const stored = () => { try { return { ...localStorage }; } catch {} };
  for (const type of ["pointerdown", "keydown"]) addEventListener(type, (event) => {
    if (told || !event.isTrusted) return;
    told = true;
    send({ type: "siteUsed", stored: stored() });
  }, true);
  try {
    note.databases = indexedDB.databases().then((list) => list.length > 0, () => true);
    // Another tab of the site is storing something.
    addEventListener("storage", () => { note.own = true; });
    // The page can be coming back from a sign-in elsewhere.
    note.own = localStorage.length > 0 || sessionStorage.length > 0 ||
      /[?#&][\w.-]*(code|state|token|ticket|session|saml|auth)[\w.-]*=/i.test(location.search + location.hash);
  } catch {}
})();

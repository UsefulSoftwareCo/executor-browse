"use strict";

// Runs before a page's own scripts, on a site another device has already synced
// and this one has not. It notes whether the page can be a first visit, so that
// what it stores by itself is not mistaken for a session. Anything that hints
// at a session counts as one: the update then goes through sq, which keeps both.
(() => {
  const key = Symbol.for("executor-browse.before");
  if (globalThis[key]) return;
  const note = globalThis[key] = { own: true, databases: true };
  try {
    note.databases = indexedDB.databases().then((list) => list.length > 0, () => true);
    // Another tab of the site is storing something.
    addEventListener("storage", () => { note.own = true; });
    // The page can be coming back from a sign-in elsewhere.
    note.own = localStorage.length > 0 || sessionStorage.length > 0 ||
      /[?#&][\w.-]*(code|state|token|ticket|session|saml|auth)[\w.-]*=/i.test(location.search + location.hash);
  } catch {}
})();

import { Array, Record, String as Str } from "effect";

const pageKeys = {
  history: "CmdOrCtrl+Y",
  bookmarks: "CmdOrCtrl+Alt+B",
  downloads: "CmdOrCtrl+Shift+J",
  settings: "CmdOrCtrl+,",
};

export const browserPages = Record.keys(pageKeys);

const windowKeys = {
  ...pageKeys,
  spotlight: "CmdOrCtrl+K",
  newTab: "CmdOrCtrl+T",
  closeTab: "CmdOrCtrl+W",
  reopenTab: "CmdOrCtrl+Shift+T",
  focusOmnibox: "CmdOrCtrl+L",
  reload: "CmdOrCtrl+R",
  hardReload: "CmdOrCtrl+Shift+R",
  back: "CmdOrCtrl+[",
  forward: "CmdOrCtrl+]",
  lastTab: "CmdOrCtrl+9",
  nextTab: "Ctrl+Tab",
  previousTab: "Ctrl+Shift+Tab",
  nextTabArrow: "CmdOrCtrl+Alt+ArrowRight",
  previousTabArrow: "CmdOrCtrl+Alt+ArrowLeft",
  // The host reports these as Ctrl+Tab unless they have ids of their own. On macOS it can do so
  // anyway, for the arrows too.
  nextTabPage: "Ctrl+PageDown",
  previousTabPage: "Ctrl+PageUp",
  nextTabBracket: "Meta+Shift+]",
  previousTabBracket: "Meta+Shift+[",
  find: "CmdOrCtrl+F",
  zoomIn: "CmdOrCtrl+=",
  zoomOut: "CmdOrCtrl+-",
  zoomReset: "CmdOrCtrl+0",
  toggleBookmarksBar: "CmdOrCtrl+Shift+Y",
  bookmark: "CmdOrCtrl+D",
  devtools: "CmdOrCtrl+Alt+I",
  sidebar: "CmdOrCtrl+Shift+S",
  sidebarCtrl: "Ctrl+B",
  newIncognitoWindow: "CmdOrCtrl+Shift+N",
  newWindow: "CmdOrCtrl+N",
  print: "CmdOrCtrl+P",
  savePage: "CmdOrCtrl+S",
  viewSource: "CmdOrCtrl+Alt+U",
  tabSearch: "CmdOrCtrl+Shift+A",
  copyUrl: "CmdOrCtrl+Shift+C",
  popOut: "CmdOrCtrl+Shift+O",
};

export const shortcuts = [
  ...Array.map(Record.toEntries(windowKeys), ([id, accelerator]) => ({ id, accelerator })),
  ...Array.map(Array.range(1, 8), (n) => ({ id: "tab" + n, accelerator: "CmdOrCtrl+" + n })),
  ...Array.map(Array.range(1, 9), (n) => ({ id: "space" + n, accelerator: "Alt+" + n })),
];

/** Pressing Ctrl, with or without Shift, which the shell listens for only during a Ctrl+Tab walk. */
export const ctrlPresses = [
  { id: "ctrlPress", accelerator: "Control" },
  { id: "ctrlShiftPress", accelerator: "Shift+Control" },
];

const macKeys: Readonly<Record<string, string>> = {
  CmdOrCtrl: "⌘",
  Ctrl: "⌃",
  Alt: "⌥",
  Shift: "⇧",
  Enter: "↵",
  ArrowLeft: "←",
  ArrowRight: "→",
};

export const isMac = /^Mac/.test(globalThis.navigator?.platform ?? "");

export const shortcutLabel = (accelerator: string, mac: boolean) =>
  mac
    ? Array.join(
        Array.map(Str.split(accelerator, "+"), (key) => macKeys[key] ?? key),
        "",
      )
    : Str.replace(accelerator, "CmdOrCtrl", "Ctrl");

export const keyHints = Record.map(
  {
    ...windowKeys,
    cut: "CmdOrCtrl+X",
    copy: "CmdOrCtrl+C",
    paste: "CmdOrCtrl+V",
    openInNewWindow: "CmdOrCtrl+Enter",
    previousMatch: "Shift+Enter",
    nextMatch: "Enter",
    reloadShell: "CmdOrCtrl+Alt+Shift+R",
  },
  (accelerator) => shortcutLabel(accelerator, isMac),
);

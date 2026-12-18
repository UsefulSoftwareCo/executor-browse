import { strict as assert } from "node:assert";
import { webkit } from "playwright";
import { mkdir } from "node:fs/promises";

const desktopInstall = "curl -fsSL https://executor.sh/browse/install | bash";
const serverInstall = desktopInstall + " -s -- --headless";

const output = process.env.SQUISHY_POPUP_SHOTS;
if (output) await mkdir(output, { recursive: true });
const browser = await webkit.launch();
try {
  const page = await browser.newPage({ viewport: { width: 346, height: 600 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(() => {
    const peer = { name: "Home Mac", nodeId: "test-peer", connected: true };
    window.model = {
      consented: !location.search,
      vaultId: "personal",
      vaults: [
        { vaultId: "personal", name: "Personal" },
        { vaultId: "team", name: "Team" },
      ],
      paused: false,
      lastSyncAt: Date.now() - 120000,
      pendingReloadOrigins: [],
      excludedSites: [],
      summary: { cookies: { count: 3567 }, p2p: { nodeId: "test-self", name: "MacBook Pro", peers: [peer] } },
    };
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (value) => {
          if (window.clipboardBlocked) throw Error("Denied");
          window.copied = value;
        },
      },
    });
    window.messages = [];
    window.chrome = {
      tabs: {
        query: async () => {
          window.readTabs = true;
          return [{ url: "https://example.org/path" }];
        },
        create: async ({ url }) => {
          window.openedTab = url;
          return { id: 9, url };
        },
      },
      runtime: {
        getManifest: () => ({ version: "0.10.6" }),
        getURL: (path) => "chrome-extension://fixture/" + path.replace(/^\//, ""),
        sendMessage: async (msg) => {
          window.messages.push(msg.type);
          switch (msg.type) {
            case "openTakeover":
              window.takeoverRequests = [...(window.takeoverRequests || []), msg];
              await window.takeoverGate;
              if (window.takeoverExpired) return { ok: false, error: "This sign-in request has ended or expired." };
              model.pendingTakeovers = [];
              return { ok: true, takeoverId: msg.takeoverId };
            case "protectSite":
              window.protectRequest = msg;
              model.boundSites = [{ siteKey: msg.siteKey, source: "manual", localBinding: "likely", seenAt: 1 }];
              return structuredClone(model);
            case "status":
              return structuredClone(model);
            case "checkCompanion":
              return msg.daemonToken ? { ok: true, vaults: model.vaults } : { ok: true };
            case "decline":
              model.consented = false;
              model.paused = true;
              return structuredClone(model);
            case "enable":
            case "enableWithPreferences":
              window.setupRequest = msg;
              model.consented = true;
              model.paused = msg.startPaused === true;
              model.vaultId = msg.vaultId;
              return structuredClone(model);
            case "conflict":
              window.conflictAction = msg.action;
              window.conflictId = msg.conflictId;
              model.conflicts = model.conflicts.filter((item) => item.conflictId !== msg.conflictId);
              return { ok: true };
            case "pause":
              model.paused = msg.paused;
              return structuredClone(model);
            case "excludeSite":
              model.excludedSites = msg.excluded ? [msg.host] : [];
              return { ok: true, excludedSites: model.excludedSites };
            case "p2pPair":
              window.pairRequest = msg;
              return { ok: true, ticket: window.nextTicket || "sq-pair:demo", vaultIds: msg.vaultIds };
            case "p2pRevoke":
              model.summary.p2p.peers = [];
              return { ok: true };
            case "p2pJoin":
              return { ok: false, error: "Code expired" };
            case "retryCapture":
              window.retryOrigin = msg.origin;
              model.captureWarnings = [];
              return structuredClone(model);
            case "dismissCaptureWarning":
              window.dismissedWarning = msg;
              model.captureWarnings = model.captureWarnings.filter((w) => w.warningId !== msg.warningId);
              return structuredClone(model);
            case "applyPendingOrigin":
              model.pendingReloadOrigins = [];
              return { ok: true, reloaded: true };
            case "dismissPending":
              window.dismissedOrigin = msg.origin;
              model.pendingReloadOrigins = [];
              model.failedRestores = {};
              model.error = "";
              return { ok: true };
            default:
              throw Error(msg.type);
          }
        },
      },
    };
  });
  await page.route("**/*", (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (
      ![
        "popup.html",
        "health.js",
        "installer.js",
        "popup.js",
        "popup.css",
        "setup.js",
        "shared.css",
        "icons/mark.svg",
        "devices.svg",
      ].includes(name)
    )
      return route.abort();
    return route.fulfill({ path: "extension/" + name });
  });
  await page.goto("https://fixture.invalid/popup.html");
  page.setDefaultTimeout(3000);
  const shot = async (name) => {
    const bounds = await page.locator("main").boundingBox();
    if (await page.isVisible("#status")) {
      assert.ok((await page.locator("#status").boundingBox()).height < 34, name + " wraps the headline");
    }
    assert.ok(bounds.height < 600 && bounds.height > 90, name + " height " + bounds.height);
    assert.equal(await page.evaluate(() => document.body.scrollWidth), 346);
    if (output) await page.locator("main").screenshot({ path: output + "/" + name + ".png" });
    if (["consent", "home", "excluded", "paused", "issue", "paired", "devices", "pair", "code", "long-code", "settings", "conflicts", "conflict-copies", "exceptions", "takeover"].includes(name)) {
      for (const [colorScheme, width] of [
        ["dark", 376],
        ["light", 360],
      ]) {
        await page.emulateMedia({ colorScheme });
        await page.setViewportSize({ width, height: 600 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        const content = await page.locator("main").boundingBox();
        assert.equal(content.width, width);
        assert.ok(content.height < 600, name + " exceeds the popup height");
        assert.doesNotMatch(await page.innerText("main"), /vault/i);
        if (name === "consent") {
          const decline = await page.locator("#decline").boundingBox();
          const enable = await page.locator("#enable").boundingBox();
          for (const prop of ["y", "width", "height"]) assert.equal(decline[prop], enable[prop]);
        }
        if (output)
          await page.locator("main").screenshot({ path: output + "/" + name + "-" + colorScheme + ".png" });
      }
      await page.setViewportSize({ width: 346, height: 600 });
    }
  };
  const click = (selector) => page.locator(selector).click();
  const copied = async (id, active = true) => {
    assert.equal(await page.getAttribute(id + " use", "href"), active ? "#i-check" : "#i-copy");
    assert.match(await page.getAttribute(id, "aria-label"), /^Copy .+/);
    assert.equal(await page.innerText(id), "");
    if (active) assert.equal(await page.innerText(".visuallyHidden"), "Copied");
  };
  const update = async (fn) => {
    await page.evaluate(fn);
    await page.evaluate(() => refresh());
  };
  const title = async (text) => assert.equal(await page.textContent("#status"), text);
  await page.waitForSelector("#site");
  await title("Up to date");
  await click('button[data-go="setup"]');
  await click('#choices input[value="team"]');
  await update(() => model.vaults.push({ vaultId: "ops", name: "Ops" }));
  assert.equal(await page.isVisible('#choices input[value="ops"]'), true);
  assert.equal(await page.inputValue("#choices input:checked"), "team");
  await click("#newChoice");
  await page.fill("#newIdentity", "In progress");
  await update(() => model.vaults.pop());
  assert.equal(await page.inputValue("#choices input:checked"), "");
  assert.equal(await page.inputValue("#newIdentity"), "In progress");
  await click("#decline");
  assert.ok(!(await page.locator("body").innerText()).includes("Cookies"));
  const checkHero = async (state = "ok") => {
    assert.equal(await page.getAttribute("#hero", "class"), "hero " + state);
    await page.waitForFunction(() => document.querySelector(".mark").naturalWidth > 30);
    assert.equal(await page.title(), "Executor Browse");
    assert.equal(await page.innerText("#hero .word"), "Executor Browse");
    assert.equal(await page.getAttribute("#hero .mark", "src"), "icons/mark.svg");
    const art = await page.locator("#hero .mark").boundingBox();
    const title = await page.locator("#status").boundingBox();
    assert.ok(art.width === 80 && art.height === art.width && art.x > title.x + title.width, "E beside the headline");
    const opacity = await page.locator("#hero .mark").evaluate((img) => getComputedStyle(img).opacity);
    assert.equal(opacity, state === "resting" ? "0.65" : "1");
  };
  await checkHero();
  assert.equal(await page.innerText("#identity"), "Personal");
  await shot("home");
  await update(() => {
    model.captureWarnings = [
      { warningId: "callback", origin: "http://127.0.0.1:49152", reason: "Chrome interrupted the page read." },
      { warningId: "db", origin: "https://example.org", reason: "Another connection blocked the database." },
    ];
  });
  await title("Sync is on");
  assert.equal(await page.innerText("#warningCount"), "2 sites need attention");
  assert.match(await page.innerText("#captureWarning"), /http:\/\/127\.0\.0\.1:49152/);
  assert.match(await page.innerText("#captureWarning"), /https:\/\/example\.org/);
  assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 1);
  assert.equal(await page.innerText("#warningList > :first-child .desc"), "Another connection blocked the database. Saved storage is unchanged.");
  assert.equal(await page.isVisible("#copyIssue"), false);
  await shot("warning");
  await page.getByRole("button", { name: "Dismiss http://127.0.0.1:49152" }).click();
  assert.deepEqual(await page.evaluate(() => window.dismissedWarning), {
    type: "dismissCaptureWarning", origin: "http://127.0.0.1:49152", warningId: "callback",
  });
  assert.equal(await page.innerText("#warningCount"), "1 site needs attention");
  await click(".retryCapture");
  await page.waitForSelector("#captureWarning", { state: "hidden" });
  assert.equal(await page.evaluate(() => window.retryOrigin), "https://example.org");
  await title("Up to date");
  await update(() => {
    model.captureWarnings = [{
      warningId: "other", origin: "https://" + "x".repeat(62) + ".test:8080", reason: "Other site only",
    }];
  });
  assert.equal(await page.isVisible(".retryCapture"), false);
  assert.match(await page.innerText("#captureWarning"), /Other site only/);
  await shot("warning-other");
  await page.getByRole("button", { name: /^Dismiss https:\/\/x/ }).click();
  await page.waitForSelector("#captureWarning", { state: "hidden" });
  await title("Up to date");
  await update(() => {
    model.summary.syncProgress = {
      space: { stage: "Complete", bytesVerified: 500, bytesNeeded: 0 },
      peers: [{ deviceId: "test-peer", stage: "Announced", bytesVerified: 123, bytesNeeded: 377,
        currentAction: "Verifying", blockingReason: "Waiting for blocks" }],
    };
  });
  await click('#home [data-go="devices"]');
  const progress = "Announced · 123 B verified · 377 B needed · Verifying · Waiting for blocks";
  assert.equal(await page.innerText("#peerList .desc"), progress);
  await shot("progress");
  await click("#peerList button");
  assert.equal(await page.innerText("#deviceProgress"), progress.replace("Announced", "Device · Announced") +
    "\nPersonal · Complete · 500 B verified · 0 B needed");
  await update(() => {
    model.summary.syncProgress.peers = [{ deviceId: "test-peer", stage: "Transferring",
      currentAction: "Fetching blocks", blockingReason: "Retrying" }];
  });
  assert.equal(await page.innerText("#deviceProgress"),
    "Device · Transferring · Fetching blocks · Retrying\nPersonal · Complete · 500 B verified · 0 B needed");
  await update(() => {
    model.summary.syncProgress.peers = [{ deviceId: "test-peer", stage: "Blocked",
      blockingReason: "Corrupt data" }];
  });
  assert.equal(await page.innerText("#deviceProgress"),
    "Device · Blocked · Corrupt data\nPersonal · Complete · 500 B verified · 0 B needed");
  await update(() => {
    model.summary.syncProgress.peers = [{ deviceId: "test-peer", state: "blocked",
      blockingReason: "Access revoked" }];
  });
  assert.equal(await page.innerText("#deviceProgress"),
    "Device · Blocked · Access revoked\nPersonal · Complete · 500 B verified · 0 B needed");
  await update(() => { model.summary.syncProgress.peers = [{ deviceId: "test-peer", stage: "Applied" }]; });
  assert.match(await page.innerText("#deviceProgress"), /Device · Applied/);
  await update(() => { delete model.summary.syncProgress; });
  assert.equal(await page.isVisible("#deviceProgress"), false);
  await click("#back");
  assert.equal(await page.innerText("#peerList .desc"), "Paired device");
  await click("#back");

  assert.equal(await page.innerText("#deviceHint"), "1 paired device · Home Mac");
  await update(() => (model.reconnecting = true));
  await title("Reconnecting…");
  await shot("reconnecting");
  await update(() => {
    model.reconnecting = false;
    model.error = "Could not save bookmarks. The disk is full.";
  });
  await title("Sync issue");
  await checkHero("issue");
  assert.equal(await page.innerText("#statusLink"), "View error details");
  await shot("issue");
  assert.equal(await page.getAttribute("#statusLink", "aria-controls"), "advanced");
  for (const button of ["#copyIssue", "#copyDiagnostic"]) {
    await click(button);
    const prompt = await page.evaluate(() => window.copied);
    for (const text of ["sq doctor", "sq status", "Identity ID: personal", "Could not save bookmarks. The disk is full."])
      assert.ok(prompt.includes(text));
    await copied(button);
    if (button === "#copyIssue") {
      const title = await page.locator("#status").boundingBox();
      await page.mouse.click(title.x + 8, title.y + 8);
      assert.equal(await page.innerText("#heading"), "Advanced");
      assert.equal(await page.innerText("#diagnostic"), "Could not save bookmarks. The disk is full.");
      await shot("diagnostic");
    }
  }
  await update(() => (model.error = "Pairing failed for sq-pair:private-ticket_1"));
  await click("#copyDiagnostic");
  assert.doesNotMatch(await page.evaluate(() => window.copied), /sq-pair:|private-ticket/);
  await click("#back");
  await page.locator("#statusLink").press("Enter");
  assert.equal(await page.isVisible("#diagnostic"), true);
  await click("#back");
  await update(() => (model.error = ""));
  assert.equal(await page.isVisible("#copyIssue"), false);
  const agentGuide = page.locator("#home").getByRole("button", { name: /Use with an agent.*CLI.*MCP/ });
  await agentGuide.press("Enter");
  assert.equal(await page.innerText("#heading"), "Use with an agent");
  assert.match(await page.innerText("#drive"), /sq serve/);
  assert.match(await page.innerText("#drive"), /sq mcp/);
  assert.match(await page.innerText("#drive"), /Keep your existing/);
  assert.equal(await page.getAttribute("#drive a", "href"), "https://executor.sh/browse/SKILL.md");
  await click("#copyCli");
  assert.equal(await page.evaluate(() => window.copied), "sq status\nsq open https://example.com/");
  await copied("#copyCli");
  assert.equal(await page.isVisible("#feedback"), false);
  await shot("cli-copied");
  await click("#back");
  assert.equal(await page.isVisible("#home"), true);
  assert.equal(await page.isVisible("#feedback"), false);
  assert.equal(await page.isVisible("#statusLink"), false);
  await update(() => model.summary.p2p.peers.push({ name: "Laptop", nodeId: "two", connected: false }));
  assert.equal(await page.innerText("#deviceHint"), "2 paired devices");
  const count = page.getByRole("button", { name: "1 of 2 paired devices online" });
  await count.hover();
  await shot("partial");
  await count.click();
  assert.equal(await page.locator("#peerList button").count(), 2);
  assert.equal(await page.innerText("#selfName"), "This browser");
  assert.deepEqual(await page.locator("#peerList .nm").allInnerTexts(), ["Home Mac", "Laptop"]);
  assert.deepEqual(await page.locator("#peerList .mini").allInnerTexts(), ["Online", "Offline"]);
  await shot("paired");
  await click("#back");
  await count.press("Enter");
  assert.equal(await page.isVisible("#devices"), true);
  await click("#back");
  await update(() => model.summary.p2p.peers.pop());
  assert.equal(await page.isVisible("#statusLink"), false);
  await click("#pause");
  await title("Sync paused");
  await checkHero("resting");
  await shot("paused");
  await update(() => (model.error = "Could not read saved data. Check your local sq token before resuming."));
  await title("Sync paused");
  assert.equal(await page.innerText("#statusLink"), "View error details");
  await click("#statusLink");
  assert.match(await page.innerText("#diagnostic"), /saved data/);
  await click("#back");
  await update(() => (model.error = ""));
  await click("#pause");
  await checkHero();
  await update(() => {
    model.error = "Restore interrupted.";
    model.recoveryOrigin = "https://draft.test";
    model.pendingReloadOrigins = [model.recoveryOrigin];
  });
  assert.equal(await page.innerText("#statusLink"), "View recovery steps");
  await shot("recovery-needed");
  await click("#statusLink");
  assert.match(await page.innerText("#diagnostic"), /draft\.test.*Recover data/);
  await click("#copyDiagnostic");
  assert.doesNotMatch(await page.evaluate(() => window.copied), /draft\.test/);
  await click("#back");
  await update(() => {
    model.error = "";
    model.recoveryOrigin = null;
    model.pendingReloadOrigins = [];
  });
  await checkHero();
  await click("#site");
  assert.equal(await page.getAttribute("#site", "aria-checked"), "false");
  const checkSharingNotice = async (control) => {
    const id = await page.getAttribute(control, "aria-describedby");
    assert.ok(id, control + " describes what will sync before the user allows the site");
    assert.equal(await page.isVisible("#" + id), true);
    assert.match(await page.innerText("#" + id), /visits and bookmarks.*while.*excluded/i);
  };
  await checkSharingNotice("#site");
  await page.locator("#site").press("Tab");
  await page.keyboard.press("Shift+Tab");
  await shot("excluded");
  const clearance = await page.evaluate(() => {
    const button = document.querySelector("#site:focus-visible");
    const notice = document.getElementById("siteSharing");
    const range = document.createRange();
    range.selectNodeContents(notice);
    const style = getComputedStyle(button);
    const outline = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    return range.getBoundingClientRect().top - button.getBoundingClientRect().bottom - outline;
  });
  assert.ok(clearance > 0, "the focus outline must leave the sharing notice legible");
  const feedback = await page.locator("#feedback").boundingBox();
  assert.ok(feedback && feedback.y + feedback.height <= 500, "exclusion confirmation fits a 500px popup");
  await click("#site");
  assert.equal(await page.getAttribute("#site", "aria-checked"), "true");
  assert.equal(await page.getAttribute("#site", "aria-describedby"), null);
  assert.doesNotMatch(await page.innerText("#home"), /visits and bookmarks/);
  await click("#site");
  await click("#home [data-go=settings]");
  await shot("settings");
  await click("#settings [data-go=drive]");
  assert.equal(await page.isVisible("#copyTask"), true);
  await click("#back");
  await click("[data-go=exceptions]");
  await checkSharingNotice("#exclusions button");
  await shot("exceptions");
  await click("#exclusions button");
  assert.doesNotMatch(await page.innerText("#exceptions"), /visits and bookmarks/);
  await click("#back");
  await click("[data-go=advanced]");
  assert.match(await page.innerText("#details"), /Cookies\s*3,?567/);
  await update(() => (model.summary.cookies.count = 246));
  assert.match(await page.innerText("#details"), /Cookies\s*246/);
  await shot("advanced");
  await click("#back");
  await click("#back");
  await click("#home [data-go=devices]");
  assert.equal(await page.isVisible("#openTab"), true);
  await click("#openTab");
  assert.equal(await page.evaluate(() => window.openedTab), "chrome-extension://fixture/onboarding.html#devices");
  await page.evaluate(() => (window.openedTab = ""));
  await shot("devices");
  await click("#add");
  assert.equal(await page.innerText("#heading"), "Add a device");
  await page.locator("#pair .art").evaluate((img) => img.decode());
  assert.equal(await page.getAttribute("#pair .art", "src"), "devices.svg");
  await shot("pair");
  assert.match(await page.innerText("#pair"), /signed-in accounts/);
  assert.equal(await page.isChecked("#computer"), true);
  assert.equal(await page.isVisible("#copyDevicePrompt"), false);
  await click("#agentHelp summary");
  const initial = await page.locator("#copyDevicePrompt").boundingBox();
  await click("#copyDevicePrompt");
  const desktopPrompt = await page.evaluate(() => window.copied);
  assert.ok(desktopPrompt.includes(desktopInstall));
  assert.doesNotMatch(desktopPrompt, /--headless|--agent|--join|sq-pair:/);
  assert.match(desktopPrompt, /fresh terminal.*sq doctor/);
  await copied("#copyDevicePrompt");
  assert.deepEqual(await page.locator("#copyDevicePrompt").boundingBox(), initial);
  assert.equal(await page.isVisible("#feedback"), false);
  await shot("pair-copied");
  await click("#server");
  assert.equal(await page.isChecked("#server"), true);
  assert.equal(await page.isChecked("#computer"), false);
  await copied("#copyDevicePrompt", false);
  await click("#copyDevicePrompt");
  const serverPrompt = await page.evaluate(() => window.copied);
  assert.ok(serverPrompt.includes(serverInstall));
  assert.doesNotMatch(serverPrompt, /--join|sq-pair:/);
  await shot("pair-headless");
  await click("#agentHelp summary");

  const generate = await page.locator("#generate").boundingBox();
  const enter = await page.locator("#enterCode").boundingBox();
  assert.equal(await page.innerText("#enterCode"), "Enter a pairing code");
  assert.ok(enter.y >= generate.y + generate.height, "Enter a pairing code sits under Get a pairing code");
  assert.equal(enter.x, generate.x);
  assert.equal(enter.width, generate.width);
  assert.ok(generate.width > 250, "pairing actions are full width");
  assert.notEqual(
    await page.locator("#enterCode").evaluate((el) => getComputedStyle(el).boxShadow),
    "none",
    "secondary action is bordered",
  );

  // Identities: the linked one is shared by default; others are opt-in.
  const shares = page.locator("#shareList input");
  assert.equal(await shares.count(), 2);
  assert.match(await page.innerText("#shareList"), /Personal[\s\S]*Team/);
  assert.deepEqual(await shares.evaluateAll((all) => all.map((i) => [i.value, i.checked])), [
    ["personal", true],
    ["team", false],
  ]);
  await shares.nth(0).uncheck();
  assert.equal(await page.isDisabled("#generate"), true, "a code must share at least one Identity");
  await shares.nth(0).check();
  await shares.nth(1).check();
  assert.equal(await page.evaluate(() => window.pairRequest), undefined);
  await click("#generate");
  assert.deepEqual(await page.evaluate(() => window.pairRequest), {
    type: "p2pPair",
    vaultIds: ["personal", "team"],
  });
  assert.equal(await page.innerText("#heading"), "Pairing code");
  assert.equal(await page.textContent("#ticketShares"), "Shares Personal, Team.");
  assert.match(await page.innerText("#code"), /15 minutes.*private.*out of chat/);
  assert.doesNotMatch(await page.innerText("#code"), /Already installed|Copy/);
  assert.equal(await page.locator("#code button").count(), 1);
  assert.equal(await page.isVisible("#ticket"), false);
  const join = " --join sq-pair:demo";
  assert.equal(await page.inputValue("#format"), "install");
  assert.equal(await page.textContent("#installJoin"), serverInstall + join);
  const commandsAt = () =>
    page.evaluate(() => ["installJoin", "copyInstallJoin", "format"].map((id) => document.getElementById(id).getBoundingClientRect().toJSON()));
  const before = await commandsAt();
  await click("#copyInstallJoin");
  assert.equal(await page.evaluate(() => window.copied), serverInstall + join);
  await copied("#copyInstallJoin");
  assert.deepEqual(await commandsAt(), before, "copying confirms in place");
  await shot("code-copied");
  await page.selectOption("#format", "join");
  await copied("#copyInstallJoin", false);
  await click("#copyInstallJoin");
  assert.equal(await page.evaluate(() => window.copied), "sq join sq-pair:demo");
  await copied("#copyInstallJoin");
  await page.selectOption("#format", "code");
  await click("#copyInstallJoin");
  assert.equal(await page.evaluate(() => window.copied), "sq-pair:demo");
  await copied("#copyInstallJoin");
  assert.equal(await page.isVisible("#feedback"), false);
  await page.selectOption("#format", "install");
  await shot("code");
  // Without clipboard access the command is selected in the code page's own field.
  await page.evaluate(() => (window.clipboardBlocked = true));
  await click("#copyInstallJoin");
  assert.equal(await page.inputValue("#ticket"), serverInstall + join);
  assert.equal(await page.isVisible("#ticket"), true);
  assert.equal(await page.isVisible("#copyFallback"), false, "never duplicate the pairing code");
  await page.evaluate(() => (window.clipboardBlocked = false));
  await click("#back");
  assert.equal(await page.inputValue("#ticket"), "");
  assert.equal(await page.textContent("#installJoin"), "");
  assert.doesNotMatch(await page.content(), /sq-pair:demo/);
  await click("#computer");
  await click("#generate");
  assert.equal(await page.textContent("#installJoin"), desktopInstall + " -s --" + join);
  await click("#copyInstallJoin");
  assert.equal(await page.evaluate(() => window.copied), desktopInstall + " -s --" + join);
  await click("#back");

  // A prompt can install sq but only the user gets the private join command.
  const longCode = "sq-pair:" + "a".repeat(600);
  await page.evaluate((code) => (window.nextTicket = code), longCode);
  await click("#agentHelp summary");
  await click("#copyDevicePrompt");
  assert.equal(await page.evaluate(() => window.copied), desktopPrompt);
  await click("#generate");
  assert.equal(await page.inputValue("#format"), "join");
  assert.equal(await page.textContent("#installJoin"), "sq join " + longCode);
  await click("#copyInstallJoin");
  assert.equal(await page.evaluate(() => window.copied), "sq join " + longCode);
  assert.ok((await page.locator("#installJoin").boundingBox()).height < 80);
  await page.selectOption("#format", "install");
  await click("#copyInstallJoin");
  assert.equal(await page.evaluate(() => window.copied), desktopInstall + " -s -- --join " + longCode);
  assert.ok((await page.locator("#installJoin").boundingBox()).height < 80);
  await shot("long-code");
  await click("#back");
  await click("#copyDevicePrompt");
  assert.equal(await page.evaluate(() => window.copied), desktopPrompt);
  // A malformed code from the service never becomes a shell command.
  await page.evaluate(() => (window.nextTicket = "sq-pair:x; rm -rf ~"));
  await click("#generate");
  assert.equal(await page.textContent("#feedback"), "Couldn’t create a pairing code.");
  assert.equal(await page.innerText("#heading"), "Add a device");
  await page.evaluate(() => (window.nextTicket = ""));
  assert.deepEqual(await shares.evaluateAll((all) => all.map((i) => i.checked)), [true, true]);

  // Open in tab hands off to the full-page setup and pairing guide.
  await click("#openTab");
  assert.equal(await page.evaluate(() => window.openedTab), "chrome-extension://fixture/onboarding.html#devices");

  await click("#enterCode");
  assert.equal(await page.innerText("#heading"), "Enter a code");
  assert.match(await page.innerText("#join"), /sq pair/);
  await page.fill("#ticketInput", "sq-pair:bad");
  await click("#connect");
  assert.equal(await page.textContent("#feedback"), "Code expired");
  await click("#back");
  await click("#back");
  assert.equal(await page.isVisible("#devices"), true);
  await click("#devices #add");
  assert.equal(await page.isChecked("#computer"), true);
  assert.equal(await page.isVisible("#copyDevicePrompt"), false);
  assert.deepEqual(
    await shares.evaluateAll((all) => all.map((i) => i.checked)),
    [true, false],
    "a new pairing starts with only the linked Identity",
  );
  await shares.nth(1).check();
  assert.deepEqual(await shares.evaluateAll((all) => all.map((i) => i.checked)), [true, true]);
  await click("#generate");
  await update(() => (model.vaultId = "team"));
  assert.equal(await page.isVisible("#devices"), true);
  assert.equal(await page.textContent("#installJoin"), "");
  assert.equal(await page.inputValue("#ticket"), "");
  await update(() => (model.vaultId = "personal"));
  await click("#back");

  await agentGuide.press("Enter");
  await shot("drive");
  await click("#copyTask");
  const task = await page.evaluate(() => window.copied);
  for (const term of [
    "sq open https://example.com/",
    "tabId",
    "sq snapshot --tab",
    "sq close-tab",
    "browser_open_tab",
    "browser_snapshot",
    "browser_close_tab",
  ])
    assert.ok(task.includes(term), term);
  assert.doesNotMatch(task, /sq-pair:|example.org|test-peer|test-self|Home Mac|3567/);
  await copied("#copyTask");
  await click("#copyMcp");
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.copied)), {
    mcpServers: { "executor-browse": { command: "sq", args: ["mcp"] } },
  });
  await copied("#copyMcp");
  await copied("#copyTask", false);
  await page.evaluate(() => (window.clipboardBlocked = true));
  await click("#copyTask");
  assert.equal(await page.inputValue("#copyFallback"), task);
  await copied("#copyTask", false);
  await shot("drive-manual");
  await click("#back");
  assert.equal(await page.isVisible("#copyFallback"), false);
  await page.evaluate(() => (window.clipboardBlocked = false));
  assert.equal(await page.isVisible("#home"), true);
  await update(() => (model.pendingReloadOrigins = ["https://example.org"]));
  await shot("reload");
  await click("#later");
  await title("Update ready");
  await click("#site");
  await click("#apply");
  await title("Up to date");
  // A restore that failed and rolled back offers Try again and Dismiss instead of Later.
  const failure = "Unable to add key to index 'email': at least one key does not satisfy the uniqueness requirements.";
  await update(() => {
    model.pendingReloadOrigins = ["https://example.org"];
    model.failedRestores = { "https://example.org": "Unable to add key to index 'email': at least one key does not satisfy the uniqueness requirements." };
    model.error = model.failedRestores["https://example.org"];
  });
  assert.equal(await page.innerText("#reloadTitle"), "Couldn’t update example.org");
  assert.equal(
    await page.innerText("#reloadDetails"),
    failure + " This device’s data is unchanged. Try again, or dismiss the update to keep this device’s data.",
  );
  assert.equal(await page.innerText("#apply"), "Try again");
  assert.equal(await page.isVisible("#later"), false);
  await shot("reload-failed");
  await click("#skip");
  assert.equal(await page.evaluate(() => window.dismissedOrigin), "https://example.org");
  assert.equal(await page.isVisible("#reload"), false);
  await title("Up to date");
  await update(() => (model.pendingReloadOrigins = ["https://example.org"]));
  assert.equal(await page.innerText("#apply"), "Reload tab");
  assert.equal(await page.isVisible("#later"), true);
  assert.equal(await page.isVisible("#skip"), false);
  await click("#later");
  await update(() => (model.pendingReloadOrigins = []));
  await update(() => {
    model.summary.p2p.peers[0].connected = false;
    model.summary.p2p.peers[0].lastSeenAt = Date.now() - 960000;
    model.error = "";
  });
  await title("Waiting");
  await shot("waiting");
  await click("#home [data-go=devices]");
  await click("#peerList button");
  assert.match(await page.textContent("#deviceState"), /Offline · Last seen 16 min ago/);
  assert.match(await page.textContent("#recoveryTitle"), /How to reconnect/);
  await shot("remote-offline");
  await click("#copyRecovery");
  const prompt = await page.evaluate(() => window.copied);
  for (const term of [
    "sq peers",
    "test-peer",
    "test-self",
    "Home Mac",
    "MacBook Pro",
    "Last seen",
    "Do not revoke",
  ])
    assert.ok(prompt.includes(term), term);
  assert.doesNotMatch(prompt, /sq-pair:|example.org|3567/);
  await click("#recheck");
  await page.waitForFunction(() => document.querySelector("#recheck").textContent.includes("Still offline"));
  await update(() => {
    model.summary.p2p.peers[0].connected = true;
  });
  assert.equal(await page.isVisible("#recovery"), false);
  assert.equal(await page.innerText("#deviceState"), "Connected");
  await update(() => {
    model.summary.p2p.peers[0].connected = false;
    model.summary.p2p.peers[0].name = "Bad\nname; example.org";
    model.summary.p2p.online = false;
    model.paused = true;
    window.clipboardBlocked = true;
  });
  await click("#copyRecovery");
  assert.match(await page.inputValue("#manualCopy"), /no advertised network address/);
  assert.doesNotMatch(await page.inputValue("#manualCopy"), /Bad|example.org/);
  assert.match(await page.textContent("#retryHint"), /paused/);
  await update(() => {
    model.summary.p2p.online = true;
    model.paused = false;
  });
  assert.equal(await page.isVisible("#manualCopy"), false);
  await click("[data-go=remove]");
  assert.equal(await page.evaluate(() => model.summary.p2p.peers.length), 1);
  await click("#revoke");
  await click("#back");
  await title("Get started");
  await update(() => (model.summary = null));
  await title("Offline");
  await click("#home [data-go=devices]");
  assert.match(await page.innerText("#recoveryTitle"), /this computer/);
  assert.equal(await page.isVisible("#add"), false);
  await shot("local-offline");
  await click("#copyRecovery");
  assert.match(await page.inputValue("#manualCopy"), /Check this computer first/);
  await update(() => (model.summary = { p2p: { online: true, peers: [] } }));
  assert.equal(await page.isVisible("#recovery"), false);
  assert.equal(await page.isVisible("#add"), true);
  await click("#back");
  await update(() => (model.conflicts = [{ siteKey: "example.org", conflictId: 2 }]));
  await click("#reviewConflicts");
  await shot("conflicts");
  await click("#conflictList button:first-of-type");
  assert.equal(await page.evaluate(() => window.conflictAction), "restore");
  await update(() => {
    model.summary.p2p.nodeId = "here";
    model.summary.p2p.peers = [{ name: "Home Mac", nodeId: "desk" }];
    model.conflicts = [
      { siteKey: "example.org", conflictId: "local", loserNodeId: "here", loserEpoch: 2 },
      { siteKey: "example.org", conflictId: "remote", loserNodeId: "desk", loserEpoch: 2 },
    ];
  });
  await click("#reviewConflicts");
  const copies = page.locator("#conflictList .row");
  const restore = copies.nth(1).getByRole("button", { name: "Restore" });
  await restore.focus();
  await update(() => model.conflicts.reverse());
  const labels = await copies.allInnerTexts();
  assert.match(labels[0], /This device.*Version 2/);
  assert.match(labels[1], /Home Mac.*Version 2/);
  assert.equal(await restore.evaluate((button) => document.activeElement === button), true);
  await shot("conflict-copies");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => window.conflictId), "remote");
  assert.equal(await copies.count(), 1);
  await copies.getByRole("button", { name: "Dismiss" }).click();
  assert.equal(await page.evaluate(() => window.conflictId), "local");
  assert.equal(await page.evaluate(() => window.conflictAction), "dismiss");
  // A strict rotating login can conflict forever. One click keeps it on this device.
  await update(() => {
    model.boundSites = [];
    model.conflicts = [{ siteKey: "rotating.example", conflictId: "loop", loserNodeId: "desk", loserEpoch: 3 }];
  });
  await click("#reviewConflicts");
  const separate = page.locator("#conflictList .row").getByRole("button", { name: "Keep logins separate" });
  assert.equal(await separate.isVisible(), true);
  await separate.click();
  assert.deepEqual(await page.evaluate(() => window.protectRequest), { type: "protectSite", siteKey: "rotating.example" });
  assert.equal(await page.innerText("#feedback"), "Logins for rotating.example now stay on this device.");
  await page.waitForFunction(() => document.querySelector("#conflictList .separate").hidden);
  assert.equal(await page.locator("#conflictList .row").count(), 1, "the conflict itself stays until resolved");
  await update(() => {
    model.conflicts = [];
    model.boundSites = [];
  });
  assert.equal(await page.isVisible("#home"), true);
  await update(() => {
    const name = "Shared laptop " + "x".repeat(48);
    model.summary.p2p.peers = ["aaaaaaaa1", "bbbbbbbb2"].map((nodeId) => ({ name, nodeId }));
    model.conflicts = ["aaaaaaaa1", "bbbbbbbb2", "cccccccc3"].map((loserNodeId, index) => ({
      siteKey: "example.org", conflictId: String(index), loserNodeId, loserEpoch: 9,
    }));
  });
  await click("#reviewConflicts");
  const sources = await copies.locator(".desc").allTextContents();
  assert.match(sources[0], /aaaaaaaa · Version 9$/);
  assert.match(sources[1], /bbbbbbbb · Version 9$/);
  assert.equal(sources[2], "Device cccccccc · Version 9");
  await shot("same-name-devices");
  await click("#back");
  // Another device waits on a sign-in only this browser can finish.
  assert.equal(await page.isVisible("#takeovers"), false, "no card without a request");
  await update(() => {
    model.conflicts = [];
    model.pendingTakeovers = [
      {
        takeoverId: "t1", vaultId: "personal", siteKey: "<b>bank.example</b>", url: "https://bank.example/login",
        reason: "<img src=x onerror=\"window.pwned = 1\">Session expired", deviceName: "<i>Desk</i>",
        nodeId: "desk", remote: true, expiresAt: Date.now() + 60000,
      },
      {
        takeoverId: "t2", vaultId: "personal", siteKey: "mail.example", url: "https://mail.example/",
        reason: "", deviceName: "", nodeId: "desk", remote: true, expiresAt: Date.now() + 90000,
      },
    ];
  });
  await page.waitForSelector("#takeovers .takeover");
  const cards = page.locator("#takeovers .takeover");
  assert.equal(await cards.count(), 2);
  assert.deepEqual(await cards.locator(".takeoverTitle").allInnerTexts(), ["Sign in needed on <i>Desk</i>", "Sign in needed"]);
  assert.deepEqual(await cards.locator(".takeoverSite").allInnerTexts(), ["<b>bank.example</b>", "mail.example"]);
  assert.equal(await cards.first().locator(".takeoverReason").innerText(), "<img src=x onerror=\"window.pwned = 1\">Session expired");
  assert.equal(await cards.nth(1).locator(".takeoverReason").isVisible(), false);
  assert.equal(await page.locator("#takeovers :is(b, i, img)").count(), 0, "remote text never becomes markup");
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  const cardBox = await page.locator("#takeovers").boundingBox();
  assert.ok(cardBox.y + cardBox.height <= (await page.locator("#hero").boundingBox()).y, "the request leads the popup");
  await shot("takeover");
  // An expired request explains itself on its card and stays usable.
  await page.evaluate(() => {
    window.takeoverExpired = true;
    window.takeoverGate = new Promise((resolve) => (window.releaseTakeover = resolve));
  });
  const openLive = cards.first().getByRole("button", { name: "Open live sign-in" });
  await openLive.click();
  assert.equal(await cards.first().locator("[data-action=open-takeover]").isDisabled(), true, "no double open");
  assert.equal(await cards.nth(1).locator("[data-action=open-takeover]").isDisabled(), true);
  assert.match(await cards.first().locator("[data-action=open-takeover]").innerText(), /Opening/);
  await page.evaluate(() => window.releaseTakeover());
  await page.waitForSelector("#takeovers .takeoverError:not([hidden])");
  assert.equal(await cards.first().locator(".takeoverError").innerText(), "This sign-in request has ended or expired.");
  assert.equal(await openLive.isDisabled(), false);
  await page.evaluate(() => {
    window.takeoverExpired = false;
    window.takeoverGate = undefined;
  });
  await openLive.click();
  assert.deepEqual(await page.evaluate(() => window.takeoverRequests), [
    { type: "openTakeover", takeoverId: "t1" },
    { type: "openTakeover", takeoverId: "t1" },
  ]);
  await page.waitForFunction(() => document.querySelector("#takeovers").hidden);
  assert.equal(await page.locator("#takeovers .takeover").count(), 0);
  assert.equal(await page.isVisible("#feedback"), false);
  await click("#home [data-go=settings]");
  await click("#disconnect");
  assert.doesNotMatch(await page.textContent("#setup"), /signed-in sessions and private messages|What gets synced/);
  assert.match(await page.innerText("#setup"), /Paired devices auto-sync this Identity’s history, bookmarks, cookies and site data\. They can see open tabs\./);
  await shot("setup");
  await click("#decline");
  assert.equal(await page.evaluate(() => model.consented), false);
  assert.equal(await page.isVisible("#tokenField"), false);
  await click("#checkCompanion");
  await page.fill("#daemonToken", "demo");
  await click('#choices input[value="work"]');
  assert.match(await page.innerText("#setup"), /Create Work/);
  await click("#enable");
  assert.equal(await page.innerText("#identity"), "work");
  assert.equal(await page.inputValue("#daemonToken"), "");
  assert.equal(await page.evaluate(() => window.setupRequest.create), true);
  await page.goto("https://fixture.invalid/popup.html?fresh");
  await page.waitForSelector("#setup");
  await shot("consent");
  const consentBounds = await page.locator("main").boundingBox();
  await click("#decline");
  assert.equal(await page.innerText("#declineNote"), "Sync is off.");
  assert.deepEqual(await page.locator("main").boundingBox(), consentBounds);
  assert.deepEqual([...new Set(await page.evaluate(() => window.messages))], ["status", "decline"]);
  await page.goto("https://fixture.invalid/popup.html?fresh");
  await page.waitForSelector("#setup");
  assert.equal(await page.innerText("#disclosure strong:visible"), "This includes signed-in sessions.");
  assert.match(await page.innerText("#setup"), /access your accounts and read private messages or documents/);
  assert.equal(await page.innerText("#setupTitle"), "Sync this browser");
  assert.equal(await page.locator("#choices input:checked").inputValue(), ":default");
  assert.equal(await page.isVisible("#daemonToken"), false);
  assert.equal(await page.isVisible("#tokenField"), false);
  assert.equal(await page.innerText("#syncOptions summary"), "Exclude sites or start paused");
  assert.equal(await page.getAttribute("#setup a", "href"), "https://executor.sh/browse/privacy");
  assert.deepEqual([...new Set(await page.evaluate(() => window.messages))], ["status"]);
  await click("#checkCompanion");
  assert.doesNotMatch(await page.innerText("#tokenField"), /squishy/i);
  await click("#copyToken");
  await copied("#copyToken");
  assert.equal(await page.evaluate(() => window.copied), "cat ~/.squishy/local.token");
  await shot("manual-token");
  await page.fill("#daemonToken", "example");
  assert.equal(await page.evaluate(() => window.readTabs), undefined);
  await click("#setup [data-onboarding]");
  assert.equal(await page.evaluate(() => window.openedTab), "chrome-extension://fixture/onboarding.html");
  assert.deepEqual([...new Set(await page.evaluate(() => window.messages))], ["status", "checkCompanion"]);
  await click("#checkCompanion");
  assert.equal(await page.isVisible('#choices input[value="team"]'), true);
  assert.equal(await page.evaluate(() => window.readTabs), undefined);
  assert.deepEqual([...new Set(await page.evaluate(() => window.messages))], ["status", "checkCompanion"]);
  await click('#choices input[value="team"]');
  await page.fill("#daemonToken", "updated");
  assert.equal(await page.locator("#choices input:checked").count(), 0, "do not silently switch to Personal");
  await click("#enable");
  assert.equal(await page.evaluate(() => window.setupRequest), undefined);
  assert.equal(await page.isVisible('#choices input[value="team"]'), false);
  await click("#newChoice");
  await page.fill("#newIdentity", "   ");
  await click("#enable");
  assert.equal(await page.evaluate(() => window.setupRequest), undefined);
  await page.fill("#newIdentity", "Research Group");
  await click("#enable");
  assert.deepEqual(await page.evaluate(() => window.setupRequest), {
    type: "enable",
    daemonToken: "updated",
    name: "Research Group",
    vaultId: "research-group",
    create: true,
  });
  await click("#home [data-go=setup]");
  assert.equal(await page.isVisible("#daemonToken"), false);
  assert.equal(await page.isVisible("#syncOptions"), false);
  await click('#choices input[value="team"]');
  await click("#enable");
  assert.equal(await page.innerText("#identity"), "Team");
  assert.equal(await page.evaluate(() => window.setupRequest.create), false);
  await page.goto("https://fixture.invalid/popup.html?private");
  await click("#syncOptions summary");
  await page.fill("#setupExclusions", "ex.test, other.test");
  await click("#startPaused");
  await shot("first-sync");
  assert.deepEqual([...new Set(await page.evaluate(() => window.messages))], ["status"]);
  await click("#enable");
  await page.waitForSelector("#home");
  assert.deepEqual(await page.evaluate(() => window.setupRequest), {
    type: "enableWithPreferences",
    daemonToken: "",
    excludedSites: ["ex.test", "other.test"],
    startPaused: true,
  });
  assert.equal(await page.innerText("#status"), "Sync paused");
  assert.equal(await page.evaluate(() => window.readTabs), undefined);
  assert.deepEqual(errors, []);
  console.log("Popup interactions passed");
} finally {
  await browser.close();
}

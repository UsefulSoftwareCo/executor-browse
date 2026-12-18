import { strict as assert } from "node:assert";
import { mkdir } from "node:fs/promises";
import { webkit } from "playwright";

const install = "curl -fsSL https://executor.sh/browse/install | bash";
const headless = install + " -s -- --headless";
const obsolete = /\bRust\b|checkout|~\/squishy\b|sq install|tmux|Always-on|sq-link|standalone|7544/i;
const output = process.env.SQUISHY_ONBOARDING_SHOTS;
if (output) await mkdir(output, { recursive: true });

// What the background worker answers before consent: no token, no Identity, no device data.
const off = { consented: false, paused: true, vaultId: "", vaults: [], summary: null, conflicts: [] };
const vaults = [
  { vaultId: "personal", name: "Personal" },
  { vaultId: "team", name: "Team" },
];
const self = { nodeId: "self", name: "MacBook Pro", online: true };
const home = { nodeId: "home", name: "Home Mac", connected: true, lastSeenAt: Date.now() };
const box = { nodeId: "box", name: "Linux box", connected: false, lastSeenAt: Date.now() - 960000 };
const on = (peers, extra = {}) => ({
  consented: true,
  paused: false,
  vaultId: "personal",
  vaults,
  summary: peers && { p2p: { ...self, peers } },
  ...extra,
});

const browser = await webkit.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript((off) => {
    window.replies = {
      status: off,
      checkCompanion: { ok: false, error: "Can’t reach sq. Run sq serve on this computer." },
      enable: { ok: false, error: "Check the local sq token." },
      decline: off,
      p2pPair: { ok: true, ticket: "sq-pair:fresh", vaultIds: ["personal", "team"] },
      p2pJoin: { ok: false, error: "Code expired" },
      p2pRevoke: { ok: true },
    };
    window.requests = [];
    window.chrome = {
      runtime: {
        getManifest: () => ({ version: "0.10.6" }),
        sendMessage: async (message) => {
          window.requests.push(structuredClone(message));
          // Keep the submit button disabled across a paint, as with a slow worker reply.
          if (message.type === "enableWithPreferences")
            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
          if (message.type === "p2pRevoke") {
            const p2p = window.replies.status.summary.p2p;
            p2p.peers = p2p.peers.filter((peer) => peer.nodeId !== message.nodeId);
          }
          if (!(message.type in window.replies)) throw Error(message.type);
          return structuredClone(window.replies[message.type]);
        },
      },
    };
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text) => {
          if (window.blocked) throw Error("Clipboard denied");
          window.copied = text;
        },
      },
    });
  }, off);
  const unexpectedRequests = [];
  await page.route("**/*", (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (
      origin !== "https://fixture.invalid" ||
      !/^\/(onboarding\.(html|js|css)|devices\.svg|installer\.js|shared\.css|setup\.js|icons\/[\w.-]+\.(png|svg))$/.test(
        pathname,
      )
    ) {
      unexpectedRequests.push(route.request().url());
      return route.abort();
    }
    return route.fulfill({ path: "extension" + pathname });
  });
  await page.goto("https://fixture.invalid/onboarding.html");
  const controls = [
    "#agent",
    "#manual",
    "#copySetup",
    "#checkInstall",
    "#enable",
    "#decline",
    "#copyTask",
    "#add",
    "#copyDevicePrompt",
    "#copyInstallJoin",
    "#generate",
    "#enterCode",
  ];
  const shot = async (name) => {
    const width = page.viewportSize().width;
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, name);
    const manual = (await page.getAttribute("#manual", "aria-pressed")) === "true";
    assert.equal(await page.locator("#client").count(), 0);
    assert.equal(await page.isVisible("#setupText"), manual && (await page.isVisible("#step1")));
    assert.equal(await page.isVisible("#prompt"), !manual && (await page.isVisible("#step1")));
    if (width >= 1024) {
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      assert.equal(height, page.viewportSize().height, name + " should fit without scrolling");
    }
    const visible = [];
    for (const id of controls)
      if (await page.isVisible(id)) visible.push(id);
    for (const id of visible) {
      const box = await page.locator(id).boundingBox();
      assert.ok(box && box.width > 0 && box.x >= 0 && box.x + box.width <= width + 1, name + " " + id);
    }
    assert.doesNotMatch(await page.innerText("main"), obsolete);
    if (output) await page.screenshot({ path: output + "/" + name + ".png", fullPage: true });
  };
  const select = async (id, other) => {
    await page.locator(id).click();
    assert.equal(await page.getAttribute(id, "aria-pressed"), "true");
    assert.equal(await page.getAttribute(other, "aria-pressed"), "false");
  };
  const copy = async (selector, { secret = false } = {}) => {
    await page.evaluate(() => (window.copied = ""));
    await page.locator(selector).scrollIntoViewIfNeeded();
    const before = await page.locator(selector).boundingBox();
    await page.locator(selector).click();
    const text = await page.evaluate(() => window.copied);
    assert.ok(text);
    assert.doesNotMatch(text, obsolete);
    if (selector === "#copySetup") assert.equal(text, await page.textContent("#step1 pre:visible"));
    assert.equal(await page.innerText(selector), "");
    assert.match(await page.getAttribute(selector, "aria-label"), /^Copy .+/);
    assert.equal(await page.innerText(".visuallyHidden"), "Copied");
    assert.equal(await page.getAttribute(selector + " use", "href"), "#i-check");
    assert.deepEqual(await page.locator(selector).boundingBox(), before, selector + " keeps its size");
    assert.equal(await page.isVisible("#notice"), false);
    assert.equal(await page.locator('button use[href="#i-check"]').count(), 1);
    if (!secret) assert.doesNotMatch(text, /sq-pair:|sq join |sq pair\b/);
    return text;
  };
  const reply = (type, value) =>
    page.evaluate(([type, value]) => (window.replies[type] = value), [type, value]);
  const types = () => page.evaluate(() => window.requests.map((r) => r.type));
  const recheck = async (status) => {
    const before = await page.evaluate((status) => {
      if (status) window.replies.status = status;
      return window.requests.length;
    }, status);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForFunction((n) => window.requests.length >= n + 1, before);
    await page.evaluate(() => new Promise(requestAnimationFrame));
  };
  const step = async (number) => {
    const panel = "step" + number;
    await page.locator("#" + panel).waitFor();
    assert.deepEqual(await page.locator("main > section:visible").evaluateAll((els) => els.map((el) => el.id)), [panel]);
    assert.equal(await page.getAttribute('nav [aria-current="step"]', "aria-controls"), panel);
  };
  const navigate = async (number) => {
    await page.locator('nav [aria-controls="step' + number + '"]').click();
    await step(number);
  };
  const visibleError = async (id) => {
    const box = await page.locator(id + ".error").boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= page.viewportSize().height, id + " in view");
  };
  const narrow = [
    [234, 296],
    [177, 256],
  ];

  // Before consent: a local status read only, the consent screen, and no way to pair.
  await page.waitForFunction(() => window.requests.length > 0);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.deepEqual([...new Set(await types())], ["status"], "nothing reaches sq before consent");
  assert.equal(await page.getAttribute("#agent", "aria-pressed"), "true");
  assert.equal(await page.locator("#step1 select").count(), 0);
  await step(1);
  assert.equal(await page.title(), "Set up Executor Browse");
  assert.equal(await page.innerText("h1"), "Set up Executor Browse");
  assert.equal(await page.getAttribute("h1 .mark", "src"), "icons/mark.svg");
  await page.waitForFunction(() => document.querySelector(".mark").naturalWidth > 30);
  await page.locator(".next a").click();
  await step(2);
  assert.deepEqual(await page.locator("#choices span").allInnerTexts(), ["Default", "Personal", "Work", "New"]);
  const consent = await page.innerText("#consent");
  assert.deepEqual(await page.locator("#disclosure p:visible").allInnerTexts(), [
    "Paired devices auto-sync this Identity’s history, bookmarks, cookies and site data. They can see open tabs.",
    "This includes signed-in sessions. Paired devices may be able to access your accounts and read private messages or documents.",
  ]);
  assert.equal(await page.innerText("#disclosure strong"), "This includes signed-in sessions.");
  assert.doesNotMatch(await page.textContent("#consent"), /signed-in sessions and private messages|What gets synced/);
  assert.equal(await page.getAttribute("#privacy", "href"), "https://executor.sh/browse/privacy");
  assert.equal(await page.isVisible("#tokenField"), false);
  assert.equal(await page.innerText("#syncOptions summary"), "Exclude sites or start paused");
  assert.doesNotMatch(consent, /local\.token/);
  assert.equal(await page.isVisible("#daemonToken"), false);
  assert.equal(await page.innerText("#enable"), "Enable Sync");
  assert.equal(await page.innerText("#decline"), "Decline");
  assert.equal(await page.getAttribute("#daemonToken", "type"), "password");
  await navigate(3);
  assert.match(await page.innerText("#step3"), /Add a device/);
  assert.equal(await page.innerText("#connectionStatus"), "Turn on sync to pair your devices.");
  assert.equal(await page.isVisible("#pairStep"), false);
  assert.equal(await page.isVisible("#deviceList"), false);
  assert.equal(await page.isVisible("#shareVaults"), false);
  for (const id of ["#generate", "#enterCode"]) assert.equal(await page.isDisabled(id), true, id);

  await page.locator("#linkBrowser").click();
  await step(2);
  await navigate(1);
  assert.deepEqual([...new Set(await types())], ["status"]);

  const positions = () =>
    page.evaluate((ids) => {
      return ids.map((id) => {
        const { x, y, width } = document.querySelector(id).getBoundingClientRect();
        return [id, x, y + window.scrollY, width];
      });
    }, controls);
  for (const [width, height] of [
    [1280, 800],
    [1024, 768],
    [768, 940],
    [400, 800],
    [360, 780],
    [320, 640],
    ...narrow,
  ]) {
    await page.setViewportSize({ width, height });
    const initial = await positions();
    for (const method of ["agent", "manual"]) {
      await page.locator("#" + method).click();
      await page.evaluate(() => scrollTo(0, 0));
      assert.deepEqual(await positions(), initial, method + " method switch at " + width);
      const setup = await page.locator("#copySetup").boundingBox();
      const action = await page.locator("#checkInstall").boundingBox();
      assert.ok(action.y >= setup.y + setup.height);
      assert.equal(setup.width, setup.height);
      assert.ok(setup.width >= 30);
      assert.equal(await page.locator("#step1 select").count(), 0);
      await shot(method + "-" + width);
    }
    await page.locator("#agent").click();
  }
  await navigate(2);
  const newMark = () =>
    page.locator("#newChoice").evaluate((input) => getComputedStyle(input.parentElement, "::before").content);
  assert.equal(await newMark(), '"+"');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator("#newChoice").check();
  assert.equal(await newMark(), '""', "the selected New chip shows only its checkmark");
  await page.locator("#syncOptions summary").click();
  await shot("new-identity-expanded");
  for (const [width, height] of narrow) {
    await page.setViewportSize({ width, height });
    const legend = await page.locator("#setupForm legend").boundingBox();
    const check = await page.locator("#checkCompanion").boundingBox();
    assert.ok(check.y >= legend.y + legend.height || check.x >= legend.x + legend.width);
    await shot("sync-expanded-" + width);
    await navigate(3);
    await shot("before-sync-" + width);
    await navigate(2);
  }
  await page.locator('#choices input[value=":default"]').check();
  await page.locator("#syncOptions summary").click();
  await navigate(1);
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.emulateMedia({ colorScheme: "dark" });
  await shot("agent-dark");
  await navigate(2);
  await shot("sync-dark");
  await navigate(1);
  await select("#agent", "#manual");
  const prompt = await copy("#copySetup");
  assert.ok(prompt.includes(install));
  assert.match(prompt, /this computer/);
  assert.match(prompt, /fresh terminal.*`sq doctor`/);
  assert.doesNotMatch(prompt, /preserve|~\/|--agent/i);
  assert.equal(await page.locator("#copySetup svg").evaluate((el) => getComputedStyle(el).animationName), "confirmCopy");
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await page.locator("#copySetup svg").evaluate((el) => getComputedStyle(el).animationName), "none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  assert.match(await page.innerText("#step1"), /Chromium/);
  assert.doesNotMatch(prompt, /--headless|local\.token/);

  await select("#manual", "#agent");
  assert.match(await page.innerText("#step1 h2:visible"), /Run this in a terminal/);
  assert.equal(await copy("#copySetup"), install);
  assert.match(await page.innerText("#terminalSetup"), /fresh terminal.*sq doctor/);
  assert.doesNotMatch(await page.innerText("#step1"), /CLI only|Detect automatically|--agent/);
  await navigate(3);
  const cliTask = await copy("#copyTask");
  assert.match(cliTask, /sq open/);
  assert.match(cliTask, /this computer/);
  assert.match(cliTask, /browser_open_tab/);
  await navigate(1);
  await select("#agent", "#manual");
  assert.doesNotMatch(await copy("#copySetup"), /--agent/);
  await navigate(3);
  const mcpTask = await copy("#copyTask");
  assert.equal(cliTask, mcpTask);
  for (const tool of ["sq snapshot --tab ID", "sq close-tab ID", "browser_open_tab", "browser_snapshot", "browser_close_tab"])
    assert.match(mcpTask, new RegExp(tool));
  await navigate(1);
  await select("#manual", "#agent");
  assert.equal(await page.locator("#client").count(), 0);
  assert.doesNotMatch(await copy("#copySetup"), /--agent/);
  await shot("manual");
  await select("#agent", "#manual");

  // Before consent the pairing workflow cannot be opened.
  await navigate(3);
  assert.equal(await page.isDisabled("#add"), true);
  assert.equal(await page.isVisible("#copyDevicePrompt"), false);
  await navigate(1);
  assert.deepEqual([...new Set(await types())], ["status"]);

  // Only an explicit click checks sq. Failed checks stay on Install and can be retried.
  await page.setViewportSize({ width: 360, height: 500 });
  await navigate(1);
  assert.deepEqual([...new Set(await types())], ["status"]);
  await page.locator("#checkInstall").focus();
  await page.locator("#checkInstall").evaluate((button) => button.scrollIntoView({ block: "end" }));
  await page.keyboard.press("Enter");
  await page.locator("#installStatus").getByText(/Can’t reach sq/).waitFor();
  assert.equal(await page.getAttribute("#installStatus", "class"), "error");
  await visibleError("#installStatus");
  assert.equal(await page.innerText("#checkInstall"), "Check connection");
  assert.equal(await page.locator("nav .done").count(), 0);
  await step(1);
  await navigate(2);
  await page.locator("#checkCompanion").click();
  await page.locator("#setupStatus").getByText(/Can’t reach sq/).waitFor();
  assert.equal(await page.isVisible("#tokenField"), false, "an unreachable service cannot use a token");
  await visibleError("#setupStatus");
  await page.setViewportSize({ width: 1280, height: 800 });
  await navigate(1);
  await reply("checkCompanion", { ok: true });
  await page.locator("#checkInstall").click();
  // Success confirms in place, marks Install done in the stepper, then moves on to Sync.
  await page.locator("#installStatus").getByText("sq is running on this computer.").waitFor({ state: "attached" });
  await step(2);
  assert.equal(await page.getAttribute("#installStatus", "class"), "");
  assert.equal(await page.innerText("#checkInstall"), "✓ Connected");
  assert.deepEqual(await page.locator("nav .done").evaluateAll((els) => els.map((el) => el.hash)), ["#install"]);
  await page.locator("#checkDetail").getByText("sq is running. Paste your access token to connect.").waitFor();
  assert.equal(await page.isVisible("#setupStatus"), false);
  assert.equal(await page.isVisible("#daemonToken"), true);
  assert.doesNotMatch(await page.innerText("#tokenField"), /squishy/i);
  await page.click("#tokenField details summary");
  assert.equal(await page.innerText("#command"), "cat ~/.squishy/local.token");
  await page.click("#tokenField details summary");
  await shot("checked");
  for (const [width, height] of narrow) {
    await page.setViewportSize({ width, height });
    await shot("token-expanded-" + width);
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // Enable Sync sends the token once, then forgets it in the page.
  await page.fill("#daemonToken", "secret-token");
  assert.equal(await page.locator("#choices input:checked").inputValue(), ":default");
  assert.equal(await copy("#copyToken"), "cat ~/.squishy/local.token");
  assert.equal(await page.evaluate(() => window.requests.filter((r) => r.daemonToken).length), 0);
  await reply("checkCompanion", { ok: true, vaults });
  await page.locator("#checkCompanion").click();
  await page.locator('#choices input[value="team"]').waitFor();
  await recheck(off);
  assert.equal(await page.locator("#choices input:checked").inputValue(), "personal");
  assert.equal(await page.isVisible('#choices input[value="team"]'), true);
  await page.locator("#enable").click();
  await page.locator("#setupStatus").getByText("Check the local sq token.").waitFor();
  assert.equal(await page.isVisible("#consent"), true);
  await reply("enable", on(null));
  await reply("status", on(null));
  await page.locator("#enable").click();
  await step(3);
  assert.equal(new URL(page.url()).hash, "#devices");
  const enables = await page.evaluate(() => window.requests.filter((r) => r.type === "enable"));
  assert.equal(enables.length, 2);
  assert.deepEqual(enables[1], {
    type: "enable",
    vaultId: "personal",
    create: false,
    name: "personal",
    daemonToken: "secret-token",
  });
  assert.equal(await page.inputValue("#daemonToken"), "");
  assert.equal(await page.isVisible("#consent"), false);
  assert.equal(await page.innerText("#activeIdentity"), "Personal");
  await navigate(2);
  assert.match(await page.innerText("#linkedDetail"), /Identity “Personal”/);
  await page.locator("#linked a").click();
  await step(3);
  assert.doesNotMatch(await page.content(), /secret-token/);

  await recheck(on([]));
  await page.emulateMedia({ colorScheme: "light" });
  await shot("this-computer");
  assert.equal(await page.locator("#deviceList li").count(), 1);
  assert.equal(await page.isVisible("#pairStep"), false);
  await page.emulateMedia({ colorScheme: "dark" });
  await recheck(on([home, box]));
  await step(3);
  assert.equal(await page.innerText("#connectionStatus"), "Sync is on");
  const rows = await page.locator("#deviceList li").allInnerTexts();
  assert.equal(rows.length, 3);
  assert.match(rows[0], /MacBook Pro[\s\S]*This computer[\s\S]*Online/);
  assert.match(rows[1], /Home Mac[\s\S]*Online[\s\S]*Remove/);
  assert.match(rows[2], /Linux box[\s\S]*Last seen 16 min ago[\s\S]*Offline/);
  assert.equal(await page.isDisabled("#generate"), false);
  assert.match(await page.innerText("#testDetail"), /Example Domain/);
  await shot("devices");

  assert.equal(await page.isVisible("#generate"), false);
  assert.equal(await page.isVisible("#shareVaults"), false);
  assert.equal(await page.isEnabled("#add"), true);
  for (const [width, height] of [[360, 780], ...narrow, [1280, 800]]) {
    await page.setViewportSize({ width, height });
    const readyPositions = await positions();
    await recheck(on([home, box], { paused: true }));
    assert.deepEqual(await positions(), readyPositions, "pausing keeps device actions in place at " + width);
    assert.equal(await page.isDisabled("#add"), true);
    assert.match(await page.innerText("#testDetail"), /Resume sync/);
    await shot("paused-" + width);
    await recheck(on([home, box]));
  }
  await page.locator("#add").click();
  assert.equal(await page.isVisible("#overview"), false);
  assert.match(await page.innerText("#pairStep"), /signed-in accounts/);
  assert.equal(await page.isChecked("#computer"), true);
  assert.equal(await page.isVisible("#copyDevicePrompt"), false);
  await shot("add-device");
  await page.locator("#agentHelp summary").click();
  const beforeCopy = await positions();
  const agentInstall = await copy("#copyDevicePrompt");
  assert.ok(agentInstall.includes(install));
  assert.doesNotMatch(agentInstall, /--headless|--join|--agent/);
  assert.match(agentInstall, /Stop before pairing/);
  assert.deepEqual(await positions(), beforeCopy);
  await page.locator("#server").check();
  assert.equal(await page.getAttribute("#copyDevicePrompt use", "href"), "#i-copy");
  const serverPrompt = await copy("#copyDevicePrompt");
  assert.ok(serverPrompt.includes(headless));
  assert.match(serverPrompt, /sq doctor/);
  assert.equal(await page.textContent("#setupText"), install, "headless only applies to the other machine");
  await page.evaluate(() => (window.blocked = true));
  await page.locator("#copyDevicePrompt").click();
  assert.equal(await page.inputValue("#fallback"), serverPrompt);
  assert.equal(await page.isVisible(".devices #fallback"), true);
  await page.setViewportSize({ width: 360, height: 780 });
  await shot("devices-manual-mobile");
  await page.evaluate(() => (window.blocked = false));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator("#computer").check();
  await page.locator("#agentHelp summary").click();
  assert.equal(await page.inputValue("#fallback"), "");

  // The two desktop actions share a row. Narrow windows stack them at full width.
  const generate = await page.locator("#generate").boundingBox();
  const enter = await page.locator("#enterCode").boundingBox();
  assert.equal(await page.innerText("#enterCode"), "Enter a pairing code");
  assert.equal(enter.y, generate.y);
  assert.equal(enter.width, generate.width);
  assert.ok(enter.x >= generate.x + generate.width);
  assert.notEqual(await page.locator("#enterCode").evaluate((el) => getComputedStyle(el).boxShadow), "none");
  await page.setViewportSize({ width: 360, height: 780 });
  await shot("devices-mobile");
  const stacked = await page.locator("#enterCode").boundingBox();
  const primary = await page.locator("#generate").boundingBox();
  assert.ok(stacked.y >= primary.y + primary.height);
  assert.equal(stacked.x, primary.x);
  assert.equal(stacked.width, primary.width);
  assert.equal(primary.width, await page.locator(".pairActions").evaluate((el) => el.clientWidth));
  await page.setViewportSize({ width: 1280, height: 800 });
  assert.equal(await page.isVisible("#joinForm"), false);

  // Identities: the linked one is shared by default; others are opt-in.
  const shares = page.locator("#shareList input");
  assert.deepEqual(await shares.evaluateAll((all) => all.map((i) => [i.value, i.checked])), [
    ["personal", true],
    ["team", false],
  ]);
  assert.match(await page.innerText("#shareList"), /Personal[\s\S]*Team/);
  await shares.nth(0).uncheck();
  assert.equal(await page.isDisabled("#generate"), true, "a code must share at least one Identity");
  await shares.nth(0).check();
  await shares.nth(1).check();
  await page.locator("#generate").click();
  await page.waitForSelector("#ticketBox:not([hidden])");
  const pairs = await page.evaluate(() => window.requests.filter((r) => r.type === "p2pPair"));
  assert.deepEqual(pairs, [{ type: "p2pPair", vaultIds: ["personal", "team"] }]);
  assert.equal(await page.inputValue("#ticket"), "", "no duplicate ticket until manual fallback");
  assert.equal(await page.isVisible("#ticket"), false, "the code itself only shows inside the commands");
  assert.match(await page.innerText("#ticketBox"), /15 minutes.*private.*out of chat/);
  assert.doesNotMatch(await page.innerText("#ticketBox"), /Already installed|Copy/);
  assert.equal(await page.locator("#ticketBox button").count(), 1);
  assert.equal(await page.innerText("#ticketShares"), "Shares Personal, Team.");
  assert.equal(await page.isVisible("#pairOptions"), false);
  assert.equal(await page.isVisible("#shareVaults"), false);
  const joinFresh = " --join sq-pair:fresh";
  assert.equal(await page.textContent("#installJoin"), install + " -s --" + joinFresh);
  assert.equal(await copy("#copyInstallJoin", { secret: true }), install + " -s --" + joinFresh);
  await page.selectOption("#format", "join");
  assert.equal(await page.getAttribute("#copyInstallJoin use", "href"), "#i-copy");
  assert.equal(await copy("#copyInstallJoin", { secret: true }), "sq join sq-pair:fresh");
  await page.selectOption("#format", "code");
  assert.equal(await copy("#copyInstallJoin", { secret: true }), "sq-pair:fresh");
  await page.selectOption("#format", "install");
  await shot("pair-code");
  await page.setViewportSize({ width: 360, height: 780 });
  for (const id of ["#copyInstallJoin", "#format", "#installJoin"]) {
    const box = await page.locator(id).boundingBox();
    assert.ok(box.width > 0 && box.x >= 0 && box.x + box.width <= 361, id);
  }
  await shot("pair-code-mobile");
  for (const [width, height] of narrow) {
    await page.setViewportSize({ width, height });
    await shot("pair-code-" + width);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await recheck(on([home, box, { nodeId: "studio", name: "Studio", connected: true }]));
  await page.waitForSelector("#ticketBox[hidden]", { state: "attached" });
  assert.equal(await page.innerText("#pairStatus"), "Studio paired.");
  assert.equal(await page.inputValue("#ticket"), "");
  assert.equal(await page.isVisible("#overview"), true);
  assert.equal(await page.textContent("#installJoin"), "");
  assert.doesNotMatch(await page.content(), /sq-pair:fresh/);
  assert.equal(await page.locator("#deviceList li").count(), 4);
  assert.deepEqual(
    await shares.evaluateAll((all) => all.map((i) => i.checked)),
    [true, true],
    "polling keeps the chosen Identities",
  );

  // Or enter a code printed by `sq pair` on the other machine.
  for (const [width, height] of narrow) {
    await page.setViewportSize({ width, height });
    await shot("paired-" + width);
    assert.ok(await page.locator(".device strong").evaluateAll((els) =>
      els.length > 0 && els.every((el) => el.clientWidth >= 80),
    ), "device names have room beside status and removal controls");
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator("#add").click();
  assert.deepEqual(await shares.evaluateAll((all) => all.map((i) => i.checked)), [true, false]);
  await page.locator("#enterCode").click();
  assert.equal(await page.isVisible("#pairOptions"), false);
  assert.equal(await page.isVisible("#joinForm"), true);
  assert.equal(await page.evaluate(() => document.activeElement.id), "ticketInput");
  assert.match(await page.innerText("#joinForm"), /sq pair/);
  await page.setViewportSize({ width: 177, height: 256 });
  await page.fill("#ticketInput", "not-a-code");
  await page.locator("#connect").click();
  assert.match(await page.innerText("#pairStatus"), /complete pairing code/);
  await visibleError("#pairStatus");
  await shot("join-narrow");
  await page.setViewportSize({ width: 1280, height: 800 });
  await shot("join-invalid");
  await page.fill("#ticketInput", "sq-pair:old");
  await page.locator("#connect").click();
  await page.waitForFunction(() => document.getElementById("pairStatus").textContent === "Code expired");
  assert.equal(await page.inputValue("#ticketInput"), "sq-pair:old");
  await reply("p2pJoin", { ok: true });
  await page.locator("#connect").click();
  await page.waitForFunction(() => document.getElementById("pairStatus").textContent === "Device paired.");
  assert.equal(await page.inputValue("#ticketInput"), "");
  const joins = await page.evaluate(() => window.requests.filter((r) => r.type === "p2pJoin"));
  assert.deepEqual(
    joins.map((r) => r.ticket),
    ["sq-pair:old", "sq-pair:old"],
  );
  assert.equal(await page.isVisible("#joinForm"), false);
  await shot("join");

  // Remove asks once more before revoking.
  const remove = page.locator('#deviceList .remove[data-id="box"]');
  await remove.click();
  assert.equal(await remove.innerText(), "Confirm");
  assert.match(await remove.getAttribute("aria-label"), /Confirm removing Linux box/);
  assert.ok(!(await types()).includes("p2pRevoke"));
  await remove.click();
  await page.waitForFunction(
    () => document.getElementById("pairStatus").textContent === "Linux box removed.",
  );
  const revokes = await page.evaluate(() => window.requests.filter((r) => r.type === "p2pRevoke"));
  assert.deepEqual(revokes, [{ type: "p2pRevoke", nodeId: "box" }]);
  await page.waitForFunction(() => !document.querySelector('#deviceList [data-id="box"]'));

  // Losing the local service disables pairing until sq responds again.
  await recheck(on(null, { error: "Can’t reach sq. Run sq serve on this computer." }));
  await page.locator("#deviceList").getByText("Waiting for sq on this computer…").waitFor();
  await step(3);
  assert.equal(await page.isVisible("#consent"), false, "an offline blip doesn't undo setup");
  assert.match(await page.innerText("#testDetail"), /Waiting for sq/);
  assert.equal(await page.isDisabled("#generate"), true);
  await recheck(on([home], { paused: true }));
  assert.match(await page.innerText("#connectionStatus"), /paused/);
  assert.equal(await page.isDisabled("#generate"), true, "paused sync cannot pair");

  assert.deepEqual([...new Set(await types())].sort(), [
    "checkCompanion",
    "enable",
    "p2pJoin",
    "p2pPair",
    "p2pRevoke",
    "status",
  ]);

  // A native check lists the real Identities without requesting a token in the page.
  await page.goto("https://fixture.invalid/onboarding.html");
  await page.waitForFunction(() => window.requests.length > 0);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
  assert.deepEqual([...new Set(await types())], ["status"], "sq is never probed on page load");
  assert.equal(await page.locator("nav .done").count(), 0);
  await reply("checkCompanion", { ok: true, vaults, defaultId: "team", version: "0.7.1" });
  await page.locator("#checkInstall").click();
  await page.locator("#installStatus").getByText("Connected to sq 0.7.1.").waitFor();
  assert.equal(await page.innerText("#checkInstall"), "✓ Connected");
  await step(1);
  await shot("connected");
  await step(2);
  await page.locator('#choices input[value="team"]').waitFor();
  assert.equal(await page.locator("#choices input:checked").inputValue(), "team");
  assert.deepEqual(await page.locator("#choices span").allInnerTexts(), ["Personal", "Team", "New"]);
  assert.equal(await page.innerText("#checkDetail"), "Connected to sq 0.7.1.");
  assert.equal(await page.isVisible("#daemonToken"), false);
  assert.deepEqual(await page.locator("nav .done").evaluateAll((els) => els.map((el) => el.hash)), ["#install"]);
  assert.deepEqual([...new Set(await types())], ["status", "checkCompanion"]);
  await shot("connected-sync");
  // Install stays confirmed when revisited. A failed re-check clears it.
  await navigate(1);
  assert.equal(await page.innerText("#installStatus"), "Connected to sq 0.7.1.");
  await reply("checkCompanion", { ok: false, error: "Can’t reach sq. Run sq serve on this computer." });
  await page.locator("#checkInstall").click();
  await page.locator("#installStatus").getByText(/Can’t reach sq/).waitFor();
  assert.equal(await page.innerText("#checkInstall"), "Check connection");
  assert.equal(await page.locator("nav .done").count(), 0);
  // Leaving Install before the confirmation finishes keeps the step the user chose.
  await reply("checkCompanion", { ok: true, vaults, version: "0.7.1" });
  await page.locator("#checkInstall").click();
  await page.locator("#installStatus").getByText("Connected to sq 0.7.1.").waitFor();
  await navigate(3);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 900)));
  await step(3);

  // Enable Sync can be the very first click on the sync step.
  await page.goto("https://fixture.invalid/onboarding.html?first#sync");
  await step(2);
  await reply("enable", on([]));
  await reply("status", on([]));
  await page.locator("#enable").click();
  await step(3);
  assert.deepEqual(await page.evaluate(() => window.requests.filter((r) => r.type !== "status")), [
    { type: "enable", daemonToken: "" },
  ]);

  await page.goto("https://fixture.invalid/onboarding.html?needs-token#sync");
  await step(2);
  await page.locator("#enable").click();
  await page.locator("#daemonToken").waitFor();
  await reply("checkCompanion", { ok: true, vaults });
  await page.locator("#checkCompanion").click();
  await page.locator("#checkDetail").getByText(/Connected/).waitFor();
  assert.equal(await page.isVisible("#tokenField"), false, "native recovery hides the unused token UI");

  await page.goto("https://fixture.invalid/onboarding.html?limited#sync");
  await step(2);
  await reply("checkCompanion", { ok: false, code: "site-access", error: "Check Chrome site access." });
  await page.locator("#checkCompanion").click();
  await page.locator("#setupStatus").getByText("Check Chrome site access.").waitFor();
  assert.equal(await page.isVisible("#daemonToken"), false);
  await navigate(1);
  await page.locator("#checkInstall").click();
  await page.locator("#installStatus").getByText("Check Chrome site access.").waitFor();
  await page.setViewportSize({ width: 360, height: 500 });
  await page.goto("https://fixture.invalid/onboarding.html?private#sync");
  await step(2);
  await page.locator("#syncOptions summary").click();
  await page.fill("#setupExclusions", "ex.test, https://invalid.test");
  await page.check("#startPaused");
  await page.locator("#syncOptions summary").click();
  assert.deepEqual([...new Set(await types())], ["status"]);
  await reply("enableWithPreferences", { ok: false, code: "invalid-exclusion", error: "Invalid site name." });
  await page.locator("#enable").focus();
  await page.keyboard.press("Enter");
  await page.locator("#setupStatus").getByText("Invalid site name.").waitFor();
  await visibleError("#setupStatus");
  assert.equal(await page.evaluate(() => document.activeElement.id), "enable");
  assert.equal(await page.isVisible("#daemonToken"), false);
  assert.equal(await page.isVisible("#setupExclusions"), true);
  assert.equal(await page.isChecked("#startPaused"), true);
  for (const id of ["decline", "startPaused", "setupExclusions"]) {
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), id);
  }
  await page.fill("#setupExclusions", "ex.test\nother.test");
  await reply("enableWithPreferences", { ok: false, error: "Sync stopped." });
  await page.locator("#enable").click();
  await page.locator("#setupStatus").getByText(/chrome:\/\/extensions, click Reload/).waitFor();
  assert.equal(await page.isVisible("#daemonToken"), false);
  assert.equal(await page.isChecked("#startPaused"), true);
  const pausedSetup = on(null, { paused: true });
  await reply("enableWithPreferences", pausedSetup);
  await reply("status", pausedSetup);
  await page.locator("#enable").click();
  await step(3);
  assert.deepEqual(await page.evaluate(() => window.requests.filter((r) => r.type !== "status").at(-1)), {
    type: "enableWithPreferences",
    daemonToken: "",
    excludedSites: ["ex.test", "other.test"],
    startPaused: true,
  });
  assert.match(await page.innerText("#connectionStatus"), /Sync paused/);
  assert.equal(await page.isVisible("#deviceList"), false);
  assert.equal(await page.inputValue("#setupExclusions"), "");
  assert.equal(await page.isChecked("#startPaused"), false);
  await page.setViewportSize({ width: 1280, height: 800 });

  // The popup deep link opens Devices without checking sq. Keep explicit navigation through polls.
  await page.goto("https://fixture.invalid/onboarding.html?fresh#devices");
  await step(3);
  assert.equal(await page.isVisible("#pairStep"), false);
  await recheck(on([home]));
  await step(3);
  assert.equal(await page.isVisible("#add"), true);
  assert.equal(await page.isVisible("#generate"), false);
  await navigate(1);
  await recheck(on([home]));
  await step(1);
  assert.deepEqual([...new Set(await types())], ["status"]);

  // Real tickets can be long. Identity changes clear any ticket and manual copy text.
  await navigate(3);
  const longTicket = "sq-pair:" + "a".repeat(600);
  await reply("p2pPair", { ok: true, ticket: longTicket, vaultIds: ["personal"] });
  await page.locator("#add").click();
  await page.locator("#server").check();
  await page.locator("#generate").click();
  assert.equal(await copy("#copyInstallJoin", { secret: true }), headless + " --join " + longTicket);
  assert.ok((await page.locator("#installJoin").boundingBox()).height < 72);
  await shot("pair-code-headless");
  await page.selectOption("#format", "code");
  assert.equal(await copy("#copyInstallJoin", { secret: true }), longTicket);
  await page.selectOption("#format", "join");
  assert.equal(await copy("#copyInstallJoin", { secret: true }), "sq join " + longTicket);
  assert.ok((await page.locator("#installJoin").boundingBox()).height < 72);
  await page.selectOption("#format", "install");
  await shot("long-ticket");
  await page.evaluate(() => (window.blocked = true));
  await page.locator("#copyInstallJoin").click();
  assert.equal(await page.inputValue("#ticket"), headless + " --join " + longTicket);
  assert.equal(await page.inputValue("#fallback"), "", "never duplicate the pairing code");
  await page.selectOption("#format", "code");
  assert.equal(await page.inputValue("#ticket"), "");
  await page.locator("#copyInstallJoin").click();
  assert.equal(await page.inputValue("#ticket"), longTicket);
  assert.equal(await page.isVisible("#ticket"), true);
  assert.equal(await page.locator("#ticket").evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)), longTicket);
  assert.equal(await page.inputValue("#fallback"), "", "never duplicate the pairing code");
  await shot("long-ticket-manual");
  await recheck(on([home], { vaultId: "team" }));
  assert.equal(await page.inputValue("#ticket"), "");
  assert.equal(await page.inputValue("#fallback"), "");
  assert.equal(await page.innerText("#activeIdentity"), "Team");
  assert.deepEqual(await shares.evaluateAll((all) => all.map((i) => i.checked)), [false, true]);

  await page.evaluate(() => (window.blocked = false));
  await page.locator("#add").click();
  assert.equal(await page.isChecked("#computer"), true);
  await page.locator("#agentHelp summary").click();
  assert.doesNotMatch(await copy("#copyDevicePrompt"), /sq-pair:/);
  await page.locator("#generate").click();
  assert.equal(await page.inputValue("#format"), "join");
  assert.equal(await copy("#copyInstallJoin", { secret: true }), "sq join " + longTicket);
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => new Promise((_, reject) => {
      window.denyCopy = () => reject(Error("Clipboard denied"));
    });
  });
  await page.locator("#copyInstallJoin").click();
  await page.locator("#back").click();
  await page.evaluate(() => window.denyCopy());
  assert.equal(await page.textContent("#installJoin"), "");
  assert.equal(await page.inputValue("#ticket"), "");
  assert.equal(await page.inputValue("#fallback"), "");
  await reply("p2pPair", { ok: true, ticket: "sq-pair:invalid; echo bad" });
  await page.locator("#generate").click();
  await page.locator("#pairStatus").getByText(/Couldn’t create/).waitFor();
  assert.equal(await page.isVisible("#ticketBox"), false);

  // A connection check on Install never forwards a token entered on another step.
  await page.goto("https://fixture.invalid/onboarding.html?manual#sync");
  await reply("checkCompanion", { ok: true });
  await page.locator("#checkCompanion").click();
  await page.fill("#daemonToken", "secret-token");
  await navigate(1);
  await page.locator("#checkInstall").click();
  await page.locator("#installStatus").waitFor();
  assert.deepEqual(await page.evaluate(() => window.requests.filter((r) => r.type !== "status")), [
    { type: "checkCompanion", daemonToken: "" },
    { type: "checkCompanion", daemonToken: "" },
  ]);

  await page.locator(".next a").click();
  await page.locator("#decline").click();
  await page.locator("#setupStatus").getByText(/Sync is off/).waitFor();
  assert.equal(await page.inputValue("#daemonToken"), "");
  assert.equal(await page.isVisible("#tokenField"), false);

  // Declining from a fresh page sends only a local decline and keeps pairing off.
  await page.goto("https://fixture.invalid/onboarding.html");
  await page.waitForFunction(() => window.requests.length > 0);
  await navigate(2);
  const syncBounds = await page.locator("#step2").boundingBox();
  const syncPositions = await positions();
  await page.locator("#decline").click();
  await page
    .locator("#setupStatus")
    .getByText(/Sync is off. No browsing data was sent./)
    .waitFor();
  assert.equal(await page.inputValue("#daemonToken"), "");
  assert.deepEqual([...new Set(await types())].sort(), ["decline", "status"]);
  assert.equal(await page.isDisabled("#generate"), true);
  assert.deepEqual(await page.locator("#step2").boundingBox(), syncBounds);
  assert.deepEqual(await positions(), syncPositions);
  await shot("declined");

  assert.deepEqual(unexpectedRequests, []);
  assert.deepEqual(errors, []);
  console.log("Onboarding interactions passed");
} finally {
  await browser.close();
}

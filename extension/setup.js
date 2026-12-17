"use strict";

// Both extension pages use this form. Only explicit actions may send the token to the worker.
function setupForm(copy) {
  const get = (id) => document.getElementById(id);
  get("consent").innerHTML = `
    <div id="disclosure">
      <p>Paired devices auto-sync this Identity’s history, bookmarks, cookies and site data. They can see open tabs.</p>
      <p><strong>This includes signed-in sessions.</strong> Paired devices may be able to access your accounts and read private messages or documents.</p>
    </div>
    <p id="switchHint" hidden>Switching syncs this browser’s current data to the new Identity. Use separate browser profiles to keep data apart.</p>
    <form id="setupForm" autocomplete="off">
      <fieldset>
        <legend>Identity</legend>
        <div id="choices"></div>
        <input id="newIdentity" aria-label="New Identity name" placeholder="New Identity name" maxlength="64" spellcheck="false" hidden />
        <small id="createHint" hidden>Create Work if it doesn’t exist yet.</small>
      </fieldset>
      <div id="connection">
        <button type="button" id="checkCompanion">Check connection</button>
        <details id="tokenField" hidden>
          <summary>Connect with an access token</summary>
          <div class="copyRow">
            <details id="tokenCommand">
              <summary>Show command to run privately</summary>
              <code id="command">cat ~/.squishy/local.token</code>
            </details>
            <button type="button" id="copyToken" class="copy" aria-label="Copy token command"></button>
          </div>
          <input id="daemonToken" type="password" aria-label="Access token" placeholder="Paste token from your terminal" spellcheck="false" autocomplete="off" />
        </details>
        <div id="checkDetail" role="status"></div>
        <details id="syncOptions">
          <summary>Exclude sites or start paused</summary>
          <label for="setupExclusions">Keep these sites and their subdomains local</label>
          <textarea id="setupExclusions" class="field" rows="2" spellcheck="false" autocapitalize="none" placeholder="example.org, work.example"></textarea>
          <label><input type="checkbox" id="startPaused" /> Start paused until I resume sync</label>
        </details>
      </div>
      <div class="consentActions">
        <button id="decline" type="button">Decline</button>
        <button id="enable" class="primary" type="submit">Enable Sync</button>
      </div>
    </form>
    <a id="privacy" href="https://executor.sh/browse/privacy" target="_blank" rel="noopener noreferrer">Privacy policy ↗</a>`;

  const token = get("daemonToken");
  const choices = get("choices");
  const custom = get("newIdentity");
  const exclusions = get("setupExclusions");
  const startPaused = get("startPaused");
  const defaults = [
    { vaultId: ":default", name: "Default" },
    { vaultId: "personal", name: "Personal" },
    { vaultId: "work", name: "Work" },
  ];
  let suggested;
  const selected = () => choices.querySelector(":checked")?.value;
  function select() {
    const id = selected();
    custom.hidden = id !== "";
    custom.required = !custom.hidden;
    custom.disabled = custom.hidden;
    get("createHint").hidden = !(suggested && id === "work");
  }
  function populate(identities, current) {
    suggested = !identities;
    const options = identities || defaults;
    choices.dataset.roster = JSON.stringify(options.map((v) => [v.vaultId, v.name]));
    choices.replaceChildren();
    for (const { vaultId, name } of [...options, { vaultId: "", name: "New" }]) {
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.name = "identity";
      input.type = "radio";
      input.required = true;
      input.value = vaultId;
      input.checked = vaultId === current;
      if (!vaultId) input.id = "newChoice";
      const text = document.createElement("span");
      text.textContent = name || vaultId;
      label.append(input, text);
      choices.append(label);
    }
    select();
  }
  function reset(state = {}) {
    const linked = !!state.consented;
    token.value = custom.value = get("checkDetail").textContent = "";
    custom.setCustomValidity("");
    get("disclosure").hidden = get("connection").hidden = get("privacy").hidden = linked;
    get("tokenField").hidden = true;
    get("tokenField").open = false;
    get("tokenCommand").open = false;
    get("syncOptions").open = false;
    exclusions.value = "";
    startPaused.checked = false;
    get("switchHint").hidden = !linked;
    get("decline").textContent = linked ? "Cancel" : "Decline";
    get("enable").textContent = linked ? "Switch Identity" : "Enable Sync";
    populate(linked ? shareOptions(state) : undefined, linked ? state.vaultId : ":default");
  }
  choices.onchange = () => {
    select();
    if (!custom.hidden) custom.focus();
  };
  token.oninput = () => {
    get("checkDetail").textContent = "";
    if (!suggested) populate(undefined, selected());
  };
  custom.oninput = () => {
    const name = custom.value.trim();
    custom.setCustomValidity(
      !name
        ? "Enter an Identity name."
        : new TextEncoder().encode(name).length > 80
          ? "Use a shorter Identity name."
          : "",
    );
  };
  get("copyToken").onclick = (event) => copy(event.currentTarget, get("command").textContent);
  reset();
  return {
    reset,
    refreshIdentities(state) {
      const options = shareOptions(state);
      if (choices.dataset.roster !== JSON.stringify(options.map((v) => [v.vaultId, v.name])))
        populate(options, selected());
    },
    busy(value) {
      for (const id of ["checkCompanion", "enable", "decline", "daemonToken", "startPaused", "setupExclusions"])
        get(id).disabled = value;
      get("setupForm").querySelector("fieldset").disabled = value;
    },
    check() {
      get("checkDetail").textContent = "";
      return { type: "checkCompanion", daemonToken: token.value };
    },
    fallback(error) {
      if (!/token/i.test(error.message)) return;
      get("checkDetail").textContent = "";
      get("tokenField").hidden = false;
      get("tokenField").open = true;
    },
    setupError(message, response) {
      if (response?.code === "invalid-exclusion") {
        get("syncOptions").open = true;
        return response.error;
      }
      if (["identity-exists", "setup-busy", "site-access"].includes(response?.code)) return response.error;
      if (message.type === "enableWithPreferences" && response?.error === "Sync stopped.")
        return "Sync stayed off. Open chrome://extensions, click Reload on Executor Browse, then re-enter your sync options.";
    },
    checked({ vaults, defaultId, version }) {
      if (vaults) {
        const current = selected();
        populate(vaults, current === ":default" ? defaultId || "personal" : current);
      }
      get("tokenField").hidden = !!vaults && !token.value;
      get("tokenField").open = !get("tokenField").hidden;
      get("checkDetail").textContent = !vaults
        ? "sq is running. Paste your access token to connect."
        : selected() === undefined
          ? "Connected. Choose an Identity."
          : /^\d+\.\d+\.\d+$/.test(version)
            ? "Connected to sq " + version + "."
            : "Connected to Executor Browse.";
    },
    enable() {
      const id = selected();
      const message = { type: "enable", daemonToken: token.value };
      const sites = exclusions.value.trim();
      if (sites || startPaused.checked) {
        // A worker cached from an older unpacked ZIP must reject this request.
        // It would ignore new fields on a plain enable and sync every site.
        message.type = "enableWithPreferences";
        message.excludedSites = sites ? sites.split(/[,\n]/).map((host) => host.trim()) : [];
        message.startPaused = startPaused.checked;
      }
      if (id === ":default") return message;
      Object.assign(message, { vaultId: id, name: id, create: false });
      if (id === "") {
        message.name = custom.value.trim();
        const slug = message.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "");
        message.vaultId = slug || crypto.randomUUID();
        message.create = true;
      } else if (suggested && id === "work") {
        message.name = "Work";
        message.create = message.useExisting = true;
      }
      return message;
    },
  };
}

// Identities this token can reach. The linked one is always offered and selected by default.
function shareOptions(state) {
  const list = (state.vaults || []).filter((v) => v?.vaultId);
  if (state.vaultId && !list.some((v) => v.vaultId === state.vaultId))
    list.unshift({ vaultId: state.vaultId });
  return list;
}

function renderShare(options, shared, working, onChange) {
  for (const id of shared) if (!options.some((v) => v.vaultId === id)) shared.delete(id);
  const box = document.getElementById("shareList");
  document.getElementById("shareVaults").hidden = !options.length;
  const key = JSON.stringify(options.map((v) => [v.vaultId, v.name]));
  if (box.dataset.key !== key) {
    box.dataset.key = key;
    box.replaceChildren(
      ...options.map((v) => {
        const label = document.createElement("label");
        const input = document.createElement("input");
        input.type = "checkbox";
        input.value = v.vaultId;
        input.onchange = () => {
          if (input.checked) shared.add(v.vaultId);
          else shared.delete(v.vaultId);
          onChange();
        };
        const name = document.createElement("span");
        name.textContent = v.name || v.vaultId;
        label.title = name.textContent;
        label.append(input, name);
        return label;
      }),
    );
  }
  for (const input of box.querySelectorAll("input")) {
    input.checked = shared.has(input.value);
    input.disabled = working;
  }
}

function installPrompt(headless = false) {
  const target = headless ? "this headless Linux server" : "this computer";
  return `Install Executor Browse on ${target} with \`${installCommand({ headless })}\`. Open a fresh terminal and run \`sq doctor\` to verify the install.`;
}

function deviceSetup(copy, resetCopy) {
  const get = (id) => document.getElementById(id);
  get("pairOptions").innerHTML = `
    <p>Only pair trusted devices. They can access your data and signed-in accounts.</p>
    <fieldset class="target">
      <legend>Other device</legend>
      <label><input type="radio" name="target" id="computer" checked />Computer</label>
      <label><input type="radio" name="target" id="server" />Linux server</label>
    </fieldset>
    <details id="agentHelp">
      <summary>Set up with an agent</summary>
      <div class="copyRow">
        <span>Give this prompt to the agent on the other device. Finish pairing privately in its terminal.</span>
        <button class="copy" id="copyDevicePrompt" aria-label="Copy device setup prompt"></button>
      </div>
    </details>
    <fieldset id="shareVaults">
      <legend>Identities to share</legend>
      <div id="shareList"></div>
    </fieldset>
    <div class="pairActions">
      <button class="primary" id="generate">Get a pairing code</button>
      <button class="alt" id="enterCode">Enter a pairing code</button>
    </div>`;
  get("ticketBox").innerHTML = `
    <select id="format" aria-label="Pairing method">
      <option value="install">Install and pair</option>
      <option value="join">Pair with sq</option>
      <option value="code">Code only</option>
    </select>
    <p id="destination"></p>
    <div class="copyRow">
      <code id="installJoin" tabindex="0"></code>
      <button class="copy" id="copyInstallJoin" aria-label="Copy install and pair command"></button>
    </div>
    <input id="ticket" class="field" aria-label="Private text to copy" readonly hidden />
    <p id="ticketShares"></p>
    <p>Works once within 15 minutes. Keep this private and out of chat.</p>`;
  let ticket = "";
  function clearFallback() {
    get("ticket").hidden = true;
    get("ticket").value = "";
  }
  function showCommand() {
    resetCopy();
    clearFallback();
    const format = get("format").value;
    const headless = get("server").checked;
    const target = headless ? "the server" : "the other computer";
    get("destination").textContent =
      format === "code"
        ? "Choose “Enter a pairing code” in the other browser."
        : "Run this in a terminal on " + target + ".";
    const label = {
      install: "Copy install and pair command",
      join: "Copy sq join command",
      code: "Copy pairing code",
    };
    const button = get("copyInstallJoin");
    button.title = label[format];
    button.setAttribute("aria-label", label[format]);
    get("installJoin").textContent =
      format === "code" ? ticket : format === "join" ? joinCommand(ticket) : installCommand({ headless, join: ticket });
  }
  get("format").onchange = showCommand;
  get("copyInstallJoin").onclick = (event) => {
    clearFallback();
    copy(event.currentTarget, get("installJoin").textContent);
  };
  get("pairOptions").querySelector(".target").onchange = resetCopy;
  get("copyDevicePrompt").onclick = (event) =>
    copy(
      event.currentTarget,
      installPrompt(get("server").checked) +
        " Stop before pairing. Tell me how to open a private terminal here. Never request or handle my pairing code.",
    );
  return {
    start() {
      get("computer").checked = true;
      get("agentHelp").open = false;
    },
    issue(code, identities) {
      ticket = code;
      get("ticketShares").textContent = "Shares " + identities.join(", ") + ".";
      get("format").value = get("agentHelp").open ? "join" : "install";
      showCommand();
    },
    clear() {
      resetCopy();
      clearFallback();
      ticket = "";
      get("installJoin").textContent = "";
      get("ticketShares").textContent = "";
    },
  };
}

function copyControls() {
  const feedback = document.createElement("span");
  feedback.className = "visuallyHidden";
  feedback.setAttribute("role", "status");
  document.body.append(feedback);
  for (const button of document.querySelectorAll("button.copy")) {
    button.title = button.getAttribute("aria-label");
    button.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-copy" /></svg>';
  }
  let current;
  let timer;
  let sequence = 0;
  function reset() {
    sequence++;
    clearTimeout(timer);
    feedback.textContent = "";
    if (!current) return;
    current.classList.remove("copied");
    current.querySelector("use").setAttribute("href", "#i-copy");
    current = null;
  }
  async function write(button, text, fallback, success) {
    reset();
    const request = sequence;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      if (request === sequence) fallback();
      return;
    }
    if (request !== sequence) return;
    current = button;
    button.classList.add("copied");
    button.querySelector("use").setAttribute("href", "#i-check");
    feedback.textContent = "Copied";
    timer = setTimeout(reset, 1800);
    success?.();
  }
  return { reset, write };
}

"use strict";

// Pairing codes are base64url after the prefix. Anything else never reaches a shell command.
const PAIRING_CODE = /^sq-pair:[A-Za-z0-9_-]+$/;

function installCommand({ headless = false, agent = "auto", join } = {}) {
  const args = headless ? ["--headless"] : [];
  if (agent !== "auto") {
    if (!["codex", "claude", "cursor", "opencode", "none"].includes(agent)) throw Error("Unknown agent");
    args.push("--agent", agent);
  }
  if (join !== undefined) {
    if (!PAIRING_CODE.test(join)) throw Error("Invalid pairing code");
    args.push("--join", join);
  }
  const command = "curl -fsSL https://squishy.software/sq/install | bash";
  return args.length ? command + " -s -- " + args.join(" ") : command;
}

function joinCommand(code) {
  if (!PAIRING_CODE.test(code)) throw Error("Invalid pairing code");
  return "sq join " + code;
}

"use strict";

// Host names are matched at label boundaries, including their subdomains.
function sitePolicy(hosts, boundSites = []) {
  const normalize = (host) => host.toLowerCase().replace(/^\.|\.$/g, "");
  const excluded = [...new Set(hosts.map(normalize))].sort();
  const keys = boundSites.map((entry) => typeof entry === "string" ? entry : entry.siteKey);
  const bound = [...new Set(keys.map(normalize))].sort();
  const protectedHosts = [...excluded, ...bound];
  const within = (host, base) => host === base || host.endsWith("." + base);

  function reason(host) {
    const name = normalize(host);
    if (excluded.some((base) => within(name, base))) return "excluded";
    if (bound.some((base) => within(name, base))) return "bound";
    return null;
  }

  function blocksHost(host) {
    return reason(host) !== null;
  }

  function blocksUrl(url) {
    try {
      return blocksHost(new URL(url).hostname);
    } catch {
      return true;
    }
  }

  function overlapsExclusion(host) {
    const name = normalize(host);
    return protectedHosts.some((base) => within(name, base) || within(base, name));
  }

  function blocksSharedData(item) {
    if (!item?.domain || overlapsExclusion(item.domain)) return true;
    const top = item.partitionKey?.topLevelSite;
    if (!top) return false;
    // Chrome shares the top-level partition across the registrable site's subdomains.
    try {
      const url = new URL(top);
      return !url.hostname || overlapsExclusion(siteKeyForHost(url.hostname));
    } catch {
      return true;
    }
  }

  return { blocksHost, blocksUrl, blocksSharedData, hosts: excluded, bound, reason };
}

// Setup accepts host names only. Reject ambiguous input instead of silently
// ignoring part of the list when sync starts.
function exclusionHost(input) {
  if (typeof input !== "string" || !input || /[\s/\\@%?#]/.test(input)) throw Error("Invalid host.");
  const host = new URL("https://" + input).hostname.replace(/\.$/, "");
  if (input.startsWith("[") && input.endsWith("]") && host.includes(":")) return host;
  const labels = host.split(".");
  if (
    input.includes(":") ||
    host.length > 253 ||
    (labels.length === 1 && host !== "localhost") ||
    !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    suffixRules.has(host) ||
    (suffixRules.has("*." + labels.slice(1).join(".")) && !suffixRules.has("!" + host))
  ) throw Error("Invalid host.");
  return host;
}

function siteKeyForHost(host) {
  const name = host.toLowerCase().replace(/^\.|\.$/g, "");
  if (name.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(name)) return name;
  const labels = name.split(".");
  for (let i = 0; i < labels.length; i++) {
    const suffix = labels.slice(i).join(".");
    if (suffixRules.has("!" + suffix)) return suffix;
    if (suffixRules.has(suffix) || suffixRules.has("*." + labels.slice(i + 1).join(".")))
      return labels.slice(Math.max(0, i - 1)).join(".");
  }
  return labels.slice(-2).join(".");
}

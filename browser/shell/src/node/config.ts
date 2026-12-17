import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { env } from "node:process";

/**
 * The fields of the browser's shared `config.json` that the shell server reads. The launcher owns
 * the full schema; fields the shell does not use are left to it.
 */
export interface ShellConfig {
  readonly shellPort: number;
  readonly syncUrl?: string;
  readonly syncTokenFile?: string;
}

/** The config file shared with the native launcher, so both read the same path and env var. */
export function resolveConfigPath(): string {
  if (env.MALLEABLE_CONFIG !== undefined && env.MALLEABLE_CONFIG !== "") {
    return resolve(env.MALLEABLE_CONFIG);
  }

  const preferred = join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "malleable/config.json");
  const legacy = join(homedir(), ".malleable/config.json");

  return !existsSync(preferred) && existsSync(legacy) ? legacy : preferred;
}

function isPort(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 65535;
}

function isSyncUrl(value: unknown): value is string {
  if (value !== String(value) || !/^\w+:\/\/[!-~]+$/.test(value) || !URL.canParse(value)) {
    return false;
  }

  const url = new URL(value);

  return (
    ["http:", "https:", "ws:", "wss:"].includes(url.protocol) && url.username === "" && url.password === ""
  );
}

function isTokenFile(value: unknown): value is string {
  return value === String(value) && /\S/.test(value) && !/\0/.test(value);
}

function field<T>(data: object, key: string, valid: (value: unknown) => value is T): T | undefined {
  const value: unknown = Object.getOwnPropertyDescriptor(data, key)?.value;

  if (value === undefined) {
    return undefined;
  }

  if (!valid(value)) {
    throw new TypeError("Invalid config field: " + key);
  }

  return value;
}

export function loadConfig(path = resolveConfigPath()): ShellConfig {
  if (!existsSync(path)) {
    return { shellPort: 7535 };
  }

  const data: unknown = JSON.parse(readFileSync(path, "utf8"));

  if (data === null || typeof data !== "object" || Object.getPrototypeOf(data) !== Object.prototype) {
    throw new TypeError("Expected a config object");
  }

  const syncUrl = field(data, "syncUrl", isSyncUrl);
  const syncTokenFile = field(data, "syncTokenFile", isTokenFile);

  return {
    shellPort: field(data, "shellPort", isPort) ?? 7535,
    ...(syncUrl === undefined ? {} : { syncUrl }),
    ...(syncTokenFile === undefined ? {} : { syncTokenFile }),
  };
}

/**
 * Read the sync token named by `syncTokenFile`, relative to the config's directory. The file must be
 * a regular, non-symlinked file with mode 0600. Returns `undefined` when sync is not configured.
 */
export function readSyncToken(config: ShellConfig, path = resolveConfigPath()): string | undefined {
  const { syncTokenFile, syncUrl } = config;

  if (syncTokenFile === undefined || syncUrl === undefined) {
    return undefined;
  }

  const file = openSync(
    resolve(dirname(path), syncTokenFile),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );

  try {
    const stat = fstatSync(file);

    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) {
      throw new Error("syncTokenFile must be a regular file with mode 0600");
    }

    const token = /^([!-~]+)(?:\r?\n)?$/.exec(readFileSync(file, "utf8"))?.[1];

    if (token === undefined) {
      throw new Error("Invalid syncTokenFile contents");
    }

    return token;
  } finally {
    closeSync(file);
  }
}

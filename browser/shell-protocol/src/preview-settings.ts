import { Array, Clock, Order, String as Str } from "effect";
import { SecureRandom } from "effect/crypto";
import {
  ShellEvent,
  type AgentAccess,
  type HostingStatus,
  type Method,
  type Params,
  type Response,
  type Space,
  type SyncConflict,
  type UiSource,
  type Vault,
} from "./protocol.ts";

export interface PreviewSettings {
  readonly prefs?: unknown;
  readonly spaces?: readonly Space[];
  readonly access?: AgentAccess;
  readonly hosting?: HostingStatus;
  readonly ui?: UiSource;
  readonly vaults?: readonly Vault[];
  readonly conflicts?: readonly SyncConflict[];
}

type Client = AgentAccess["clients"][number];

const sortClients = Array.sortBy<readonly Client[]>(
  Order.mapInput(Order.Boolean, (client: Client) => client.revokedAt !== undefined),
  Order.mapInput(Order.Number, (client: Client) => -client.createdAt),
  Order.mapInput(Order.String, (client: Client) => client.id),
);

export function previewSettings(seed: PreviewSettings, emit: (event: ShellEvent) => void) {
  const now = () => Clock.Clock.defaultValue().currentTimeMillisUnsafe();
  let prefs: unknown = seed.prefs ?? null;
  const deletedSpaces = new Set<string>();
  const spaces = new Map(Array.map(seed.spaces ?? [], (space) => [space.id, space] as const));
  const colors = ["#4f46e5", "#0ea5e9", "#16a34a", "#d97706", "#db2777"];

  const vaults: Map<string, Vault> = new Map(
    Array.map(
      seed.vaults ?? [{ vaultId: "personal", name: "Personal", color: "#4f46e5" }],
      (vault): [string, Vault] => {
        const contextIds = vault.contextIds === undefined ? [] : [...vault.contextIds];

        return [vault.vaultId, { ...vault, contextIds }];
      },
    ),
  );

  const conflicts = new Map(
    Array.map(seed.conflicts ?? [], (conflict) => [conflict.conflictId, conflict] as const),
  );

  const defaults: HostingStatus = {
    enabled: false,
    running: false,
    crashes: 0,
    localBackendRunning: true,
    transportReady: true,
    connectedDevices: [],
    nodeId: "preview-node",
    irohOnline: true,
    localSites: { google: true, sites: [] },
  };

  let hosting: HostingStatus = seed.hosting === undefined ? defaults : { ...defaults, ...seed.hosting };

  hosting = {
    ...hosting,
    vaults: seed.hosting?.vaults ?? [...vaults.values()],
    pairingRevision: seed.hosting?.pairingRevision ?? SecureRandom.uuidV4Unsafe(),
  };

  const stock: UiSource = {
    mode: "bundled",
    url: "squishy-shell://app/",
    bundledAvailable: true,
    canRecoverStock: true,
  };

  let ui: UiSource = seed.ui ?? {
    ...stock,
    mode: "dev",
    url: globalThis.location?.origin ?? "http://localhost",
  };

  const clients = new Map(Array.map(seed.access?.clients ?? [], (client) => [client.id, client] as const));
  const pending = new Map(Array.map(seed.access?.pending ?? [], (item) => [item.requestId, item] as const));

  const updateSpaces = () => {
    emit(ShellEvent.cases.SpacesChanged.make({ spaces: [...spaces.values()] }));

    return { ok: true };
  };

  const updateHosting = (running: boolean, enabled = hosting.enabled) => {
    const next = {
      ...hosting,
      pairingRevision: SecureRandom.uuidV4Unsafe(),
      enabled,
      running,
      transportReady: running || hosting.localBackendRunning === true,
    };

    if (!running) {
      next.pairingActive = false;
      delete next.pairingCodeId;
    }

    hosting = running ? { ...next, lastStartedAt: now() } : { ...next, connectedDevices: [] };
    emit(ShellEvent.cases.HostingStatusChanged.make({ status: hosting }));

    return { ok: true };
  };

  const accessChanged = () => {
    emit(ShellEvent.cases.AgentAccessChanged.make({}));

    return { ok: true };
  };

  const addClient = (name: string, kind: "headless" | "interactive", vaultIds?: readonly string[]) => {
    const id = SecureRandom.uuidV4Unsafe();
    const createdAt = now();
    const scoped = vaultIds !== undefined && vaultIds.length > 0 ? [...vaultIds] : undefined;

    const client =
      scoped === undefined
        ? { id, name, kind, scope: "full" as const, createdAt }
        : { id, name, kind, scope: "full" as const, createdAt, vaultIds: scoped };

    clients.set(id, client);
    accessChanged();

    return { clientId: id, name, createdAt };
  };

  const syncHostingVaults = () => {
    hosting = { ...hosting, vaults: [...vaults.values()] };
    emit(ShellEvent.cases.HostingStatusChanged.make({ status: hosting }));
  };

  const vaultBindings = () =>
    Array.flatMap([...vaults.values()], (vault) =>
      Array.map(vault.contextIds ?? [], (contextId) => ({ contextId, vaultId: vault.vaultId })),
    );

  const nextVaultId = (name: string) => {
    const base =
      Str.replace(Str.replace(Str.toLowerCase(name), /[^a-z0-9]+/g, "-"), /^-+|-+$/g, "") || "vault";

    let id = base;

    for (let index = 2; vaults.has(id); index++) {
      id = base + "-" + index;
    }

    return id;
  };

  return {
    "shellStorage.loadPrefs": () => prefs,
    "shellStorage.savePrefs": ({ prefs: value }) => {
      prefs = value;
      const updatedAt = now();
      emit(ShellEvent.cases.ShellPrefsChanged.make({ prefs, updatedAt }));

      return { ok: true, updatedAt };
    },
    "spaces.list": () => ({ spaces: [...spaces.values()] }),
    "spaces.put": ({ seed, ...space }) => {
      if (seed === true && (spaces.has(space.id) || deletedSpaces.has(space.id))) {
        return { ok: true };
      }

      deletedSpaces.delete(space.id);
      spaces.set(space.id, { ...spaces.get(space.id), ...space });

      return updateSpaces();
    },
    "spaces.delete": ({ id }) => {
      deletedSpaces.add(id);

      return spaces.delete(id) ? updateSpaces() : { ok: false };
    },
    "shell.getUiSource": () => ui,
    "shell.setUiOverride": ({ dir }) => {
      ui =
        dir === null
          ? stock
          : { ...stock, mode: "override", overrideDir: dir, url: "squishy-shell://override/" };

      return { ok: true };
    },
    "shell.resetToStockUi": () => {
      ui = stock;

      return { ok: true };
    },
    "hosting.getStatus": () => hosting,
    "hosting.setEnabled": ({ enabled }) =>
      enabled && hosting.restoreRequired === true ? { ok: false } : updateHosting(enabled, enabled),
    "hosting.restore": ({ pairingRevision }) => {
      if (hosting.restoreRequired !== true || pairingRevision !== hosting.pairingRevision) {
        return { ok: false };
      }

      hosting = { ...hosting, restoreRequired: false };

      return updateHosting(true, true);
    },
    "hosting.stop": () => updateHosting(false),
    "hosting.setLocalSites": (change) => {
      hosting = {
        ...hosting,
        localSites: { ...(hosting.localSites ?? { google: false, sites: [] }), ...change },
      };
      emit(ShellEvent.cases.HostingStatusChanged.make({ status: hosting }));

      return { ok: true };
    },
    "hosting.pair": () => {
      const pairingCodeId = SecureRandom.uuidV4Unsafe();
      hosting = { ...hosting, pairingActive: true, pairingCodeId };
      emit(ShellEvent.cases.HostingStatusChanged.make({ status: hosting }));

      const code =
        "sq-pair:preview_" +
        Str.replaceAll(SecureRandom.uuidV4Unsafe(), "-", "") +
        Str.replaceAll(SecureRandom.uuidV4Unsafe(), "-", "");

      return { code, pairingCodeId };
    },
    "hosting.connect": () => {
      hosting = {
        ...hosting,
        remoteHost: "iroh",
        remoteOnline: true,
        remoteRejected: false,
        restoreRequired: false,
      };

      return updateHosting(false, false);
    },
    "hosting.disconnect": ({ pairingRevision }) => {
      if (hosting.remoteHost === undefined || pairingRevision !== hosting.pairingRevision) {
        return { ok: false };
      }

      const next = { ...hosting };
      delete next.remoteHost;
      delete next.remoteOnline;
      delete next.remoteRejected;
      delete next.repairRequired;
      hosting = { ...next, restoreRequired: true };

      return updateHosting(false, false);
    },
    "hosting.revoke": ({ deviceId, pairingRevision }) => {
      if (
        pairingRevision !== hosting.pairingRevision ||
        !Array.some(hosting.pairedDevices ?? [], (d) => d.deviceId === deviceId)
      ) {
        return { ok: false };
      }

      const next = { ...hosting };
      delete next.pairingCodeId;
      hosting = {
        ...next,
        pairingRevision: SecureRandom.uuidV4Unsafe(),
        pairingActive: false,
        pairedDevices: Array.filter(hosting.pairedDevices ?? [], (d) => d.deviceId !== deviceId),
        connectedDevices: Array.filter(hosting.connectedDevices, (d) => d.deviceId !== deviceId),
      };
      emit(ShellEvent.cases.HostingStatusChanged.make({ status: hosting }));

      return { ok: true };
    },
    "vaults.list": () => ({ vaults: [...vaults.values()], bindings: vaultBindings() }),
    "vaults.create": ({ name, color, vaultId, contextIds }) => {
      const id = vaultId ?? nextVaultId(name);

      if (vaults.has(id)) {
        throw new Error("Identity already exists");
      }

      const bound = contextIds === undefined ? [] : [...contextIds];

      for (const [existingId, vault] of vaults) {
        const remaining = Array.filter(vault.contextIds ?? [], (contextId) => !bound.includes(contextId));

        if (remaining.length !== (vault.contextIds?.length ?? 0)) {
          vaults.set(existingId, { ...vault, contextIds: remaining });
        }
      }

      const created: Vault = {
        vaultId: id,
        name,
        color: color ?? colors[vaults.size % colors.length] ?? "#4f46e5",
        createdAt: now(),
        contextIds: bound,
      };

      vaults.set(id, created);
      syncHostingVaults();

      return created;
    },
    "vaults.bindContext": ({ vaultId, contextId }) => {
      const target = vaults.get(vaultId);

      if (target === undefined) {
        return { ok: false };
      }

      for (const [existingId, vault] of vaults) {
        if (existingId !== vaultId && (vault.contextIds ?? []).includes(contextId)) {
          vaults.set(existingId, {
            ...vault,
            contextIds: Array.filter(vault.contextIds ?? [], (id) => id !== contextId),
          });
        }
      }

      if (!(target.contextIds ?? []).includes(contextId)) {
        const current = target.contextIds === undefined ? [] : [...target.contextIds];
        vaults.set(vaultId, { ...target, contextIds: [...current, contextId] });
      }

      syncHostingVaults();

      return { ok: true };
    },
    "conflicts.list": ({ vaultId }) => ({
      conflicts: Array.filter(
        [...conflicts.values()],
        (conflict) => vaultId === undefined || conflict.vaultId === vaultId,
      ),
    }),
    "conflicts.restore": ({ conflictId }) => (conflicts.delete(conflictId) ? { ok: true } : { ok: false }),
    "conflicts.dismiss": ({ conflictId }) => (conflicts.delete(conflictId) ? { ok: true } : { ok: false }),
    "agentAccess.listClients": ({ activeOnly, offset = 0 }) => {
      const time = now();

      const all = sortClients(
        Array.filter(
          [...clients.values()],
          (client) =>
            (activeOnly !== true || client.revokedAt === undefined) &&
            (client.expiresAt === undefined || client.expiresAt > time),
        ),
      );

      const page = Array.take(Array.drop(all, offset), 100);

      return {
        clients: page,
        pending: Array.filter(
          [...pending.values()],
          (entry) => entry.expiresAt === undefined || entry.expiresAt > time,
        ),
        offset,
        total: all.length,
        hasMore: offset + page.length < all.length,
      };
    },
    "agentAccess.approveRequest": ({ requestId }) => {
      const request = pending.get(requestId);

      if (request === undefined || (request.expiresAt !== undefined && request.expiresAt <= now())) {
        return { ok: false, clientId: "" };
      }

      pending.delete(requestId);

      return { ok: true, clientId: addClient(request.clientName, "interactive", request.vaultIds).clientId };
    },
    "agentAccess.denyRequest": ({ requestId }) =>
      pending.delete(requestId) ? accessChanged() : { ok: false },
    "agentAccess.createHeadlessToken": ({ name, vaultIds }) => {
      const scoped = vaultIds !== undefined && vaultIds.length > 0 ? [...vaultIds] : undefined;

      const issued = {
        ...addClient(name, "headless", scoped),
        token: "preview-" + SecureRandom.uuidV4Unsafe(),
      };

      return scoped === undefined ? issued : { ...issued, vaultIds: scoped };
    },
    "agentAccess.revokeClient": ({ clientId }) => {
      const client = clients.get(clientId);

      if (client === undefined || client.revokedAt !== undefined) {
        return { ok: false };
      }

      if (client.expiresAt === undefined) {
        clients.set(clientId, { ...client, revokedAt: now() });
      } else {
        clients.delete(clientId);
      }

      return accessChanged();
    },
  } satisfies { [K in Method]?: (params: Params<K>) => Response<K> };
}

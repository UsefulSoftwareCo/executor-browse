import {
  Array,
  Clock,
  Effect,
  Equal,
  Layer,
  Match,
  Option,
  Predicate,
  Stream,
  Redacted,
  Schema as S,
  String as Str,
} from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Subscription, UiSchema, type View } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { AlertDialog, Collapsible, Dialog } from "effect/ui/kit";
import { Shell } from "@squishy/shell";
import { noticeLayer, notices, notify, notifySuccess } from "./components/notices.ts";
import { defaultContextId, settingsPageTitle, spaceList, spaceOf } from "./tabs.ts";
import { WorkspaceSpace } from "./workspace.ts";
import { isMac } from "./shortcuts.ts";
import { pairingQr, readPairingImage, invalidTicket, readPairingTicket } from "./sync-pairing.ts";
import "./sync-pairing.css";
import "./agent-setup.css";
import { icon, spaceSymbol } from "./view.ts";

const ImageFile = S.instanceOf(File);

const Token = S.Redacted(S.String, { disallowJsonEncode: true });

const Issued = S.NullOr(S.Struct({ token: Token, clientId: S.String }));

const Pairing = S.Struct({ code: Token, pairingCodeId: S.String });

const PendingPair = S.NullOr(Pairing);

const Confirmation = S.Union([
  S.Struct({
    action: S.Literal("revoke"),
    target: S.String,
    address: S.String,
    pairingRevision: S.optional(S.String),
  }),
  S.Struct({ action: S.Literal("disconnect"), target: S.String, pairingRevision: S.optional(S.String) }),
  S.Struct({
    action: S.Literal("restore"),
    target: S.Literal("hosting"),
    pairingRevision: S.optional(S.String),
    devices: Shell.HostingStatus.fields.pairedDevices,
  }),
]);

const PendingConfirmation = S.NullOr(Confirmation);

const emptyConnection = { connecting: false, connectError: "", code: Redacted.make("") };

const clientPageSize = 100;

const SetupCopy = S.Literals(["MCP URL", "Agent prompt", "MCP arguments", "CLI prompt", "Sync prompt"]);

const copyKind = S.Union([SetupCopy, S.Literals(["Token", "Pairing code", "Device ID"])]);

const Row = S.Literals(["cli", "access"]);

const SetupState = S.Struct({
  copied: S.NullOr(copyKind),
  promptCopied: S.Boolean,
  checked: S.Boolean,
  manual: S.NullOr(SetupCopy),
  cli: S.Boolean,
  access: S.Boolean,
});

const Section = S.Literals(["home", "agents", "sync", "identities", "advanced"]);
const sectionRef = (section: typeof Section.Type) => Html.ref("settings-" + section, "button");

const settingsTitle = Html.ref("settings-title", "h2");
const firstReview = Html.ref("first-review", "button");
const focusTitle = () => HtmlCommand.focus(settingsTitle, () => Component.noop);

const Msg = UiSchema.TaggedEnum({
  Navigate: { section: Section, reopen: S.optionalKey(S.Boolean) },
  Close: {},
  Import: {},
  ShowSetup: { shown: S.Boolean },
  Review: { requestId: S.String },
  CloseReview: {},
  FocusRequests: {},
  RefreshAccess: {},
  CheckRequests: {},
  CheckCompanion: {},
  ClientsPage: { offset: S.Natural },
  HostingChanged: { status: Shell.HostingStatus },
  VaultName: { value: S.String },
  CreateVault: {},
  VaultCreated: {},
  BindContext: { vaultId: S.String, contextId: S.String, instanceId: S.optionalKey(S.String) },
  TogglePairVault: { vaultId: S.String },
  ToggleTokenVault: { vaultId: S.String },
  SetTokenScope: { vaultIds: S.NullOr(S.Array(S.String)) },
  RestoreConflict: { conflictId: S.String },
  DismissConflict: { conflictId: S.String },
  Approve: { requestId: S.String },
  Deny: { requestId: S.String },
  Revoke: { clientId: S.String },
  Name: { value: S.String },
  Generate: {},
  Created: { token: Token, clientId: S.String },
  Copy: {},
  CopySetup: { kind: SetupCopy, value: S.String },
  Expand: { row: Row, open: S.Boolean },
  CopyPair: {},
  Copied: { kind: copyKind },
  CopyFailed: { reason: S.String, kind: copyKind },
  ClearCopyFeedback: {},
  Forget: {},
  Enable: { enabled: S.Boolean },
  Stop: {},
  LocalSite: { value: S.String },
  KeepGoogle: { keep: S.Boolean },
  KeepSite: {},
  SyncSite: { site: S.String },
  StopOptions: { open: S.Boolean },
  CopyDeviceId: { id: S.String },
  Setup: { open: S.Boolean },
  Scan: { file: ImageFile },
  Scanned: { code: Token },
  Code: { value: Token },
  Connect: {},
  Pair: {},
  VerifyPair: { details: Pairing },
  Pairing: { details: Pairing },
  HideCode: { pairingCodeId: S.String },
  ShowConfirmation: { confirmation: Confirmation, open: S.Boolean },
  Confirm: { confirmation: Confirmation },
  CheckedConfirmation: { confirmation: Confirmation, status: Shell.HostingStatus },
  Connected: {},
  ConnectionFailed: { reason: S.String },
  Directory: { value: S.String },
  Apply: {},
  Recover: {},
  Finished: { notice: S.NullOr(S.String) },
  Failed: { reason: S.String },
});

const Events = UiSchema.TaggedEnum({ Closed: {}, Import: {}, ShowSetup: { shown: S.Boolean } });

export const refreshAccess = Command.make("shell/RefreshAccess", {}, () => Shell.ListClients.invalidate());

// The host prunes expired requests on read. Refresh the badge and any open
// confirmation even when the client has closed its connection page.
export function refreshOnExpiry<M>(access: AsyncResult.AsyncResult<Shell.AgentAccess, string>, message: M) {
  if (!AsyncResult.isSuccess(access)) {
    return undefined;
  }

  let expiry = Infinity;

  for (const item of [...access.value.pending, ...access.value.clients]) {
    if (item.expiresAt !== undefined && !("revokedAt" in item)) {
      expiry = Math.min(expiry, item.expiresAt);
    }
  }

  return expiry === Infinity
    ? undefined
    : Subscription.make("shell/agent-expiry", expiry, (deadline) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => Effect.sleep(Math.max(0, deadline - now))),
          Effect.as(message),
          Stream.fromEffect,
        ),
      );
}

class SyncHosting extends Command.Service<SyncHosting>()("shell/SyncHosting", {
  args: { status: Shell.HostingStatus },
  success: Shell.HostingStatus,
  error: S.Never,
  invalidates: () => [Shell.GetHostingStatus],
  writes: (status) => [Shell.GetHostingStatus.set({}, status)],
}) {
  static readonly layer = this.toLayer(({ status }) => Effect.succeed(status));
}

const copy = Command.make("shell/Copy", { args: { value: Token, kind: copyKind } }, ({ value, kind }) =>
  Effect.tryPromise({
    try: () => navigator.clipboard.writeText(Redacted.value(value)),
    catch: () => "Select the text and copy it manually.",
  }).pipe(
    Effect.match({
      onSuccess: () => Msg.Copied({ kind }),
      onFailure: (reason) => Msg.CopyFailed({ reason, kind }),
    }),
  ),
);

const checkCompanion = Command.make("shell/CheckCompanion", {}, () =>
  Effect.all(
    [Shell.GetHostingStatus.invalidate(), Shell.ListClients.invalidate(), Shell.ListVaults.invalidate()],
    {
      concurrency: 3,
      discard: true,
    },
  ),
);

const clearCopyFeedback = Command.make("shell/ClearCopyFeedback", { mode: "switch" }, () =>
  Effect.sleep("2 seconds").pipe(Effect.as(Msg.ClearCopyFeedback())),
);

const pairingChanged = "Pairing changed. Review the latest devices and try again.";

const maxSetupMessage = 256;

// Show the real cause without the bridge's `method failed: Error:` prefix. Fall
// back only when the failure carries no message at all.
function setupMessage(cause: unknown, fallback: string) {
  const raw = Predicate.isError(cause) ? cause.message : S.is(S.String)(cause) ? cause : "";

  const message = Str.trim(Str.replace(raw, /^[A-Za-z]+\.[A-Za-z]+ failed: (?:Error(?::\s*|$))?/, ""));

  if (message === "") {
    return fallback;
  }

  return message.length > maxSetupMessage ? Str.slice(message, 0, maxSetupMessage - 1) + "…" : message;
}

const scan = Command.make("shell/ScanPairing", { args: { file: ImageFile }, mode: "switch" }, ({ file }) =>
  readPairingImage(file).pipe(
    Effect.match({
      onSuccess: (ticket) => Msg.Scanned({ code: Redacted.make(ticket) }),
      onFailure: (reason) => Msg.ConnectionFailed({ reason }),
    }),
  ),
);

const pair = Command.make(
  "shell/Pair",
  { args: { vaultIds: S.Array(S.String).pipe(S.optionalKey) } },
  ({ vaultIds }) =>
    Effect.tryPromise({
      try: () => Shell.invoke("hosting.pair", vaultIds === undefined ? {} : { vaultIds }),
      catch: (cause) => setupMessage(cause, "Couldn’t create a pairing code. Check that sync is on."),
    }).pipe(
      Effect.match({
        onSuccess: ({ code, pairingCodeId }) =>
          Msg.VerifyPair({ details: { code: Redacted.make(code), pairingCodeId } }),
        onFailure: (reason) => Msg.Failed({ reason }),
      }),
    ),
);

// The reply and the hosting events travel separately. Verify after issuance,
// and discard this reply if another event retires it during that read.
const verifyPair = Command.make("shell/VerifyPair", { args: Pairing.fields }, (details) =>
  Effect.tryPromise({
    try: () => Shell.invoke("hosting.getStatus", {}),
    catch: () => "Couldn’t verify the code. Check sync and create another one.",
  }).pipe(
    Effect.match({
      onSuccess: (status) =>
        activeCode(status) === details.pairingCodeId
          ? Msg.Pairing({ details })
          : Msg.Failed({ reason: "This code is no longer active. Create another one to pair a device." }),
      onFailure: (reason) => Msg.Failed({ reason }),
    }),
  ),
);

const checkConfirmation = Command.make(
  "shell/CheckConfirmation",
  { args: { confirmation: Confirmation } },
  ({ confirmation }) =>
    Effect.tryPromise({
      try: () => Shell.invoke("hosting.getStatus", {}),
      catch: () => "Couldn’t check the current pairing. Try again.",
    }).pipe(
      Effect.match({
        onSuccess: (status) => Msg.CheckedConfirmation({ confirmation, status }),
        onFailure: (reason) => Msg.Failed({ reason }),
      }),
    ),
);

export const refreshHosting = Command.make("shell/RefreshHosting", {}, () =>
  Shell.GetHostingStatus.invalidate(),
);

const connect = Command.make("shell/Connect", { args: { code: Token } }, ({ code }) =>
  Effect.tryPromise({
    try: () => Shell.invoke("hosting.connect", { code: Redacted.value(code) }),
    // Never echo the single-use secret back into the page.
    catch: (cause) =>
      Str.replaceAll(
        setupMessage(cause, "Open Executor Browse on the other device and create a new code."),
        Redacted.value(code),
        "[pairing ticket]",
      ),
  }).pipe(
    // A host that is still starting can accept the code before its first
    // health check succeeds. The saved remote host supersedes the form.
    Effect.ensuring(Shell.GetHostingStatus.invalidate()),
    Effect.match({
      onSuccess: ({ ok }) =>
        ok ? Msg.Connected() : Msg.ConnectionFailed({ reason: "Connection declined." }),
      onFailure: (reason) => Msg.ConnectionFailed({ reason }),
    }),
  ),
);

const finish = <R>(
  command: Command.Unmatched<{ readonly ok: boolean }, string, R, "Effect">,
  notice: string | null,
) =>
  command.pipe(
    Command.match({
      onSuccess: ({ ok }) =>
        ok
          ? Msg.Finished({ notice })
          : Msg.Failed({
              reason: "The browser declined this change. Check the current settings and try again.",
            }),
      onFailure: (cause) =>
        Msg.Failed({
          reason: setupMessage(
            cause,
            "Couldn’t save this change. Check that the browser service is available.",
          ),
        }),
    }),
  );

const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

const modes = { bundled: "Stock Signed UI", override: "Custom Local Build", dev: "Dev Preview" };

type H = Html.H<typeof Msg.Type>;

const warning = "Check the agent and request ID. Only approve a request you started.";

function shortId(id: string) {
  return id.length > 14 ? Str.slice(id, 0, 8) + "…" + Str.slice(id, -4) : id;
}

function toggleVaultSelection(allIds: readonly string[], selected: readonly string[], vaultId: string) {
  const effective = selected.length === 0 ? allIds : selected;

  return Array.contains(effective, vaultId)
    ? Array.filter(effective, (id) => id !== vaultId)
    : [...effective, vaultId];
}

function vaultSelection(
  h: H,
  title: string,
  vaults: readonly Shell.Vault[],
  selected: readonly string[],
  busy: boolean,
  labelPrefix: string,
  toggle: (vaultId: string) => typeof Msg.Type,
) {
  if (vaults.length === 0) {
    return undefined;
  }

  return h.div.class("vault-choices").children(
    h.small(title),
    ...Array.map(vaults, (vault) =>
      h.label
        .key(vault.vaultId)
        .class("vault-choice")
        .children(
          h.input
            .attr("type", "checkbox")
            .attr("aria-label", labelPrefix + " " + vault.name)
            .checked(Array.contains(selected, vault.vaultId))
            .disabled(busy || (selected.length === 1 && selected[0] === vault.vaultId))
            .on("change", () => toggle(vault.vaultId)),
          spaceSymbol(h, "lucide:check"),
          icon(h, "plus"),
          h.span(vault.name),
        ),
    ),
  );
}

function identities(
  h: H,
  vaults: readonly Shell.Vault[],
  spaces: readonly WorkspaceSpace[],
  busy: boolean,
  vaultName: string,
  bindings?: readonly Shell.ContextBinding[],
) {
  const detached =
    bindings !== undefined && !Array.some(bindings, (binding) => binding.contextId === defaultContextId);
  const choices = detached ? spaceList([], spaces) : spaces;
  return h.section
    .key("identities")
    .class("vaults")
    .children(
      h.div.children(
        h.h3(spaceSymbol(h, "lucide:users"), "Identities"),
        h.small(
          detached
            ? "The Default Space is not syncing. Choose Add Space to share its current sign-ins, site data and bookmarks with an identity."
            : "Each identity keeps its sign-ins and site data separate. Choose which Spaces use it.",
        ),
      ),
      Array.length(vaults) === 0 && h.small("No identities yet."),
      ...Array.map(vaults, (vault) => {
        const bound =
          bindings === undefined
            ? (vault.contextIds ?? [])
            : Array.map(
                Array.filter(bindings, (binding) => binding.vaultId === vault.vaultId),
                (binding) => binding.contextId,
              );

        const labels = Array.map(bound, (id) => spaceOf(id, spaces).label);
        const available = Array.filter(choices, (space) => !Array.contains(bound, space.id));

        return h.div
          .key(vault.vaultId)
          .class("settings-row", "vault-row")
          .children(
            h.div
              .class("identity-spaces")
              .attr("aria-label", "Spaces for " + vault.name)
              .children(
                h.b.children(h.span.class("vault-swatch").style({ background: vault.color }), vault.name),
                labels.length === 0 && h.small("No Spaces"),
                Array.map(labels, (label) => h.span.class("space-pill").children(label)),
              ),
            available.length > 0 &&
              h.label.class("space-select").children(
                icon(h, "plus"),
                "Add Space",
                icon(h, "down"),
                h.select
                  .attr("aria-label", "Add Space to " + vault.name)
                  .disabled(busy)
                  .value("")
                  .on("change", ({ value }) =>
                    Msg.BindContext({
                      vaultId: vault.vaultId,
                      contextId: value,
                      ...(vault.instanceId && { instanceId: vault.instanceId }),
                    }),
                  )
                  .children(
                    h.option.attr("value", "").disabled(true).children("Add Space"),
                    Array.map(available, (space) =>
                      h.option.key(space.id).attr("value", space.id).children(space.label),
                    ),
                  ),
              ),
          );
      }),
      h.div.class("settings-form").children(
        h.input
          .attr("aria-label", "New identity name")
          .attr("placeholder", "New identity name")
          .attr("maxlength", "64")
          .attr("autocomplete", "off")
          .value(vaultName)
          .disabled(busy)
          .on("input", ({ value }) => Msg.VaultName({ value })),
        h.button
          .disabled(busy || Str.trim(vaultName) === "")
          .on("click", Msg.CreateVault())
          .children("Add identity"),
      ),
    );
}

function conflictsSection(h: H, conflicts: readonly Shell.SyncConflict[], busy: boolean) {
  if (conflicts.length === 0) {
    return undefined;
  }

  return h.div.class("sync-conflicts").children(
    h.b("Sync conflicts"),
    h.small(
      "Two devices changed the same sign-in while offline. Restore the saved version or dismiss it to keep the current one.",
    ),
    ...Array.map(conflicts, (conflict) => {
      const detectedAt = conflict.detectedAt ?? conflict.createdAt;

      return h.div
        .key(conflict.conflictId)
        .class("settings-row", "conflict")
        .children(
          h.div.children(
            h.b.children(h.code(conflict.siteKey)),
            h.small(
              "Identity ",
              h.code(conflict.vaultId),
              " · Active version ",
              String(conflict.winnerEpoch),
              " · Saved version ",
              String(conflict.loserEpoch),
              detectedAt === undefined ? "" : " · " + dates.format(detectedAt),
            ),
          ),
          h.div.class("actions").children(
            h.button
              .disabled(busy)
              .attr("aria-label", "Dismiss conflict for " + conflict.siteKey)
              .on("click", Msg.DismissConflict({ conflictId: conflict.conflictId }))
              .children("Dismiss"),
            h.button
              .class("primary")
              .disabled(busy)
              .attr("aria-label", "Restore conflict for " + conflict.siteKey)
              .on("click", Msg.RestoreConflict({ conflictId: conflict.conflictId }))
              .children("Restore"),
          ),
        );
    }),
  );
}

function pendingRequest(access: AsyncResult.AsyncResult<Shell.AgentAccess, string>, requestId: string) {
  return AsyncResult.isSuccess(access)
    ? Option.getOrUndefined(Array.findFirst(access.value.pending, (entry) => entry.requestId === requestId))
    : undefined;
}

function identityScope(
  h: H,
  ids: readonly string[] | undefined,
  vaults: readonly Shell.Vault[],
  request: boolean,
) {
  if ((ids === undefined && !request) || (ids?.length === 1 && ids[0] === "*")) {
    return h.small
      .class("scope-warning")
      .children(
        h.b("All current and future Identities"),
        request
          ? ". Admin access lets this client create and delete Identities and change the default. For less access, deny and ask for a limited request."
          : " · Admin access",
      );
  }

  if (
    ids === undefined ||
    ids.length === 0 ||
    !Array.every(ids, (id) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id))
  ) {
    return h.small
      .class("scope-warning")
      .children(
        h.b("Identity scope unknown"),
        request
          ? ". Full browser access is possible. Deny and ask for a new request with a specific Identity."
          : ". Revoke access if you’re unsure.",
      );
  }

  return [
    request && h.small(h.b(ids.length === 1 ? "Only this Identity" : "Only these Identities")),
    ...Array.map(ids, (id) => {
      const vault = vaults.find((item) => item.vaultId === id);
      return vault === undefined
        ? h.small("Identity ID · ", h.code(id))
        : h.small(h.bdi(vault.name), " (", h.code(id), ")");
    }),
  ];
}

function reviewButton(h: H, request: Shell.AgentAccess["pending"][number], busy: boolean, first: boolean) {
  const button = first ? h.button.ref(firstReview) : h.button;
  return button
    .class("primary")
    .attr("aria-haspopup", "dialog")
    .attr("aria-label", "Review request from " + request.clientName + " · " + request.requestId)
    .disabled(busy)
    .on("click", Msg.Review({ requestId: request.requestId }))
    .children("Review request");
}

function requestRow(
  h: H,
  request: Shell.AgentAccess["pending"][number],
  vaults: readonly Shell.Vault[],
  busy: boolean,
  review: boolean,
  first = false,
) {
  const { requestId, clientName, redirectUri, vaultIds } = request;
  return h.div
    .key(requestId)
    .class("settings-row", "request")
    .children(
      h.div.children(
        h.b.children(h.bdi(clientName)),
        identityScope(h, vaultIds, vaults, true),
        h.small("Request ", h.code(requestId)),
        redirectUri !== undefined &&
          h.details.class("callback").children(h.summary("Callback address"), h.code(redirectUri)),
        review && h.p("This agent can read and control tabs and use signed-in accounts."),
        review && h.small("Access lasts until you revoke it in Settings → Agents → Manage."),
      ),
      !review
        ? reviewButton(h, request, busy, first)
        : h.div
            .class("actions")
            .children(
              h.button.disabled(busy).on("click", Msg.Deny({ requestId })).children("Deny"),
              h.button
                .class("primary")
                .disabled(busy)
                .on("click", Msg.Approve({ requestId }))
                .children("Approve"),
            ),
    );
}

function reviewPrompt(
  h: H,
  review: string,
  access: AsyncResult.AsyncResult<Shell.AgentAccess, string>,
  vaults: readonly Shell.Vault[],
  m: { readonly busy: boolean; readonly error: string },
  external: boolean,
) {
  const close = () => (external ? Msg.Close() : Msg.CloseReview());
  const request = pendingRequest(access, review);

  return Dialog(h, {
    key: review,
    props: { open: true, topLayer: !external, finalFocus: true },
    onEmit: { RequestedClose: close, RequestedOpen: () => undefined, Settled: () => undefined },
    view: (dialog) => {
      const content = dialog.portal(h.div)?.children(
        dialog.viewport(h.div.class("dialog-layer")).children(
          dialog
            .popup(h.div.class("glass", "dialog", "consent"))
            .attr("aria-label", "Agent access request")
            .children(
              h.header
                .class("settings-row")
                .children(
                  h.h2.children(h.img.attr("src", "/mark.svg").attr("alt", ""), "Connect to Executor Browse?"),
                  dialog
                    .initialFocus(h.button)
                    .class("icon")
                    .attr("aria-label", "Close request")
                    .on("click", close())
                    .children(icon(h, "close")),
                ),
              request === undefined
                ? h.p(
                    access.waiting
                      ? "Checking request…"
                      : AsyncResult.isFailure(access)
                        ? "Couldn’t check this request. Try again in Settings → Agents."
                        : "This request is no longer available. Check Settings → Agents.",
                  )
                : [h.p(warning), requestRow(h, request, vaults, m.busy, true)],
              m.error !== "" && h.p.attr("role", "alert").children(m.error),
            ),
        ),
      );

      return external
        ? Shell.overlay(h, { open: true })
            .class("consent-layer")
            .on("overlay-dismiss", close)
            .children(content)
        : h.div.children(content);
    },
  });
}

function agents(h: H, access: Shell.AgentAccess, busy: boolean, vaults: readonly Shell.Vault[]) {
  const clients = Array.filter(access.clients, (client) => client.revokedAt === undefined);
  const offset = access.offset ?? 0;
  const end = offset + clients.length;

  return [
    clients.length > 0 &&
      h.div
        .key("clients-" + offset)
        .class("agent-clients")
        .children(
          Array.map(clients, ({ id, name, kind, createdAt, lastUsedAt, expiresAt, vaultIds }) =>
            h.div
              .key(id)
              .class("settings-row", "client")
              .children(
                h.div.children(
                  h.b.children(h.bdi(name)),
                  h.span.class("settings-tag").children(Str.capitalize(kind)),
                  identityScope(h, vaultIds, vaults, false),
                  h.small(
                    expiresAt !== undefined
                      ? "Waiting for sign-in · Expires " + dates.format(expiresAt)
                      : "Created " +
                          dates.format(createdAt) +
                          " · Last used " +
                          (lastUsedAt === undefined ? "never" : dates.format(lastUsedAt)),
                  ),
                ),
                h.button
                  .class("revoke")
                  .attr("aria-label", "Revoke " + name)
                  .disabled(busy)
                  .on("click", Msg.Revoke({ clientId: id }))
                  .children("Revoke"),
              ),
          ),
        ),
    (offset > 0 || access.hasMore === true) &&
      clients.length > 0 &&
      h.nav
        .class("settings-row")
        .attr("aria-label", "Approved clients")
        .children(
          h.button
            .attr("aria-label", "Previous clients")
            .disabled(busy || offset === 0)
            .on("click", Msg.ClientsPage({ offset: Math.max(0, offset - clientPageSize) }))
            .children("Previous"),
          h.small
            .attr("aria-live", "polite")
            .children(
              (clients.length === 1 ? String(end) : offset + 1 + "–" + end) + " of " + (access.total ?? end),
            ),
          h.button
            .attr("aria-label", "Next clients")
            .disabled(busy || access.hasMore !== true)
            .on("click", Msg.ClientsPage({ offset: end }))
            .children("Next"),
        ),
  ];
}

type Setup = typeof SetupState.Type;

const device = isMac ? "this Mac" : "this computer";

const desktopPort = 7520;

function localUrl(mcpPort: number) {
  return `http://127.0.0.1:${mcpPort}/mcp`;
}

function copyButton(h: H, setup: Setup, kind: typeof SetupCopy.Type, value: string) {
  return copyIcon(h, setup, kind, Msg.CopySetup({ kind, value }));
}

function copyIcon(h: H, setup: Setup, kind: typeof copyKind.Type, action: typeof Msg.Type) {
  const done = setup.copied === kind;

  const name = kind === "Token" ? "token" : kind === "Pairing code" ? "pairing code" : kind;
  const label = done ? kind + " copied" : "Copy " + name;

  return h.button
    .class("setup-copy", kind === "Agent prompt" && "primary", done && "copied")
    .attr("title", label)
    .attr("aria-label", label)
    .attr("aria-live", "polite")
    .on("click", action)
    .children(
      spaceSymbol(h, done ? "lucide:check" : "lucide:copy"),
      kind === "Agent prompt" && "Copy agent prompt",
    );
}

const mcpName = "executor-browse";

function agentPrompt(port: number, stdioPath?: string) {
  const url = localUrl(port);
  const transport =
    stdioPath === undefined
      ? "HTTP at that URL"
      : `stdio with the absolute path to the bundled ${stdioPath} and arguments mcp --port ${port}`;
  const access =
    stdioPath === undefined
      ? `If my client supports Executor Browse access requests, request only that Identity. Have me choose Review request and verify the client, request ID and Identity. Stop if the scope is unclear or broader than requested. For a matching request, wait for me to approve. Stop if I decline.`
      : "Only launch sq with a scoped SQ_TOKEN from my client’s secret manager.";
  const credential = stdioPath === undefined ? "HTTP bearer token" : "SQ_TOKEN";

  return `Connect to Executor Browse on ${device}. Ask which Identity I want to use. Confirm Settings → Agents shows Ready on this device. Use ${url}. If unavailable, help me reopen Executor Browse and choose Check again. Don’t start another service.
Reuse an existing MCP entry for this server under any name. Match by URL or bundled sq command and port. If none exists, add a new entry named “${mcpName}” using ${transport}. Don’t overwrite an unrelated entry.
${access}
If this client needs a token or gets a 401 without a pending request, don’t wait for a dialog. Guide me to Settings → Agents → Manage. I’ll name the agent, select only the approved Identity, then choose Create token. I’ll save it privately as the ${credential} in my client’s secret manager. Never ask for secrets in chat, read the control token or log credentials. Stop if secure setup is unsupported.
Reload MCP and list the available tools. Use the approved Identity and target “native” throughout. Open https://example.com/ in a new tab with browser_open_tab, omitting tabId. If no new tabId is returned, stop without guessing. Use browser_snapshot on that ID to verify the title “Example Domain” and the example.com host. Close only that tab with browser_close_tab even if verification fails. Report the browser, title and whether the tab closed. Never claim success just because the server was saved.`;
}

function setupCopyRow(
  h: H,
  setup: Setup,
  title: string,
  detail: string,
  kind: typeof SetupCopy.Type,
  value: string,
) {
  return h.div
    .class("setup-row")
    .children(
      h.div
        .class("settings-row")
        .children(
          h.div.children(h.b(title), h.small(kind === "MCP URL" ? h.code(detail) : detail)),
          copyButton(h, setup, kind, value),
        ),
      setup.manual === kind && kind !== "MCP URL" && h.p.class("setup-detail").children(value),
    );
}

function agentSetup(
  h: H,
  setup: Setup,
  port: number,
  access: Shell.AgentAccess,
  busy: boolean,
  waiting: boolean,
) {
  const url = localUrl(port);
  const [request] = access.pending;
  const clients = access.clients.filter((client) => client.revokedAt === undefined);
  const signingIn = clients.some((client) => client.expiresAt !== undefined);
  const title = signingIn
    ? "Finish signing in"
    : setup.promptCopied && !setup.checked
      ? "Paste it into your agent"
      : clients.length > 0
        ? "Connect another agent"
        : "Connect an agent";
  const detail = signingIn
    ? "Return to your agent to finish connecting."
    : setup.checked
      ? "No pending requests. If asked for a token, choose Manage."
      : setup.promptCopied
        ? "Choose Review request when it appears."
        : `Paste the prompt into your agent on ${device}.`;

  const check = h.button
    .disabled(waiting || busy)
    .on("click", Msg.CheckRequests())
    .children("Check requests");

  return [
    h.div.class("setup-row", "agent-task").children(
      h.div.class("settings-row").children(
        request === undefined
          ? [
              h.div.children(
                h.b(title),
                h.small.attr("role", "status").children(waiting ? "Checking requests…" : detail),
              ),
              signingIn ? check : copyButton(h, setup, "Agent prompt", agentPrompt(port)),
            ]
          : [
              h.div.children(
                h.b.attr("role", "status").children("Request pending"),
                h.small
                  .class("request-name")
                  .attr("title", request.clientName)
                  .children(h.bdi(request.clientName), " · ", h.code(shortId(request.requestId))),
              ),
              reviewButton(h, request, busy, true),
            ],
      ),
      setup.manual === "Agent prompt" && h.p.class("setup-detail").children(agentPrompt(port)),
    ),
    h.div
      .class("agent-repair")
      .children(
        h.details
          .class("agent-help")
          .children(
            h.summary("Set up manually"),
            h.small(`Reuse any existing MCP entry for this server. For a new entry, use “${mcpName}”.`),
            h.small(
              "For a 401 error, choose Manage and create a token for one Identity. Save it in your client’s secret manager. Never paste it into chat.",
            ),
            setupCopyRow(h, setup, "MCP server URL", url, "MCP URL", url),
            h.small(
              "Reload MCP. Ask your agent to open example.com, check the title “Example Domain” and close its test tab.",
            ),
            setupRow(h, setup, "cli", "Use the bundled sq with a stdio MCP client.", [
              commandLine(h, port, setup),
            ]),
          ),
        (!signingIn || request !== undefined) && check,
      ),
  ];
}

function setupRow(
  h: H,
  setup: Setup,
  row: typeof Row.Type,
  description: string,
  body: View.Children<typeof Msg.Type, never>,
) {
  const [title, action] = {
    cli: ["Command line", "Set up sq"],
    access: ["Agent access", "Manage"],
  }[row];

  return Collapsible(h, {
    key: row,
    props: { open: setup[row] },
    onEmit: { Toggled: ({ open }) => Msg.Expand({ row, open }), Settled: () => undefined },
    view: (panel) =>
      panel
        .root(h.div.class("setup-row"))
        .children(
          h.div
            .class("settings-row")
            .children(
              h.div.children(h.b(title), h.small(description)),
              panel
                .trigger(h.button.class("setup-expand"))
                .children(action, icon(h, panel.open ? "up" : "down")),
            ),
          panel.panel(h.div.class("setup-body"))?.children(body),
        ),
  });
}

function accessSummary(access: Shell.AgentAccess) {
  const count =
    access.total ?? Array.filter(access.clients, (client) => client.revokedAt === undefined).length;

  if (count === 0) return "No approved clients";
  if (count === 1) {
    const client = access.clients.find((item) => item.revokedAt === undefined);
    if (client?.expiresAt !== undefined) return "Waiting for sign-in";
    return client?.lastUsedAt !== undefined ? "Agent authenticated" : "Access granted";
  }
  return count + " clients";
}

function commandLine(h: H, port: number, setup: Setup) {
  const executable = Str.startsWith(globalThis.navigator?.platform ?? "", "Win") ? "sq.exe" : "sq";
  const path = isMac
    ? "Contents/Helpers/sq in Executor Browse.app"
    : executable + " in the Executor Browse install folder";
  const args = JSON.stringify(["mcp", "--port", String(port)]);
  const prompt = agentPrompt(port, path);

  return h.div
    .class("agent-cli")
    .children(
      h.div
        .class("settings-row")
        .children(h.b("Command line (sq)"), copyButton(h, setup, "CLI prompt", prompt)),
      setup.manual === "CLI prompt" && h.p.class("setup-detail").children(prompt),
      h.small.children(
        "For a stdio MCP client, use the full path to ",
        h.code(path),
        ". Before launch, set ",
        h.code("SQ_TOKEN"),
        " to a scoped token from Manage in the client’s secret manager. Without it, sq may use the local control token.",
      ),
      h.div
        .class("settings-row")
        .children(
          h.div.children(h.b("MCP arguments"), h.small(h.code(args))),
          copyButton(h, setup, "MCP arguments", args),
        ),
    );
}

function availableVaults(
  vaults: AsyncResult.AsyncResult<{ readonly vaults: readonly Shell.Vault[] }, string>,
  host: AsyncResult.AsyncResult<Shell.HostingStatus, string>,
) {
  if (AsyncResult.isSuccess(vaults)) return vaults.value.vaults;
  return AsyncResult.isSuccess(host) ? (host.value.vaults ?? []) : [];
}

function initialTokenScope(vaults: readonly Shell.Vault[]) {
  return vaults.length === 1 ? [vaults[0].vaultId] : [];
}

function validTokenScope(vaults: readonly Shell.Vault[], ids: readonly string[] | null) {
  if (vaults.length === 0) return false;
  return (
    ids === null || (ids.length > 0 && Array.every(ids, (id) => Array.some(vaults, (v) => v.vaultId === id)))
  );
}

function tokenForm(
  h: H,
  setup: Setup,
  issued: typeof Issued.Type,
  name: string,
  vaults: readonly Shell.Vault[],
  selected: readonly string[] | null,
  busy: boolean,
) {
  if (issued !== null) {
    return h.div
      .class("token-reveal")
      .children(
        h.b("Save this token now. It won’t be shown again."),
        h.small("Save it in your client’s secret manager, then reload MCP. Never paste it into chat."),
        h.code(Redacted.value(issued.token)),
        h.div
          .class("actions")
          .children(
            copyIcon(h, setup, "Token", Msg.Copy()),
            h.button.on("click", Msg.Forget()).children("Done"),
          ),
      );
  }

  const current = Array.map(vaults, (vault) => vault.vaultId);
  const scope = selected ?? current;
  const valid = validTokenScope(vaults, selected);

  return h.div.class("token-create").children(
    vaultSelection(h, "Allow access to", vaults, scope, busy, "Scope token to", (vaultId) =>
      Msg.ToggleTokenVault({ vaultId }),
    ),
    h.div.class("settings-row").children(
      h.small(
        selected === null
          ? "Admin access to all current and future Identities, including creating and deleting them."
          : !valid
            ? "Choose which Identity this agent can use."
            : "Only selected Identities are shared. You can revoke access here at any time.",
      ),
      valid &&
        scope.length === current.length &&
        h.button
          .disabled(busy)
          .on("click", Msg.SetTokenScope({ vaultIds: selected === null ? current : null }))
          .children(selected === null ? "Limit to current Identities" : "Include future Identities"),
    ),
    h.div.class("settings-form").children(
      h.input
        .attr("aria-label", "Agent or script name")
        .attr("maxlength", "96")
        .attr("placeholder", "Agent or script name")
        .attr("autocomplete", "off")
        .value(name)
        .on("input", ({ value }) => Msg.Name({ value })),
      h.button
        .disabled(busy || !valid || Str.trim(name) === "")
        .on("click", Msg.Generate())
        .children("Create token"),
      h.small("Scripts can use this token to control the browser and access signed-in accounts."),
    ),
  );
}

type SyncModel = {
  readonly setup: Setup;
  readonly busy: boolean;
  readonly stopOptions: boolean;
  readonly connecting: boolean;
  readonly connectError: string;
  readonly code: Redacted.Redacted<string>;
  readonly pairing: typeof PendingPair.Type;
  readonly confirmation: typeof PendingConfirmation.Type;
  readonly pairVaultIds: readonly string[];
};

function syncHint(h: H, active: boolean, off: string, on: string | View.Children<typeof Msg.Type, never>) {
  return h.small
    .class("sync-hint")
    .children(
      h.span.attr("aria-hidden", active ? "true" : "false").children(off),
      h.span.attr("aria-hidden", active ? "false" : "true").children(on),
    );
}

function connectSetup(h: H, m: SyncModel, enabled: boolean) {
  const { busy } = m;
  const code = m.code.pipe(Redacted.value, Str.trim);

  return h.div.class("sync-setup").children(
    h.b("Enter pairing code"),
    syncHint(
      h,
      enabled,
      "Paste a code or drop a QR image from your other device.",
      "Turn off sync above to connect. Your code will stay here.",
    ),
    h.div.class("settings-form").children(
      h.input
        .attr("aria-label", "Pairing code")
        .attr("placeholder", "Paste a code or QR image")
        .attr("type", "password")
        .attr("autocomplete", "off")
        .value(Redacted.value(m.code))
        .disabled(busy)
        .on("input", ({ value }) => Msg.Code({ value: Redacted.make(value) }))
        .on("paste", ({ files: [file] }) => (file === undefined ? undefined : Msg.Scan({ file })), {
          preventDefault: true,
        })
        .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
        .on("drop", ({ files: [file] }) => (file === undefined ? undefined : Msg.Scan({ file }))),
    ),
    h.small(
      "Only pair with a device you trust. It can control this browser, use your accounts, replace local site data and share changes you made while disconnected.",
    ),
    m.connectError !== "" && h.small.attr("role", "alert").children(m.connectError),
    h.div.class("actions").children(
      h.button
        .class("primary")
        .disabled(enabled || busy || code === "")
        .on("click", Msg.Connect())
        .children("Connect and sync"),
      h.button
        .disabled(busy)
        .on("click", Msg.Setup({ open: false }))
        .children("Cancel"),
    ),
    h.details(
      h.summary("Pair from the command line"),
      h.small(
        "On the other device, run ",
        h.code("sq serve --no-browser"),
        " and ",
        h.code("sq pair"),
        ". Here, run ",
        h.code("sq join sq-pair:..."),
        ".",
      ),
    ),
  );
}

function sharedData(h: H) {
  return h.details(
    h.summary("How do sign-ins sync?"),
    h.small(
      "Paired devices sync bookmarks, history, cookies and site storage (localStorage and IndexedDB) for shared Identities. Open tabs stay on each device, but their titles and URLs can sync.",
    ),
    h.small(
      "Sync is end-to-end encrypted. Executor Browse keeps no central copy. An authorized agent or server administrator may be able to use your accounts. Some sites ask you to sign in again.",
    ),
    h.small(
      "Revoking a pairing stops updates over that link. Each device keeps its copy. Revoke agent access separately.",
    ),
  );
}

function activeCode(status: Shell.HostingStatus) {
  return status.running && status.pairingActive === true ? status.pairingCodeId : undefined;
}

function stillCurrent(item: typeof Confirmation.Type, status: Shell.HostingStatus) {
  if (item.pairingRevision !== status.pairingRevision) {
    return false;
  }

  return Match.value(item).pipe(
    Match.when({ action: "revoke" }, ({ target, address }) =>
      Array.some(status.pairedDevices ?? [], (peer) => peer.deviceId === target && peer.address === address),
    ),
    Match.when({ action: "disconnect" }, ({ target }) => status.remoteHost === target),
    Match.when(
      { action: "restore" },
      ({ devices }) =>
        status.restoreRequired === true &&
        !status.enabled &&
        !status.running &&
        status.remoteHost === undefined &&
        Equal.equals(devices, status.pairedDevices ?? []),
    ),
    Match.exhaustive,
  );
}

function confirmation(h: H, m: SyncModel, item: typeof Confirmation.Type) {
  const { action, target } = item;

  const { title, question, description } = {
    disconnect: {
      title: "Disconnect",
      question: target === "iroh" ? "Disconnect this device?" : "Disconnect from " + shortId(target) + "?",
      description:
        "This browser will stop syncing and keep its data. Revoke this device on the other computer before pairing again.",
    },
    revoke: {
      title: "Revoke",
      question: action === "revoke" ? "Revoke access for " + target + " (" + item.address + ")?" : "",
      description:
        "This stops remote control and sync for this device. Data it already received will stay on it.",
    },
    restore: {
      title: "Restore sync",
      question: "Restore saved sync data?",
      description:
        "Older cookies and site storage can replace your current data, including sign-ins. Previously paired devices can reconnect and control this browser. Back up this profile and review those devices first.",
    },
  }[action];

  return AlertDialog(h, {
    key: action + "-" + target,
    props: { open: Equal.equals(m.confirmation, item), finalFocus: true },
    onEmit: {
      RequestedOpen: () => Msg.ShowConfirmation({ confirmation: item, open: true }),
      RequestedClose: () => Msg.ShowConfirmation({ confirmation: item, open: false }),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.children(
        dialog
          .trigger(
            h.button
              .class("revoke")
              .attr(
                "aria-label",
                action === "restore" ? title : title + " " + (target === "iroh" ? "paired device" : target),
              )
              .disabled(m.busy),
          )
          .children(title),
        dialog.portal(h.div)?.children(
          dialog.viewport(h.div.class("dialog-layer")).children(
            dialog.popup(h.div.class("glass", "dialog", "pairing-confirmation")).children(
              dialog.title(h.h3).children(question),
              dialog.description(h.p).children(description),
              h.div.class("actions").children(
                dialog.initialFocus(dialog.close(h.button)).children("Cancel"),
                h.button
                  .class("danger")
                  .disabled(m.busy)
                  .on("click", Msg.Confirm({ confirmation: item }))
                  .children("Confirm " + action),
              ),
            ),
          ),
        ),
      ),
  });
}

function devices(h: H, status: Shell.HostingStatus, m: SyncModel) {
  const paired = status.pairedDevices;

  const sessions = new Map(
    Array.map(status.connectedDevices, (device) => [device.deviceId, device] as const),
  );

  const rows =
    paired ?? Array.map(status.connectedDevices, ({ deviceId }) => ({ deviceId, address: undefined }));

  if (rows.length === 0) {
    return undefined;
  }

  return h.div.class("devices").children(
    h.b("Paired devices"),
    Array.map(rows, ({ deviceId, address }) => {
      const device = sessions.get(deviceId);

      return h.div
        .key(deviceId)
        .class("settings-row")
        .children(
          h.div.children(
            h.code.attr("title", deviceId).children(shortId(deviceId)),
            device && h.span.class("settings-tag").children(Str.capitalize(device.role)),
            h.small(
              address !== undefined && address !== "iroh" && shortId(address) + " · ",
              status.running && device?.online === true ? "Online" : "Offline",
            ),
          ),
          address !== undefined &&
            confirmation(h, m, {
              action: "revoke",
              target: deviceId,
              address,
              pairingRevision: status.pairingRevision,
            }),
        );
    }),
  );
}

function hostState(status: Shell.HostingStatus) {
  if (
    status.remoteOnline === true &&
    status.transportReady &&
    !status.repairRequired &&
    !status.remoteRejected
  ) {
    return "Connected";
  }

  if (status.repairRequired === true) {
    return "Pair again";
  }

  return status.remoteRejected === true ? "Access denied" : "Reconnecting";
}

function syncSwitch(h: H, status: Shell.HostingStatus, m: SyncModel) {
  const control = h.button
    .attr("role", "switch")
    .attr("aria-label", "Sync on this device")
    .attr("aria-checked", status.enabled || status.running ? "true" : "false")
    .disabled(m.busy);

  if (!status.running) {
    return control.on("click", Msg.Enable({ enabled: !status.enabled }));
  }

  return AlertDialog(h, {
    key: "stop-sync",
    props: { open: m.stopOptions, finalFocus: true },
    onEmit: {
      RequestedOpen: () => Msg.StopOptions({ open: true }),
      RequestedClose: () => Msg.StopOptions({ open: false }),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class("sync-switch").children(
        dialog.trigger(control),
        dialog.portal(h.div)?.children(
          dialog.viewport(h.div.class("dialog-layer")).children(
            dialog.popup(h.div.class("glass", "dialog", "pairing-confirmation")).children(
              dialog.title(h.h3).children("Turn off sync?"),
              dialog
                .description(h.p)
                .children(
                  "Paired devices will keep their data. You can also pause sync until you restart Executor Browse.",
                ),
              h.div.class("actions").children(
                dialog.initialFocus(dialog.close(h.button)).children("Cancel"),
                h.button.disabled(m.busy).on("click", Msg.Stop()).children("Pause until restart"),
                h.button
                  .class("primary")
                  .disabled(m.busy)
                  .on("click", Msg.Enable({ enabled: false }))
                  .children("Turn off sync"),
              ),
            ),
          ),
        ),
      ),
  });
}

function remoteSync(h: H, status: Shell.HostingStatus, m: SyncModel, remote: string) {
  const state = hostState(status);
  const online = state === "Connected";

  return [
    h.div
      .class("settings-row")
      .children(
        h.h3(icon(h, "sync"), "Sync"),
        h.span.class("host-state", online && "running").children(state),
      ),
    h.div.class("settings-row").children(
      h.div.children(
        h.b(remote === "iroh" ? "Paired device" : shortId(remote)),
        status.deviceId !== undefined && h.small("This device · ", h.code(shortId(status.deviceId))),
      ),
      confirmation(h, m, {
        action: "disconnect",
        target: remote,
        pairingRevision: status.pairingRevision,
      }),
    ),
    !online &&
      h.small(
        status.repairRequired === true
          ? "Revoke this device on the other computer, disconnect here and pair again to enable encrypted sync."
          : status.remoteRejected === true
            ? "The other device declined this connection. Check its permissions or disconnect and pair again."
            : "Sync is paused. Check your network and open Executor Browse on the other device. We’ll retry automatically.",
      ),
    sharedData(h),
  ];
}

function pairingSetup(h: H, status: Shell.HostingStatus, m: SyncModel, vaults: readonly Shell.Vault[]) {
  const { busy, pairing } = m;

  if (m.connecting) {
    return connectSetup(h, m, status.enabled || status.running);
  }

  return h.div.class("sync-setup").children(
    h.div.class("settings-row").children(
      h.b("Pair a device"),
      vaultSelection(
        h,
        "Share",
        vaults,
        m.pairVaultIds.length === 0 ? Array.map(vaults, (vault) => vault.vaultId) : m.pairVaultIds,
        !status.running || busy || pairing !== null,
        "Share identity",
        (vaultId) => Msg.TogglePairVault({ vaultId }),
      ),
    ),
    pairing !== null && status.running
      ? invitation(h, m.setup, pairing)
      : [
          syncHint(
            h,
            status.running,
            status.enabled
              ? "Turn off sync above to connect to another device."
              : status.restoreRequired
                ? "You can enter a code from another device."
                : "Turn on sync to create a code, or enter one from another device.",
            "Only pair with devices you trust. They can control this browser and use your accounts.",
          ),
          h.div.class("actions", "pairing-actions").children(
            h.button
              .class(status.running && "primary")
              .disabled(!status.running || busy)
              .on("click", Msg.Pair())
              .children(spaceSymbol(h, "lucide:qr-code"), "Create pairing code"),
            h.button
              .disabled(busy)
              .on("click", Msg.Setup({ open: true }))
              .children(spaceSymbol(h, "lucide:keyboard"), "Enter pairing code"),
          ),
        ],
  );
}

function syncState(status: Shell.HostingStatus) {
  if (!status.running) return status.enabled ? "Paused" : "Off";
  return status.irohOnline !== false && status.transportReady ? "Syncing" : "Offline";
}

function hosting(h: H, status: Shell.HostingStatus, m: SyncModel, vaults: readonly Shell.Vault[]) {
  if (status.remoteHost !== undefined) {
    return remoteSync(h, status, m, status.remoteHost);
  }

  const restore = !status.enabled && !status.running && status.restoreRequired === true;
  const paused = status.enabled && !status.running;
  const state = syncState(status);
  const online = state === "Syncing";

  return [
    h.div.class("settings-row", "sync-heading").children(
      h.h3(icon(h, "sync"), "Sync"),
      h.div.class("sync-controls").children(
        status.running &&
          status.nodeId !== undefined &&
          h.button
            .class("device-id")
            .attr("title", "Copy device ID")
            .attr("aria-label", "Copy device ID")
            .on("click", Msg.CopyDeviceId({ id: status.nodeId }))
            .children(h.code(shortId(status.nodeId)), spaceSymbol(h, "lucide:copy")),
        h.span
          .class("host-state", online && "running")
          .attr("role", "status")
          .children(state),
        !restore && syncSwitch(h, status, m),
      ),
    ),
    h.div.class("sync-description").children(
      syncHint(
        h,
        paused,
        "Keep bookmarks, history and sign-ins in sync across devices.",
        [
          "Sync will resume when you restart Executor Browse.",
          h.span
            .attr("aria-hidden", status.localBackendRunning === true ? "false" : "true")
            .children(" Local MCP remains available."),
        ],
      ),
      sharedData(h),
    ),
    restore &&
      !m.connecting &&
      h.div.class("settings-row").children(
        h.small("Review saved devices and site data before turning sync back on."),
        confirmation(h, m, {
          action: "restore",
          target: "hosting",
          pairingRevision: status.pairingRevision,
          devices: status.pairedDevices ?? [],
        }),
      ),
    pairingSetup(h, status, m, vaults),
    devices(h, status, m),
  ];
}

function invitation(h: H, setup: Setup, pairing: typeof Pairing.Type) {
  const ticket = Redacted.value(pairing.code);

  return h.div
    .class("sync-invitation")
    .children(
      h.img.attr("alt", "Single-use pairing QR code").attr("src", pairingQr(ticket)),
      h.div.children(
        h.small("Single-use code · Expires in five minutes"),
        h.code(ticket),
        h.div
          .class("actions")
          .children(
            copyIcon(h, setup, "Pairing code", Msg.CopyPair()),
            h.button
              .on("click", Msg.HideCode({ pairingCodeId: pairing.pairingCodeId }))
              .children("Hide code"),
          ),
      ),
    );
}

/** The site a person means by a name or a pasted address. The companion reduces it to its domain. */
function siteName(input: string) {
  const value = Str.trim(input);
  const url = URL.canParse(value) ? value : "https://" + value;
  const host = URL.canParse(url) ? new URL(url).hostname : "";
  return host.includes(".") ? host.replace(/^www\./, "") : undefined;
}

function localSites(h: H, status: Shell.HostingStatus, m: { readonly busy: boolean; readonly localSite: string }) {
  const local = status.localSites;
  if (local === undefined) return undefined;
  const bound = Array.filter(
    status.boundSites ?? [],
    (site) => !local.sites.includes(site) && !(local.google && site === "google.com"),
  );

  return h.div.class("local-sites").children(
    h.b("Keep on this device"),
    h.small(
      "Sign-ins and saved data for these sites don’t sync, so sign in once on each device. Bookmarks and history still sync.",
    ),
    h.div.class("settings-row").children(
      h.div.children(
        h.b("Google and YouTube"),
        h.small(
          local.google
            ? "Google can end a sign-in that is shared between devices."
            : "Your sign-in syncs to paired devices. Google can end a shared sign-in.",
        ),
      ),
      h.button
        .attr("role", "switch")
        .attr("aria-label", "Keep Google and YouTube on this device")
        .attr("aria-checked", local.google ? "true" : "false")
        .disabled(m.busy)
        .on("click", Msg.KeepGoogle({ keep: !local.google })),
    ),
    ...Array.map(local.sites, (site) =>
      h.div
        .key(site)
        .class("settings-row")
        .children(
          h.b(site),
          h.button
            .disabled(m.busy)
            .attr("aria-label", "Sync " + site + " again")
            .on("click", Msg.SyncSite({ site }))
            .children("Sync again"),
        ),
    ),
    ...Array.map(bound, (site) =>
      h.div
        .key("bound-" + site)
        .class("settings-row")
        .children(
          h.div.children(h.b(site), h.small("This site tied your sign-in to this device. It can’t sync.")),
        ),
    ),
    h.div
      .class("settings-form", "local-site-form")
      .children(
        h.input
          .attr("aria-label", "Site to keep on this device")
          .attr("placeholder", "example.com")
          .attr("autocomplete", "off")
          .attr("spellcheck", "false")
          .value(m.localSite)
          .on("input", ({ value }) => Msg.LocalSite({ value })),
        h.button
          .disabled(m.busy || siteName(m.localSite) === undefined)
          .on("click", Msg.KeepSite())
          .children("Keep here"),
      ),
  );
}

function newTabs(h: H, setupShown: boolean) {
  return h.section.children(
    h.h3(icon(h, "plus"), "New Tabs"),
    h.div
      .class("settings-row")
      .children(
        h.b("Show setup shortcuts"),
        h.button
          .attr("role", "switch")
          .attr("aria-label", "Show setup shortcuts on new tabs")
          .attr("aria-checked", setupShown ? "true" : "false")
          .on("click", Msg.ShowSetup({ shown: !setupShown })),
      ),
  );
}

function customization(
  h: H,
  ui: AsyncResult.AsyncResult<Shell.UiSource, string>,
  dir: string,
  busy: boolean,
) {
  const source = AsyncResult.isSuccess(ui) ? ui.value : undefined;

  return h.section.children(
    h.h3(icon(h, "appearance"), "UI Customization & Recovery"),
    h.div
      .class("settings-row")
      .children(
        h.div.children(
          h.b(source === undefined ? "UI source unavailable" : modes[source.mode]),
          source?.mode === "dev" && h.small(source.url),
          source?.overrideDir !== undefined && h.small(source.overrideDir),
        ),
        h.button.disabled(busy).on("click", Msg.Recover()).children("Recover Stock UI"),
      ),
    h.div.class("settings-form").children(
      h.input
        .attr("aria-label", "Built UI directory")
        .attr("placeholder", "Path to a built UI directory")
        .attr("autocomplete", "off")
        .value(dir)
        .on("input", ({ value }) => Msg.Directory({ value })),
      h.button
        .disabled(busy || Str.trim(dir) === "")
        .on("click", Msg.Apply())
        .children("Apply"),
      h.small("Only use a build you trust. It controls the browser and stays active across restarts."),
    ),
  );
}

const emptySection = {
  name: "",
  dir: "",
  vaultName: "",
  localSite: "",
  pairVaultIds: [],
  tokenVaultIds: [],
  issued: null,
  setup: {
    copied: null,
    checked: false,
    promptCopied: false,
    manual: null,
    cli: false,
    access: false,
  },
  clientOffset: 0,
  stopOptions: false,
  ...emptyConnection,
  pairing: null,
  verifyingCodeId: null,
  confirmation: null,
};

const Settings = Html.component({
  name: "SquishySettings",
  props: S.Struct({
    reviewRequestId: S.optionalKey(S.String),
    initialSection: S.optionalKey(Section),
    openRevision: S.optional(S.Natural),
    focusRequests: S.optionalKey(S.Boolean),
    previewSpaces: WorkspaceSpace.pipe(S.Array, S.optional),
    canImport: S.optionalKey(S.Boolean),
    setupShown: S.optional(S.Boolean),
  }),
  restore: false,
  model: S.Struct({
    section: Section,
    focusRequests: S.Boolean,
    name: S.String,
    dir: S.String,
    vaultName: S.String,
    localSite: S.String,
    pairVaultIds: S.Array(S.String),
    // Only an explicit choice of all current and future Identities sets null.
    tokenVaultIds: S.NullOr(S.Array(S.String)),
    issued: Issued,
    setup: SetupState,
    clientOffset: S.Natural,
    stopOptions: S.Boolean,
    connecting: S.Boolean,
    connectError: S.String,
    code: Token,
    pairing: PendingPair,
    verifyingCodeId: S.NullOr(S.String),
    confirmation: PendingConfirmation,
    reviewId: S.NullOr(S.String),
    busy: S.Boolean,
    error: S.String,
  }),
  message: Msg,
  events: Events,
  queries: {
    access: {
      query: Shell.ListClients,
      args: ({ props, model }) =>
        props.reviewRequestId === undefined ? { activeOnly: true, offset: model.clientOffset } : {},
      restore: false,
    },
    hosting: {
      query: Shell.GetHostingStatus,
      args: ({ props }) => (props.reviewRequestId === undefined ? {} : undefined),
    },
    ui: {
      query: Shell.GetUiSource,
      args: ({ props }) => (props.reviewRequestId === undefined ? {} : undefined),
    },
    vaults: { query: Shell.ListVaults, args: () => ({}) },
    spaces: {
      query: Shell.ListSpaces,
      args: ({ props }) =>
        props.reviewRequestId === undefined && props.previewSpaces === undefined ? {} : undefined,
    },
    conflicts: {
      query: Shell.ListConflicts,
      args: ({ props }) => (props.reviewRequestId === undefined ? {} : undefined),
    },
  },
}).make({
  onPropsChange: (props, previous) =>
    props.openRevision === previous.openRevision
      ? undefined
      : Msg.Navigate({ section: props.initialSection ?? "home", reopen: true }),
  init: ($) => {
    const initial = $.set({
      ...emptySection,
      section: $.props.initialSection ?? "home",
      focusRequests: $.props.focusRequests === true,
      reviewId: $.props.reviewRequestId ?? null,
      busy: false,
      error: "",
    }).run(refreshAccess.make().pipe(Command.asNoop));
    return $.props.reviewRequestId === undefined ? initial.run(focusTitle()) : initial;
  },
  subscriptions: ({ model, queries, props }) => [
    Shell.onAgentAccessChanged(() => Msg.RefreshAccess()),
    model.focusRequests &&
      !AsyncResult.isInitial(queries.access) &&
      Subscription.make("shell/focus-requests", props.openRevision ?? 0, () =>
        Stream.succeed(Msg.FocusRequests()),
      ),
    model.pairing !== null &&
      Subscription.make("shell/pair-expiry", model.pairing.pairingCodeId, (pairingCodeId) =>
        Effect.sleep("5 minutes").pipe(Effect.as(Msg.HideCode({ pairingCodeId })), Stream.fromEffect),
      ),
    refreshOnExpiry(queries.access, Msg.RefreshAccess()),
    model.clientOffset > 0 &&
      !model.busy &&
      !queries.access.waiting &&
      AsyncResult.isSuccess(queries.access) &&
      queries.access.value.offset === model.clientOffset &&
      queries.access.value.clients.length === 0 &&
      Subscription.make("shell/empty-client-page", model.clientOffset, (offset) =>
        Stream.succeed(Msg.ClientsPage({ offset: Math.max(0, offset - clientPageSize) })),
      ),
    props.reviewRequestId === undefined &&
      Shell.onHostingStatusChanged(({ status }) => Msg.HostingChanged({ status })),
  ],
  update: {
    Navigate: ($, { section, reopen }) => {
      if ($.model.busy || $.model.reviewId !== null) return $.model;
      const focusRequests = reopen === true && $.props.focusRequests === true;
      const next = $.evolve({ ...emptySection, section, focusRequests, error: "" });
      if (focusRequests) return next;
      return section === "home" && !reopen
        ? next.run(HtmlCommand.focus(sectionRef($.model.section), () => Component.noop))
        : next.run(focusTitle());
    },
    FocusRequests: ($) => {
      if (!$.model.focusRequests) return $.model;
      const next = $.evolve({ focusRequests: false });
      return AsyncResult.isSuccess($.queries.access) && $.queries.access.value.pending.length > 0
        ? next.run(HtmlCommand.focus(firstReview, () => Component.noop))
        : next.run(focusTitle());
    },
    Review: ($, { requestId }) =>
      $.model.busy || $.model.reviewId !== null || pendingRequest($.queries.access, requestId) === undefined
        ? $.model
        : $.evolve({ reviewId: requestId, error: "" }),
    CloseReview: ($) => $.evolve({ reviewId: null, error: "" }),
    Close: ($) => $.emit(Events.Closed()),
    Import: ($) => $.emit(Events.Import()),
    ShowSetup: ($, { shown }) => $.emit(Events.ShowSetup({ shown })),
    RefreshAccess: ($) => $.run(refreshAccess.make().pipe(Command.asNoop)),
    CheckRequests: ($) =>
      $.evolve({ setup: { ...$.model.setup, checked: true } }).run(refreshAccess.make().pipe(Command.asNoop)),
    CheckCompanion: ($) => $.run(checkCompanion.make().pipe(Command.asNoop)),
    ClientsPage: ($, { offset }) => ($.model.busy ? $.model : $.evolve({ clientOffset: offset })),
    HostingChanged: ($, { status }) => {
      const connection = status.remoteHost !== undefined ? emptyConnection : {};
      const { confirmation, pairing, verifyingCodeId } = $.model;
      const pairingCodeId = activeCode(status);

      return $.evolve({
        ...connection,
        stopOptions: $.model.stopOptions && status.running && status.remoteHost === undefined,
        pairing: pairing?.pairingCodeId === pairingCodeId ? pairing : null,
        verifyingCodeId: verifyingCodeId === pairingCodeId ? verifyingCodeId : null,
        confirmation: confirmation !== null && stillCurrent(confirmation, status) ? confirmation : null,
      }).run(SyncHosting.make({ status }).pipe(Command.asNoop));
    },
    Setup: ($, { open }) => $.evolve({ ...emptyConnection, connecting: open, confirmation: null, error: "" }),
    Code: ($, { value }) => $.evolve({ code: value, connectError: "" }),
    Scan: ($, { file }) =>
      $.model.busy || !$.model.connecting
        ? $.model
        : $.evolve({ busy: true, connectError: "", code: emptyConnection.code }).run(scan.make({ file })),
    Scanned: ($, { code }) =>
      $.model.connecting ? $.evolve({ busy: false, code, connectError: "" }) : $.evolve({ busy: false }),
    Pair: ($) =>
      $.model.busy ||
      !AsyncResult.isSuccess($.queries.hosting) ||
      !$.queries.hosting.value.running ||
      $.queries.hosting.value.remoteHost !== undefined
        ? $.model
        : $.evolve({ busy: true, error: "" }).run(
            pair.make($.model.pairVaultIds.length === 0 ? {} : { vaultIds: $.model.pairVaultIds }),
          ),
    VerifyPair: ($, { details }) =>
      $.evolve({ verifyingCodeId: details.pairingCodeId }).run(verifyPair.make(details)),
    Pairing: ($, { details }) =>
      $.evolve({
        busy: false,
        verifyingCodeId: null,
        pairing: $.model.verifyingCodeId === details.pairingCodeId ? details : null,
      }),
    HideCode: ($, { pairingCodeId }) =>
      $.model.pairing?.pairingCodeId === pairingCodeId ? $.evolve({ pairing: null }) : $.model,
    VaultName: ($, { value }) => $.evolve({ vaultName: value }),
    CreateVault: ($) => {
      const name = Str.trim($.model.vaultName);

      if ($.model.busy || name === "") {
        return $.model;
      }

      return $.evolve({ busy: true }).run(
        Shell.CreateVault.make({ name }).pipe(
          Command.match({
            onSuccess: () => Msg.VaultCreated(),
            onFailure: (cause) =>
              Msg.Failed({ reason: setupMessage(cause, "Couldn’t create this identity.") }),
          }),
        ),
      );
    },
    VaultCreated: ($) =>
      $.evolve({ busy: false, vaultName: "", error: "" }).run(notifySuccess("Identity created")),
    BindContext: ($, { vaultId, contextId, instanceId }) =>
      $.model.busy
        ? $.model
        : $.evolve({ busy: true }).run(
            finish(
              Shell.BindVaultContext.make({ vaultId, contextId, ...(instanceId && { instanceId }) }),
              "Space added",
            ),
          ),
    RestoreConflict: ($, { conflictId }) =>
      $.model.busy
        ? $.model
        : $.evolve({ busy: true }).run(
            finish(Shell.RestoreConflict.make({ conflictId }), "Conflict restored"),
          ),
    DismissConflict: ($, { conflictId }) =>
      $.model.busy
        ? $.model
        : $.evolve({ busy: true }).run(
            finish(Shell.DismissConflict.make({ conflictId }), "Conflict dismissed"),
          ),
    TogglePairVault: ($, { vaultId }) => {
      const all = AsyncResult.isSuccess($.queries.vaults)
        ? Array.map($.queries.vaults.value.vaults, (vault) => vault.vaultId)
        : AsyncResult.isSuccess($.queries.hosting)
          ? Array.map($.queries.hosting.value.vaults ?? [], (vault) => vault.vaultId)
          : [];

      const next = toggleVaultSelection(all, $.model.pairVaultIds, vaultId);
      return $.evolve({ pairVaultIds: next.length === all.length ? [] : next });
    },
    SetTokenScope: ($, { vaultIds }) => $.evolve({ tokenVaultIds: vaultIds }),
    ToggleTokenVault: ($, { vaultId }) => {
      const current = Array.map(availableVaults($.queries.vaults, $.queries.hosting), (v) => v.vaultId);
      const selected = Array.filter($.model.tokenVaultIds ?? current, (id) => Array.contains(current, id));
      if (!Array.contains(current, vaultId)) return $.model;
      return $.evolve({
        tokenVaultIds: Array.contains(selected, vaultId)
          ? Array.filter(selected, (id) => id !== vaultId)
          : [...selected, vaultId],
      });
    },
    ShowConfirmation: ($, { confirmation, open }) => {
      if (!open) {
        return Equal.equals($.model.confirmation, confirmation) ? $.evolve({ confirmation: null }) : $.model;
      }

      const status = $.queries.hosting;

      return !$.model.busy && AsyncResult.isSuccess(status) && stillCurrent(confirmation, status.value)
        ? $.evolve({ confirmation, error: "" })
        : $.model;
    },
    Confirm: ($, { confirmation }) => {
      if ($.model.busy || !Equal.equals($.model.confirmation, confirmation)) {
        return $.model;
      }

      const status = $.queries.hosting;

      if (!AsyncResult.isSuccess(status) || !stillCurrent(confirmation, status.value)) {
        return $.evolve({ confirmation: null });
      }

      return $.evolve({ busy: true }).run(checkConfirmation.make({ confirmation }));
    },
    CheckedConfirmation: ($, { confirmation, status }) => {
      const { pairingRevision } = confirmation;

      if (
        pairingRevision === undefined ||
        pairingRevision === "" ||
        !Equal.equals($.model.confirmation, confirmation) ||
        !stillCurrent(confirmation, status)
      ) {
        return $.evolve({ busy: false, confirmation: null }).run(
          refreshHosting.make().pipe(Command.asNoop),
          notify(pairingChanged, true),
        );
      }

      const command = Match.value(confirmation).pipe(
        Match.when({ action: "restore" }, () =>
          finish(Shell.RestoreHosting.make({ pairingRevision }), "Sync restored"),
        ),
        Match.when({ action: "disconnect" }, () =>
          finish(
            Shell.DisconnectHost.make({ pairingRevision }),
            "Disconnected. Local agent access is unchanged.",
          ),
        ),
        Match.when({ action: "revoke" }, () =>
          finish(
            Shell.RevokeDevice.make({ deviceId: confirmation.target, pairingRevision }),
            "Device access revoked",
          ),
        ),
        Match.exhaustive,
      );

      return $.evolve({ busy: true, confirmation: null, pairing: null }).run(command);
    },
    Connect: ($) => {
      if (
        $.model.busy ||
        !$.model.connecting ||
        !AsyncResult.isSuccess($.queries.hosting) ||
        $.queries.hosting.value.enabled ||
        $.queries.hosting.value.running ||
        $.queries.hosting.value.remoteHost !== undefined
      ) {
        return $.model;
      }

      const ticket = $.model.code.pipe(Redacted.value, readPairingTicket);

      return ticket === undefined
        ? $.evolve({ connectError: invalidTicket })
        : $.evolve({ busy: true, connectError: "", code: emptyConnection.code, error: "" }).run(
            connect.make({ code: Redacted.make(ticket) }),
          );
    },
    Connected: ($) => $.evolve({ ...emptyConnection, busy: false }),
    ConnectionFailed: ($, { reason }) => $.evolve({ busy: false, connectError: reason }),
    Approve: ($, { requestId }) =>
      $.model.busy ||
      $.model.reviewId !== requestId ||
      pendingRequest($.queries.access, requestId) === undefined
        ? $.model
        : $.evolve({ busy: true, clientOffset: 0 }).run(
            finish(Shell.ApproveRequest.make({ requestId }), "Access approved"),
          ),
    Deny: ($, { requestId }) =>
      $.model.busy ||
      $.model.reviewId !== requestId ||
      pendingRequest($.queries.access, requestId) === undefined
        ? $.model
        : $.evolve({ busy: true }).run(finish(Shell.DenyRequest.make({ requestId }), "Request denied")),
    Revoke: ($, { clientId }) =>
      $.evolve({
        busy: true,
        issued: $.model.issued?.clientId === clientId ? null : $.model.issued,
        tokenVaultIds: initialTokenScope(availableVaults($.queries.vaults, $.queries.hosting)),
      }).run(finish(Shell.RevokeClient.make({ clientId }), "Access revoked")),
    Name: ($, { value }) => $.evolve({ name: value }),
    Generate: ($) => {
      const name = Str.trim($.model.name);

      const ids = $.model.tokenVaultIds;
      const vaults = availableVaults($.queries.vaults, $.queries.hosting);
      if (!validTokenScope(vaults, ids)) {
        return $.model;
      }
      if ($.model.busy || $.model.issued !== null || name === "") {
        return $.model;
      }

      return $.evolve({ busy: true }).run(
        Shell.CreateHeadlessToken.make(ids === null ? { name } : { name, vaultIds: ids }).pipe(
          Command.match({
            onSuccess: ({ token, clientId }) => Msg.Created({ token: Redacted.make(token), clientId }),
            onFailure: () =>
              Msg.Failed({
                reason: "Couldn’t create a token. Check the approved clients before trying again.",
              }),
          }),
        ),
      );
    },
    Created: ($, { token, clientId }) =>
      $.evolve({
        issued: { token, clientId },
        clientOffset: 0,
        name: "",
        busy: false,
        error: "",
      }),
    Forget: ($) => {
      const vaults = availableVaults($.queries.vaults, $.queries.hosting);
      return $.evolve({ issued: null, error: "", tokenVaultIds: initialTokenScope(vaults) });
    },
    Copy: ($) =>
      $.model.issued === null ? $.model : $.run(copy.make({ value: $.model.issued.token, kind: "Token" })),
    CopySetup: ($, { kind, value }) => $.run(copy.make({ value: Redacted.make(value), kind })),
    Expand: ($, { row, open }) => {
      const setup = { ...$.model.setup, [row]: open };
      if (row !== "access") return $.evolve({ setup });
      if ($.model.busy) return $.model;
      if (!open) return $.evolve({ setup, issued: null, name: "", tokenVaultIds: [] });
      const vaults = availableVaults($.queries.vaults, $.queries.hosting);
      return $.evolve({ setup, tokenVaultIds: initialTokenScope(vaults) });
    },
    CopyDeviceId: ($, { id }) => $.run(copy.make({ value: Redacted.make(id), kind: "Device ID" })),
    CopyPair: ($) =>
      $.model.pairing === null
        ? $.model
        : $.run(copy.make({ value: $.model.pairing.code, kind: "Pairing code" })),
    Copied: ($, { kind }) => {
      if (kind === "Device ID") return $.run(notifySuccess(kind + " copied"));
      const setup = { ...$.model.setup, copied: kind, manual: null };
      return $.evolve({
        setup: kind === "Agent prompt" ? { ...setup, promptCopied: true, checked: false } : setup,
      }).run(clearCopyFeedback.make());
    },
    ClearCopyFeedback: ($) => $.evolve({ setup: { ...$.model.setup, copied: null } }),
    CopyFailed: ($, { kind, reason }) => {
      const manual = S.is(SetupCopy)(kind) ? kind : null;

      return $.evolve({ setup: { ...$.model.setup, copied: null, manual } }).run(notify(reason, true));
    },
    StopOptions: ($, { open }) => $.evolve({ stopOptions: open }),
    Enable: ($, { enabled }) =>
      $.evolve({ busy: true, stopOptions: false }).run(
        finish(Shell.SetHostingEnabled.make({ enabled }), null),
      ),
    Stop: ($) => $.evolve({ busy: true, stopOptions: false }).run(finish(Shell.StopHosting.make({}), null)),
    LocalSite: ($, { value }) => $.evolve({ localSite: value }),
    KeepGoogle: ($, { keep }) =>
      $.model.busy
        ? $.model
        : $.evolve({ busy: true }).run(
            finish(
              Shell.SetLocalSites.make({ google: keep }),
              keep ? "Google stays on this device" : "Google syncs again",
            ),
          ),
    KeepSite: ($) => {
      const site = siteName($.model.localSite);
      const local = AsyncResult.isSuccess($.queries.hosting) ? $.queries.hosting.value.localSites : undefined;

      return $.model.busy || site === undefined || local === undefined
        ? $.model
        : $.evolve({ busy: true, localSite: "" }).run(
            finish(
              Shell.SetLocalSites.make({ sites: Array.dedupe([...local.sites, site]) }),
              site + " stays on this device",
            ),
          );
    },
    SyncSite: ($, { site }) => {
      const local = AsyncResult.isSuccess($.queries.hosting) ? $.queries.hosting.value.localSites : undefined;

      return $.model.busy || local === undefined
        ? $.model
        : $.evolve({ busy: true }).run(
            finish(
              Shell.SetLocalSites.make({ sites: Array.filter(local.sites, (s) => s !== site) }),
              site + " syncs again",
            ),
          );
    },
    Directory: ($, { value }) => $.evolve({ dir: value }),
    Apply: ($) =>
      $.evolve({ busy: true }).run(
        finish(Shell.SetUiOverride.make({ dir: Str.trim($.model.dir) }), "UI override saved"),
      ),
    Recover: ($) =>
      $.evolve({ busy: true, dir: "" }).run(finish(Shell.ResetToStockUi.make({}), "Stock UI restored")),
    Finished: ($, { notice }) => {
      if ($.props.reviewRequestId !== undefined) return $.emit(Events.Closed());
      const done = $.evolve({ busy: false, reviewId: null, error: "" });
      const next = notice === null ? done : done.run(notifySuccess(notice));
      return $.model.reviewId === null
        ? next
        : next
            .evolve({
              setup: { ...$.model.setup, promptCopied: false, checked: false },
            })
            .run(focusTitle());
    },
    Failed: ($, { reason }) => {
      const refresh = refreshAccess.make().pipe(Command.asNoop);

      return $.model.reviewId === null
        ? $.evolve({ busy: false, verifyingCodeId: null, confirmation: null }).run(
            refresh,
            notify(reason, true),
          )
        : $.evolve({ busy: false, error: reason }).run(refresh);
    },
  },
  view: (h, m) => {
    const {
      access,
      conflicts: conflictsQuery,
      hosting: host,
      spaces: spacesQuery,
      ui,
      vaults: vaultsQuery,
    } = h.queries;

    const review = h.props.reviewRequestId;
    const status = AsyncResult.isSuccess(host) ? host.value : undefined;
    const vaults = availableVaults(vaultsQuery, host);

    if (review !== undefined) {
      return reviewPrompt(h, review, access, vaults, m, true);
    }

    const clients = AsyncResult.isSuccess(access) ? access.value : undefined;
    const vaultsAvailable = AsyncResult.isSuccess(vaultsQuery) || status?.vaults !== undefined;
    const bindings = AsyncResult.isSuccess(vaultsQuery) ? vaultsQuery.value.bindings : undefined;

    const spaces =
      h.props.previewSpaces ?? (AsyncResult.isSuccess(spacesQuery) ? spacesQuery.value.spaces : []);

    const conflicts = AsyncResult.isSuccess(conflictsQuery) ? conflictsQuery.value.conflicts : [];
    const ready = status?.transportReady === true && status.localBackendRunning !== false;
    const checking = host.waiting || access.waiting || vaultsQuery.waiting;
    const unavailable = checking
      ? "Checking connection…"
      : !ready
        ? "Browser service unavailable"
        : clients === undefined
          ? "Agent access unavailable"
          : "Identities unavailable";
    const canConnect = ready && clients !== undefined && vaults.length > 0;

    const syncPrompt = `Help me sync ${device} with another device using Executor Browse. Ask which devices and Identities I want to share. Explain what each device will keep and who can use it. Wait for my OK before walking me through turning on Sync, creating a pairing code and entering it on the other device. Keep the code out of chat.`;

    const sync = h.section
      .key("sync")
      .class("sync-section")
      .children(
        status === undefined
          ? [h.h3(icon(h, "sync"), "Sync"), h.small(host.waiting ? "Checking sync…" : "Sync unavailable")]
          : hosting(h, status, m, vaults),
        conflictsSection(h, conflicts, m.busy),
        status !== undefined && localSites(h, status, m),
        !AsyncResult.isInitial(host) &&
          h.details
            .class("agent-help")
            .children(
              h.summary("Get help from an agent"),
              setupCopyRow(
                h,
                m.setup,
                "Sync help",
                "Ask your agent to walk you through pairing devices.",
                "Sync prompt",
                syncPrompt,
              ),
            ),
      );

    const identityList = vaultsAvailable && identities(h, vaults, spaces, m.busy, m.vaultName, bindings);

    const port = status?.mcpPort ?? desktopPort;
    const clientList = clients === undefined ? [] : agents(h, clients, m.busy, vaults);

    const accessRow =
      (canConnect || (clients?.clients.length ?? 0) > 0 || m.issued !== null) &&
      setupRow(
        h,
        m.setup,
        "access",
        clients === undefined
          ? access.waiting
            ? "Loading clients…"
            : "Agent access unavailable"
          : accessSummary(clients),
        [
          ...clientList,
          (m.issued !== null || canConnect) &&
            tokenForm(h, m.setup, m.issued, m.name, vaults, m.tokenVaultIds, m.busy),
        ],
      );

    const connect = h.section
      .key("agents")
      .class("setup-group")
      .children(
        h.div.class("settings-row", "agent-heading").children(
          h.h3(spaceSymbol(h, "lucide:bot"), "Agents"),
          h.small
            .class("setup-status", canConnect && "ready")
            .attr("role", "status")
            .children(canConnect ? "Ready on this device" : unavailable),
        ),
        h.small("Approved agents can control tabs and use your signed-in accounts."),
        canConnect
          ? agentSetup(h, m.setup, port, clients, m.busy, access.waiting)
          : h.div
              .class("setup-row", "agent-task")
              .children(
                h.div
                  .class("settings-row")
                  .children(
                    h.div.children(
                      h.b("Connect an agent"),
                      h.small(
                        checking
                          ? "Checking this device…"
                          : ready
                            ? "Open your primary profile and check again."
                            : "Reopen Executor Browse in your primary profile and check again.",
                      ),
                    ),
                    h.button.disabled(checking).on("click", Msg.CheckCompanion()).children("Check again"),
                  ),
              ),
        accessRow,
      );

    const pending = clients?.pending ?? [];
    const hasInlineRequest = m.section === "agents" && canConnect;
    const requests = hasInlineRequest ? Array.drop(pending, 1) : pending;
    const syncSummary =
      status === undefined
        ? host.waiting
          ? "Checking…"
          : "Unavailable"
        : status.remoteHost !== undefined
          ? hostState(status)
          : syncState(status);
    const agentSummary =
      pending.length > 0 ? "Request pending" : !canConnect ? unavailable : accessSummary(clients);

    const row = (section: typeof Section.Type, title: string, detail: string, symbol: string) =>
      h.button
        .ref(sectionRef(section))
        .attr("aria-label", title)
        .attr("aria-describedby", "status-" + section)
        .on("click", Msg.Navigate({ section }))
        .children(
          spaceSymbol(h, symbol),
          h.b(title),
          h.small.attr("id", "status-" + section).children(detail),
          icon(h, "forward"),
        );

    const home = h.nav
      .attr("aria-label", "Settings categories")
      .class("settings-index")
      .children(
        row("agents", "Agents", agentSummary, "lucide:bot"),
        row("sync", "Sync", conflicts.length > 0 ? "Review changes" : syncSummary, "lucide:refresh-cw"),
        row(
          "identities",
          "Identities",
          vaultsAvailable ? String(vaults.length) : vaultsQuery.waiting ? "Checking…" : "Unavailable",
          "lucide:users",
        ),
        h.props.canImport === true &&
          h.button
            .on("click", Msg.Import())
            .children(icon(h, "download"), h.b("Import from another browser"), icon(h, "forward")),
        row(
          "advanced",
          "Advanced",
          AsyncResult.isSuccess(ui) && ui.value.overrideDir !== undefined ? "Custom UI active" : "",
          "lucide:settings",
        ),
      );

    const page = h.div
      .key(m.section)
      .class("settings-page")
      .attr("aria-label", settingsPageTitle)
      .children(
        h.div.class("settings-content").children(
          h.header.class("settings-row").children(
            h.h2
              .ref(settingsTitle)
              .attr("tabindex", "-1")
              .attr(
                "aria-label",
                m.section === "home" ? settingsPageTitle : Str.capitalize(m.section) + " · " + settingsPageTitle,
              )
              .children(h.img.attr("src", "/mark.svg").attr("alt", ""), settingsPageTitle),
            h.button
              .class("icon")
              .attr("aria-label", "Close Settings")
              .on("click", Msg.Close())
              .children(icon(h, "close")),
          ),
          h.div.class("settings-body").children(
            m.section !== "home" &&
              h.button
                .class("settings-back")
                .disabled(m.busy)
                .on("click", Msg.Navigate({ section: "home" }))
                .children(icon(h, "back"), "All settings"),
            !Shell.isNativeShell() && h.small("Browser preview · Changes here are simulated."),
            m.section === "home" && home,
            m.section === "agents" && connect,
            (m.section === "home" || m.section === "agents") &&
              requests.length > 0 &&
              h.section.key("pending").children(
                h.h3(icon(h, "lock"), "Request pending"),
                h.small(warning),
                Array.map(requests, (request, index) =>
                  requestRow(h, request, vaults, m.busy, false, index === 0 && !hasInlineRequest),
                ),
              ),
            m.section === "sync" && sync,
            m.section === "identities" &&
              (identityList || h.section(h.h3("Identities"), h.small("Identities unavailable"))),
            m.section === "advanced" && h.props.setupShown !== undefined && newTabs(h, h.props.setupShown),
            m.section === "advanced" && customization(h, ui, m.dir, m.busy),
            status?.cookieEncryptionAvailable === false &&
              h.small
                .class("settings-feedback")
                .attr("role", "alert")
                .children(
                  "Executor Browse can’t encrypt cookies. You may lose sign-ins on restart. Reopen Executor Browse from a signed-in desktop with access to the system key store.",
                ),
          ),
        ),
      );

    return h.div
      .style({ display: "contents" })
      .children(
        page,
        h.div.class("shell-notices").children(notices(h)),
        m.reviewId !== null && reviewPrompt(h, m.reviewId, access, vaults, m, false),
      );
  },
});

export const SettingsPage = Settings.pipe(
  Component.provide(SyncHosting.layer),
  Component.provide(Layer.fresh(noticeLayer)),
);

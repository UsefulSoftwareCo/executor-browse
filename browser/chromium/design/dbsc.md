# Device Bound Session Credentials (DBSC) in Squishy Browser

Status:

- **Phase A** is `patches/squishy-dbsc-linux.patch`, the last entry in
  `series`.
  - It applies cleanly at `-F0` against pinned Chromium `156.0.8078.159` and its
    translation unit compiles cleanly.
  - When `SQUISHY_DBSC_SOFTWARE_KEYS=1` is set on Linux, `sq` passes both
    `--squishy-enable-dbsc-software-keys` and the equivalent `--enable-features`
    set so the patch works on both patched and unpatched Chromium 156 builds.
  - The feature set is verified live against the real HTTPS sync lab in
    `tests/sync-lab/server.mjs` and `tests/sync-lab/e2e-resilient-sync.mjs`.
  - A full browser build with the patch compiled in has **not** been built or run.
- **Phases B and C** are designs only.

Line references below are to upstream Chromium 156 (`chrome/browser/chrome_browser_field_trials.cc` is identical between `156.0.8078.47` and `156.0.8078.159`). None of the DBSC files below is
touched by any earlier patch in the series.

## How Chromium 156 behaves

### Wire protocol

Header names are from `net/device_bound_sessions/`.

1. **Registration offer.** On any response, the server sends:

   ```
   Secure-Session-Registration: (ES256 RS256);challenge="<c>";path="<reg path>"
   ```

   - Optional parameters are `authorization`, `provider_key`, `provider_url`
     and `provider_session_id` (the federated sessions).
     Source: `registration_fetcher_param.cc:21-27`.
   - Chromium takes the first algorithm its key provider supports.

2. **Registration request.** Chromium generates a key in its
   `UnexportableKeyService`, then POSTs to `path` with the header
   `Secure-Session-Response: <JWS>`.
   - The JWS header is `{"alg":"ES256"|"RS256","typ":"dbsc+jwt","jwk":{…}}`.
   - Its payload is `{"jti":"<challenge>"}`, plus `authorization` if offered.
   - `aud` (the URL without query or fragment) is sent only when
     `DeviceBoundSessionsIncludeAudienceClaim` is enabled, and it is off by
     default.
   - Source: `session_binding_utils.cc:118-145`, `:195-209`.
   - The server answers with the session config JSON:
     - `session_identifier`, `refresh_url`, `continue`;
     - `scope` (`origin`, `include_site`, `scope_specification[]` of
       `{type, domain, path}`);
     - `credentials[]` of `{type:"cookie", name, attributes}`;
     - `allowed_refresh_initiators[]`.
     - Source: `session_json_utils.cc`.
   - It also sends the bound cookies with `Set-Cookie`.

3. **Deferral and refresh.**
   - A request in scope whose bound cookie has expired is held back.
   - Chromium POSTs to `refresh_url` with `Sec-Secure-Session-Id: <id>`.
   - The server may answer `403` with
     `Secure-Session-Challenge: "<c>";id="<id>"`.
   - Chromium then signs `{"jti":"<c>"}` with a JWS header that carries no
     `jwk`, sends it as `Secure-Session-Response`, and retries.
   - On `200` it stores the new cookies and releases the held request.
   - Source: `registration_fetcher.cc:60-61`, `session_challenge_param.cc:16`.
   - Requests the browser skipped carry `Secure-Session-Skipped`
     (`session_service_impl.cc:787`).

4. **Storage.**
   - Sessions persist in `<partition>/Device Bound Sessions`, a SQLite
     `proto::SiteSessions` keyed by site (`chrome_constants.h:69`,
     `proto/storage.proto`).
   - `proto::Session.wrapped_key` (field 5) is whatever the key service's
     `GetWrappedKey()` returns (`session_store_impl.cc:256-266`).
   - On restart it goes back through `FromWrappedSigningKeySlowlyAsync`
     (`:408-417`).
   - The database is written only for on-disk, non-off-the-record partitions
     (`profile_network_context_service.cc:629`, `:1458`). Each Squishy context
     partition (`context-partition.patch`) gets its own database under
     `Storage/ext/executor-context/<hash>/`.

### Why Linux has no DBSC

| Gate                                                          | Linux default                         | Where                                                  |
| ------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------ |
| `enable_device_bound_sessions` (build)                        | **on** (`is_win \|\| is_linux \|\| is_mac`) | `net/features.gni:59`                            |
| `net::features::kDeviceBoundSessions`                         | **off** (on for Win/Mac)              | `net/base/features.cc:459-463`                         |
| `network::features::kUseUnexportableKeyServiceInBrowserProcess` | **off** (on for Win/Mac)            | `services/network/public/cpp/features.cc:467-473`      |
| A key provider: `crypto::GetUnexportableKeyProvider()`        | **`nullptr`** (no TPM provider)       | `crypto/unexportable_key.cc:46-59`                     |
| `kEnableBoundSessionCredentialsSoftwareKeysForManualTesting`  | off                                   | `components/unexportable_keys/features.cc`             |

- If the provider is null, `UnexportableKeyTaskManager` cannot be created.
  - `UnexportableKeyServiceFactory` then builds no service, and
    `SessionService::Create` returns `nullptr`
    (`net/device_bound_sessions/session_service.cc:40-48`).
  - DBSC is silently off even when `kDeviceBoundSessions` is on. This was
    confirmed live (`dbscOnly` and `browserUksNoProvider` below).
- With the software flag, `UnexportableKeyTaskManager::GetUnexportableKeyProvider`
  returns `crypto::GetSoftwareUnsecureUnexportableKeyProvider()`
  (`unexportable_key_task_manager.cc:86-95`).
  - That provider's `GetWrappedKey()` is the **raw private key**: an
    RFC 5915 `ECPrivateKey`, or `RSAPrivateKey`
    (`crypto/unexportable_key_software_unsecure.cc`, `SoftwareKeyImpl`).
  - So the profile's `Device Bound Sessions` file alone is enough to sign.
    This was confirmed live: the scalar recovered from the file reproduces
    the registered JWK.
- Where the key service runs:
  - Without `kUseUnexportableKeyServiceInBrowserProcess`, the network service
    builds its own, through `net::device_bound_sessions::UnexportableKeyServiceFactory::GetShared()`.
  - With it, `ProfileNetworkContextService` hands the network context a mojo
    remote (`profile_network_context_service.cc:1585-1603`). Behind it is the
    browser's `UnexportableKeyServiceFactory`, one service per
    `(relative_partition_path, KeyPurpose)`
    (`unexportable_key_service_factory.cc:96-160`).
  - Phase B needs the browser-process host. The network service is
    sandboxed, while the browser process already holds the `sq` connection.

### Which errors delete a session

Phase B's contract follows from this. `unexportable_keys::IsPersistentError`
(`service_error.cc:9-23`):

- **Persistent errors:** `kCryptoApiFailed`, `kKeyNotFound`,
  `kKeyCollision`, `kNoKeyProvider`, `kAlgorithmNotSupported`,
  `kVerifySignatureFailed` and `kOperationNotSupported`.
- **Transient errors:** `kKeyNotReady` and `kOperationCancelled`.

What each kind does:

- **Key restore fails persistently:** `OnSessionKeyRestored` deletes the
  session with `DeletionReason::kFailedToUnwrapKey`
  (`session_service_impl.cc:1567-1596`).
- **Key restore fails transiently:** the waiting requests are released with
  `kTransientSigningError`, the session is kept, and the next refresh tries
  the restore again.
- **Signing fails persistently:** the error maps to `SessionError::kSigningError`,
  then `DeletionReason::kRefreshFatalError`, so the session is deleted
  (`registration_fetcher.cc:94-107`, `session_error.cc:20-31`).
- **Signing fails transiently:** the error maps to `kTransientSigningError`
  and the session is kept.
- **Provider returns `nullptr`:** the generic task layer turns any `nullptr`
  from a `crypto::UnexportableKeyProvider` into **`kCryptoApiFailed`**,
  which is persistent (`unexportable_key_tasks.cc:84-118`).

So a backend that is sometimes unavailable **cannot be a
`crypto::UnexportableKeyProvider`**. It has to implement
`unexportable_keys::UnexportableKeyService` itself, so it can return
`kKeyNotReady`. `kKeyNotReady` crosses the mojo boundary intact
(`unexportable_keys_mojom_traits.cc:145`, `:171`).

## Phase A: `--squishy-enable-dbsc-software-keys` (this patch)

`chrome/browser/chrome_browser_field_trials.cc`, Linux only:

- **When it acts.** `ChromeBrowserFieldTrials::RegisterFeatureOverrides`
  enables three features when the browser process has the switch:
  - `kDeviceBoundSessions`;
  - `kUseUnexportableKeyServiceInBrowserProcess`;
  - `kEnableBoundSessionCredentialsSoftwareKeysForManualTesting`.
- **Opt-in.** Without the switch nothing changes. Linux keeps Chromium's
  default of no DBSC.
- **Linux only.** macOS and Windows already use hardware keys. The switch
  does nothing there, so it can never downgrade them.
- **The user's flags still win.** `variations::FeatureOverrides` registers
  its overrides after `FeatureList::InitFromCommandLine`
  (`variations_field_trial_creator.cc:304` vs `:381`), and the first override
  wins (`base/feature_list.h:419-429`). So `--disable-features=DeviceBoundSessions`
  still turns DBSC off.
- **Child processes see it.** They inherit the overrides through the
  feature list that content already copies to them. The browser-process key
  service, and so the software provider, lives in the browser process only.
- **Build deps.**
  - `net/base/features.h` and `services/network/public/cpp/features.h` are
    already included by `about_flags.cc`, which is in the same `:core`
    target.
  - `components/unexportable_keys/features.h` takes the same
    `// nogncheck` that `about_flags.cc:389` uses.
- **Not a security boundary.** The keys are software keys stored in the
  clear. They stop cookie replay to another machine and the theft of a
  cookie alone. They do not stop anyone who can read the profile directory.
  Use the switch for testing and site compatibility.
- **How to enable it.** `sq` would pass the switch when the user opts in
  (`src/browser.rs` builds the browser's argv). For manual runs, use
  `SQUISHY_CHROME_EXTRA_ARGS=--squishy-enable-dbsc-software-keys`.

## Phase B: an `sq`-backed `UnexportableKeyService`

Goal: on Linux, DBSC keys that cannot be used without this device's `sq`
`master.key`. The browser process never holds a private key, and Chromium
never deletes a session just because `sq` is not running.

### Key custody

- `sq` creates, seals and uses every DBSC private key. It acts as a
  stateless signing oracle.
- **The sealing key is `master.key`** (`src/crypto.rs` `MasterKey`,
  `<data_dir>/master.key` `0600` or `SQ_MASTER_KEY`).
  - It is device-local and "never leaves the device".
  - **Never seal under a vault DEK.** Pairing hands DEKs to peers
    (`wrap_for_transfer`), so a DEK-sealed key would be portable. That would
    quietly undo device binding.
- **Envelope.** `MasterKey::seal(purpose, d)` produces
  `SQW1 | nonce(12) | AES-256-GCM(ct+tag)`, with AAD
  `"squishy-wrap-v1\0" + purpose`.
  - `purpose` is `dbsc-key:v1:<profile dir basename>:<relative_partition_path>:<KeyPurpose>:<base64url(sha256(spki))>`.
  - Binding the profile, partition and SPKI means a blob copied into
    another context, or paired with another public key, fails to open.
  - Chromium's own `Config::application_tag` is empty on Linux
    (`unexportable_key_provider_config.cc:79-160`). So the Squishy factory
    builds this string from the same inputs the Mac tag uses.
- **The wrapped key Chromium stores** (`proto::Session.wrapped_key`):

  ```
  "SQDB1" | alg(u8: 1=ES256, 2=RS256) | u16be spki_len | spki | SQW1-envelope
  ```

  - The SPKI is in the clear. It is authenticated as part of `purpose`.
  - So `FromWrappedSigningKeySlowlyAsync` and `GetSubjectPublicKeyInfo` need
    no `sq` round trip. Only signing does.

### Browser side (first-party `chromium/src` plus a small patch)

1. **`squishy_dbsc::SqUnexportableKeyService : unexportable_keys::UnexportableKeyService`**
   - It runs on the UI sequence, like `UnexportableKeyServiceProxyImpl`, and
     never blocks.
   - It keeps a map from `UnexportableSigningKeyId` to
     `{alg, spki, wrapped, created}`. That covers the synchronous getters
     `GetSubjectPublicKeyInfo`, `GetWrappedKey`, `GetAlgorithm` and
     `GetCreationTime`.
   - **`GenerateSigningKeySlowlyAsync(algs)`:** sends `dbsc.generate`, then
     stores `{alg, spki, wrapped}`.
   - **`FromWrappedSigningKeySlowlyAsync(blob)`:** parses `SQDB1` locally.
     - A malformed blob is `kCryptoApiFailed`. It is corrupt, so deletion is
       correct.
     - Otherwise it returns a new id at once, even with `sq` down.
   - **`SignSlowlyAsync(id, data)`:** sends `dbsc.sign {wrapped, data}` and
     returns `sq`'s signature in the same encoding as
     `UnexportableSigningKey::SignSlowly`: DER ECDSA or PKCS#1 v1.5.
     - It checks the signature against the stored SPKI before returning
       (`kVerifySignatureFailed` on a mismatch, as `unexportable_key_tasks.cc`
       does).
   - **`sq` not connected, locked, or timing out** (5 s): return
     **`ServiceError::kKeyNotReady`** from `Generate` and `Sign`.
     - Registration is then skipped for now, as a transient signing error,
       and the site keeps its plain cookies.
     - A refresh releases its request with `kTransientSigningError` and
       keeps the session.
     - Nothing is deleted.
   - **Attestation** (`GenerateAttestationKeySlowlyAsync`, `CertifySlowlyAsync`)
     returns `kOperationNotSupported`. That is what Chromium already gets on
     Linux, and it is only used when a server asks for attestation.
   - **Garbage collection** (`GetAllKeysForGarbageCollectionSlowlyAsync`,
     `DeleteKeys*`) returns `kOperationNotSupported`.
     - Keys are stateless: deleting a session's row deletes its key.
     - The software provider is not stateful either, so Phase A behaves the
       same today.
2. **`squishy-dbsc-sq.patch`.** It edits
   `chrome/browser/signin/bound_session_credentials/unexportable_key_service_factory.cc`:
   - `CreateService(...)` and `BuildServiceInstanceForBrowserContext`
     consult `squishy_dbsc::CreateService(profile, relative_partition_path, purpose)`
     before `GetSharedTaskManagerInstance()`.
     - Without this, `BuildServiceInstanceForBrowserContext` returns
       `nullptr` on Linux, because there is no task manager.
   - The hook passes the profile path and partition path, which
     `UnexportableKeyServiceManager::GetOrCreateServiceForPathAndPurpose`
     already has.
   - Phase B keeps the `kDeviceBoundSessions` and
     `kUseUnexportableKeyServiceInBrowserProcess` overrides from Phase A. It
     **drops** the software-keys override, under a new switch
     `--squishy-dbsc-keys=sq`.
3. **Transport.** Phase B adds `dbsc.generate` and `dbsc.sign` commands to
   the existing authenticated sidecar connection (`squishy_sync::SyncSocket`,
   bearer-token WebSocket).
   - The socket runs through the network service that DBSC is in. That loop
     is harmless: the sidecar's loopback origin is never in a DBSC scope, so
     its requests are never held back.
   - If the network service crashes, it takes its DBSC sessions down with it
     anyway, and they are reloaded from the store.
   - When the socket is not open, `Sign` and `Generate` return
     `kKeyNotReady`.

### `sq` side

| Command | Input | Output | Errors |
| ------- | ----- | ------ | ------ |
| `dbsc.generate` | `{purpose_parts, algs:["ES256","RS256"]}` | `{alg, spki_b64, wrapped_b64}` | `unavailable` |
| `dbsc.sign`     | `{wrapped_b64, data_b64}`                 | `{sig_b64}`                    | `unavailable`, `bad_envelope` |

- **Generating.** P-256 is preferred, then RSA-2048. `sq` seals the private
  key, zeroizes it, and keeps nothing.
- **Signing.** `sq` opens the envelope, signs, and zeroizes.
- **When `sq` answers.** It handles `dbsc.*` only after it has unwrapped at
  least one vault key with its master key. That proves it holds the right
  `master.key`.
  - Before that it answers `unavailable`, which the browser turns into
    `kKeyNotReady`.
  - So a misconfigured `SQ_MASTER_KEY` keeps sessions waiting. It never
    deletes them.
- **AEAD failures.** After that point an AEAD failure is `bad_envelope`,
  which the browser turns into `kCryptoApiFailed`. The blob was sealed by a
  different device or master key, so deleting the session is correct.
- **What Phase B protects against.**
  - Someone holding only the profile directory cannot sign.
  - Someone holding the profile and `master.key` (the same Unix user) can.
  - This is user-account binding, not hardware binding. It is strictly
    stronger than Phase A.
- **Moving from Phase A.** Phase A rows hold raw keys, which `SQDB1`
  rejects, so those sessions are deleted once and the sites register again.
  No stored-data migration is proposed. Rhys must decide before Phase B
  ships.

### Tests to add with Phase B

- Unit tests for `SqUnexportableKeyService`, with a fake sidecar:
  - every error maps as in the table above;
  - `FromWrapped` works with the sidecar down;
  - a signature that does not match the SPKI returns `kVerifySignatureFailed`.
- A run of `tests/dbsc-lab`:
  - register, then stop `sq`;
  - expire the cookie: the request is released, and the session is still in
    `Device Bound Sessions` and in `Network.deviceBoundSessionsAddedOrUpdated`;
  - restart `sq`: the next refresh signs with the same key thumbprint;
  - copy the profile to a second `sq` with a different `master.key`: refresh
    deletes the session with `kRefreshFatalError`.

## Phase C: portable DBSC (only if multi-device DBSC is ever enabled)

Off by default, per site. Moving a session to another device means its
private key leaves this device, which is exactly what DBSC exists to prevent.
The server sees one key on two machines.

- **Export** needs a patch, because 156's
  `network::mojom::DeviceBoundSessionManager` returns only keys from
  `GetAllSessions()`.
  - Add `ExportSession(DeviceBoundSessionKey) => (array<uint8>? session_proto)`.
  - It returns the `proto::Session` that `SessionStoreImpl` persists
    (`Session::ToProto`), including `wrapped_key`.
- **Import.** Two routes:
  - Add `ImportSession(SchemefulSite, array<uint8> session_proto)`. It goes
    through `Session::CreateFromProto` and keeps `expiry_time`,
    `cookie_cravings`, `creation_time` and `allowed_refresh_initiators`.
  - Or use the existing `CreateBoundSessions(params, wrapped_key, cookies)`
    (`device_bound_session_manager.cc:158`). It needs no import patch, but it
    resets the expiry and creation time.
- **Re-wrapping**, in `sq` only:
  - The source opens `d` under its `master.key`.
  - It sends `d` to the peer, sealed under the vault DEK over the
    authenticated pairing channel.
  - The target reseals `d` under its own `master.key` with its own
    profile/partition `purpose`, then builds a new `SQDB1` blob.
  - The browser never sees `d`.
- **Attestation keys** never move. A session that has one is not exportable.
- **Gating.** Import is allowed only for sites the user marked portable in
  `sq`. Squishy sync keeps shipping cookies only: bound cookies a peer
  receives expire after their TTL, and the peer cannot refresh them. The
  baseline lab's experiment 3 confirmed this.

## Verification (agent-host-la, 2026-12-17)

### Patch application

`apply-and-verify.sh <pristine> --dry-run`:

- **Against `malleable-chromium-upstream/pristine`:** `REJECT context-partition.patch`.
  - It fails the same way **without this patch** (HEAD `series`).
  - That directory was built on 2026-12-14 from the files the stack touched
    then. It lacks the `content/` files `context-partition.patch` has
    touched since (`browsing_instance.cc`, `site_info.*`,
    `site_instance_impl.cc`, …).
- **A fresh pristine** was extracted to `/tmp` from both tarballs.
  - Both sha256 sums matched the `.hashes` files.
  - It holds every file the current series touches, plus `chrome/VERSION`
    and the upstream icons.
  - 65 of the 695 touched files are in neither tarball, and all 65 are
    created by a patch (`--- /dev/null`).
  - Every file also in the old `pristine/` is byte-identical to it.
- **Results against the fresh pristine:**
  - HEAD series: `OK: 88 patches (45509 lines) applied with 0 fuzz, 0 offsets, 0 rejects; 137 chromium/src files (37512 lines) copied (--dry-run)`.
  - With `squishy-dbsc-linux.patch`: `OK: 89 patches (45551 lines) applied with 0 fuzz, 0 offsets, 0 rejects; 137 chromium/src files (37512 lines) copied (--dry-run)`.
- **Vanilla files.** `chrome_browser_field_trials.cc` and the DBSC and
  unexportable-key sources quoted here are byte-identical between the
  tarball and `malleable-chromium-upstream/src`. No patch touches them.

### Compile

- The patched `chrome_browser_field_trials.cc` was compiled with the exact
  `ninja -t commands` line for
  `obj/chrome/browser/core/chrome_browser_field_trials.o` from `out/Default`.
  Only the depfile and output paths were redirected to `/tmp`.
- It exited 0 with no diagnostics.
- The object references `kDeviceBoundSessions`,
  `kUseUnexportableKeyServiceInBrowserProcess` and
  `kEnableBoundSessionCredentialsSoftwareKeysForManualTesting`.

### Live run

- **Setup.**
  - Binary: the existing `out/Default/chrome` (Squishy 156, built without
    this patch).
  - Server: `tests/dbsc-lab/server.mjs` strict vault with a 3 s TTL, driven
    over CDP.
  - Each configuration's features were passed with `--enable-features`.
  - "key in file" means the P-256 scalar recovered from
    `Default/Device Bound Sessions` reproduces the registered JWK
    thumbprint.
- **Not tested.** The switch's own path (`--squishy-enable-dbsc-software-keys`
  → `FeatureOverrides`) needs a rebuilt browser.

| Configuration | Registered | Refreshes | `/api/me` after expiry | Key in file | After restart |
| ------------- | ---------- | --------- | ---------------------- | ----------- | ------------- |
| none | 0 | 0 | 401 | — | — |
| `DeviceBoundSessions` only | 0 | 0 | 401 | — | — |
| `+UseUnexportableKeyServiceInBrowserProcess` (no provider) | 0 | 0 | 401 | — | — |
| `+EnableBoundSessionCredentialsSoftwareKeysForManualTesting` (network-process key service) | 1 (ES256) | 5 | 200 | yes | 200, 3 refreshes, same key |
| **Phase A set** (all three) | 1 (ES256) | 5 | 200 | yes | 200, 3 refreshes, same key |

- **A timing artifact in the first run.** `none` got `401` even before
  expiry. The browser's cold start outlasted the 3 s cookie. A re-run gave
  `200` before and `401` after.
- **Not run:**
  - `gn check //chrome/browser:core`;
  - `chrome_browser_field_trials_unittest`;
  - a build with the patch, then the lab against it;
  - `--compare` against a built tree. `src/` was built on 2026-12-14 and
    predates the current series.

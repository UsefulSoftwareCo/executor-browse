# Developing Executor Browse

Start in the repository root. Use a fresh browser profile and synthetic data for tests. The [companion guide](companion.md) explains how the installed service behaves.

## Build the CLI

Use a current stable Rust toolchain with Cargo. A debug build lets you inspect the CLI without changing your installed service.

```sh
cargo build --locked --bin sq
target/debug/sq --help
cargo test --locked --lib
```

For a release binary, run `cargo build --release --locked --bin sq`. The [local installer](../install) also installs the build for your user. Browser packaging uses `target/release/sq` unless you select a binary with `SQ_BIN`.

## How the pieces fit

- The [Rust daemon](../src/daemon.rs) stores sync data in its local data directory. Set `SQ_DATA_DIR` to a separate directory for development. Each Identity has a separate AES-256-GCM key wrapped by the local master key. Protect the keys, profiles and backups as well as the database.
- The [sync engine](../src/sync.rs) versions cookies and storage together per site. It tracks bookmarks and history individually. The [peer transport](../src/p2p.rs) uses iroh and limits each link to shared Identities.
- The [local protocol](../src/protocol.rs) uses loopback. Standalone `sq` defaults to `127.0.0.1:7543`. The unauthenticated `GET /v1/health` reports protocol and authentication status. Data and control routes require authentication. Keep the control token in `local.token` private.
- The [Chrome extension](../extension/) links one Chrome profile to an Identity after consent. Executor Browse supervises its own `sq` process with a separate control token. The [agent browser](../src/browser.rs) keeps one Chromium profile per Identity.
- The [MCP bridge](../src/mcp.rs) passes stdio requests to the authenticated `/mcp` endpoint. [Tool definitions](../src/tools.rs) describe the browser operations and arguments.

## Work on a client

| Area | Guide |
| --- | --- |
| Browser engine | [Chromium patches, branding and build flags](../browser/chromium/README.md) |
| Desktop interface | [Run the shell locally](../browser/shell/README.md) · [Protocol](../browser/shell-protocol/) · [SDK](../browser/shell-sdk/) |
| iPhone | [Build the SwiftUI and WebKit app](../browser/ios/README.md) |
| Extension | [Load unpacked in Chrome](../README.md#keep-using-chrome) using the [extension directory](../extension/) in a test profile |
| Website | [Page templates](../site/pages/) · [Site builder](../site/build-site.py) · [Cloudflare deployment](../site/cloudflare/README.md) · [Tangled origin](../site/tangled/README.md) |

## Run additional checks

Choose the checks that match your changes. For the Rust suite and local pairing tests, build the debug binary first. The protocol and pairing checks also use Node.js and Python 3.

```sh
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
node scripts/conformance-oracle.mjs --bin target/debug/sq
python3 tests/pairing.py target/debug/sq
```

For the shell and Chrome extension, use Bun and Node.js.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test:shell
node --test tests/site-policy.mjs
```

For installer and site changes, use Bash and Python 3.11+ with `cryptography` 40+. Run `bun install --frozen-lockfile` and `bunx playwright install chromium webkit` before the website tests.

```sh
python3 -B tests/release.py
python3 -B tests/publish.py
bash tests/bootstrap.sh
python3 site/test-site.py
node --test site/test-setup.mjs site/test-daylight.mjs site/test-browser-demo.mjs site/test-brand.mjs
```

## Stage a release locally

For the desktop app, follow the [Executor Browse packaging guide](../release/browser/README.md). For standalone `sq`, the [manual release workflow](../.github/workflows/release.yml) builds four binaries. Put `sq-darwin-arm64`, `sq-darwin-x64`, `sq-linux-arm64` and `sq-linux-x64` in `dist/input/`. Use a fresh output directory.

```sh
version=$(python3 -c 'import tomllib; print(tomllib.load(open("Cargo.toml", "rb"))["package"]["version"])')
python3 release/sq/stage.py --input dist/input --output dist/sq-release --version "$version"
python3 release/sq/publish.py --site dist/sq-release
python3 tests/release-smoke.py --site dist/sq-release
```

The publish script validates the staged files offline by default. To keep pinned download URLs working, pass `--retain PATH` once for each previous staged release you support. The publisher verifies the previous checksums and serves only the new installer and stable version at the unversioned URLs.

A public release requires an explicit `--publish` and Cloudflare credentials. After publication, `python3 tests/release-smoke.py --public` checks the live installer.

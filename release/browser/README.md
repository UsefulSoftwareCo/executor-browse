# Executor Browse distribution

The [Cloudflare deployment](../../site/cloudflare/README.md) serves the public site and downloads. The source is on [GitHub](https://github.com/UsefulSoftwareCo/executor-browse).

The public tree contains the [Executor Browse homepage and downloads](https://executor.sh/browse), [agent instructions](https://executor.sh/browse/SKILL.md), signed release catalogs and versioned files. The public routes map the download names to the immutable files in the staging tree. No accounts or upload service are involved.

For Windows 11 x64, follow the [Windows build and verification guide](../../browser/chromium/windows.md) to prepare the per-user installer and portable ZIP. Windows updates use Setup. Keep unsigned test builds out of the download catalog.

## Prepare a release

Run from the repository root with Python 3.11 or later. Use a private staging directory outside the checkout. An empty directory builds the site with no downloads.

```sh
staging=$(mktemp -d)
mkdir "$staging/builds"
python3 site/build-site.py "$staging/builds" "$staging/public"
```

Inspect `$staging/public/browser/SKILL.md` before publishing. The builder combines the [introduction](../../site/pages/SKILL.md), [download verifier](../../site/pages/download.md), and instructions for the available platforms. It selects the newest version of each artifact independently and pairs each alpha hub with its matching browser. Only the assembled guide includes the release commands and catalog public key. The local build leaves out signature envelopes until the publication step.

Stage each archive under its [public download name](../../site/cloudflare/downloads.json).
The builder restores the original paths in the signed catalogs. For earlier
versions, copy the existing bytes under the public name in a fresh staging
directory. Keep only one copy of each archive per version.

Include every previously released version in the private input before building the site. Keep the original alpha files byte for byte. From 0.2.0 onward, the desktop and headless browser use the same package. A release can include one or both platforms.

```text
builds/0.2.0/
  Executor-Browse.dmg
  executor-browse-linux.tar.gz
```

Apply the [Chromium recipe](../../browser/chromium/README.md) to a verified upstream source tree. Use [mac-release.gn](../../browser/chromium/args/mac-release.gn) or [linux-release.gn](../../browser/chromium/args/linux-release.gn) for a non-component build with credits enabled. Build `chrome`, `squishy_host_unittests` and, on Linux, `chrome_sandbox`. Run the native test binary. From the root of the checkout used for packaging, install the workspace dependencies and build the shell bundle.

```sh
bun install --frozen-lockfile &&
  (cd browser/shell && bun run build)
```

Packaging requires the compiled Rust `sq` sidecar (the unified daemon and CLI) in the version this checkout produces. The app keeps that copy until its next release, so packaging refuses any other. `Cargo.toml` holds only the start of the series. Stamp the version into a copy of the source and build there:

```sh
version=$(python3 release/sq/version.py)
sq_source=$(mktemp -d)
git archive HEAD | tar x -C "$sq_source"
(cd "$sq_source" && python3 release/sq/version.py --stamp "$version" && cargo build --release --locked --bin sq)
export SQ_BIN="$sq_source/target/release/sq"
```

The published build of the same version works too: set `SQ_BIN=/path/to/sq`. Without `SQ_BIN`, packaging uses `target/release/sq`. The install guide checks for the bundled executable and the browser’s `browser_action` tool before offering terminal control.

- Follow the [Sparkle guide](sparkle.md) for Apple silicon. Embed the update public key, sign and notarize the app and disk image, then generate the signed appcast from the staged downloads. Test a real upgrade and relaunch on a Mac.
- Follow the [APT guide](apt.md) for Linux x86-64. Keep Debian packages outside the catalog input. Test the portable archive with `release/browser/test-linux-package.sh <archive>`. Verify signed upgrades and rollback.
- Include only reviewed public artifacts. Never point the web server at the source tree or staging input.

## Publish a native release

Rebuild the site into a fresh directory. Keep the original artifact paths in the signed catalogs. Verify that each public download under `https://executor.sh/browse/releases/VERSION/` matches its signed byte count and SHA-256. Use `Executor-Browse.dmg` for macOS, `executor-browse-linux.tar.gz` for Linux, `Executor-Browse-Setup.exe` for Windows, `executor-browse-hub-linux-x64.tar.gz` for the alpha hub and `source.tar.gz` for source archives.

Stage the signed `appcast.xml` and `apt/` tree for the platforms in the native catalog under `public/browser/`. Set `SPARKLE_PUBLIC_ED_KEY` to the trusted base64 public key for macOS and `SQUISHY_APT_FINGERPRINT` to the trusted primary fingerprint for Linux. Deploy the updated Worker before the first native release. Follow the [publication and verification steps](../../site/cloudflare/README.md) for each promotion.

The publisher preserves the alpha catalog and signed feed and signs `native-releases.json` separately. Existing alpha users install the first native release explicitly. Keep published archives immutable and issue a new version for corrections. See [runtime and recovery](updater/README.md) for profile paths, pairing and rollback.

## Test the site

Run `python3 site/test-site.py` with Python 3.11+ and `cryptography` 40+ to check catalog selection, release inputs, exact signed downloads and the generated agent guide. The tests execute the guide’s verifier against local fixtures with a temporary signing key.

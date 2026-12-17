# Squishy Browser distribution

The [Cloudflare deployment](../../site/cloudflare/README.md) serves the public site, downloads and read-only [Tangled repository](../../site/tangled/README.md).

The public tree contains the [Squishy Software homepage and downloads](../../site/pages/home.html), [agent instructions](https://squishy.software/browser/SKILL.md), signed release catalogs and versioned files. It works on a static HTTPS host that serves large files. No accounts or upload service are involved.

## Prepare a release

Run from the repository root with Python 3.11 or later. Use a private staging directory outside the checkout. An empty directory builds the site with no downloads.

```sh
staging=$(mktemp -d)
mkdir "$staging/builds"
python3 site/build-site.py "$staging/builds" "$staging/public"
```

To offer the iPhone beta, first verify on a compatible device that Apple’s public invitation opens Squishy and accepts new testers. Set `TESTFLIGHT_URL` to that link and use this build command in place of the one above.

```sh
python3 site/build-site.py "$staging/builds" "$staging/public" --testflight-url "${TESTFLIGHT_URL:?}"
```

The builder accepts only HTTPS links on `testflight.apple.com` with a `/join/` path and an eight-character alphanumeric code. It checks the URL format offline. Omit the flag to remove the offer from both homepages. The invite lives in the HTML, so changing it leaves the Worker’s script hashes unchanged.

Inspect `$staging/public/browser/SKILL.md` before publishing. The builder combines the [introduction](../../site/pages/SKILL.md), [download verifier](../../site/pages/download.md), and instructions for the available platforms. It selects the newest version of each artifact independently and pairs each alpha hub with its matching browser. Only the assembled guide includes the release commands and catalog public key. The local build leaves out signature envelopes until the publication step.

Include every previously released version in the private input before building the site. Keep the original alpha files byte for byte. From 0.2.0 onward, the desktop and headless browser use the same package. A release can include one or both platforms.

```text
builds/0.2.0/
  Malleable.dmg
  malleable-browser-linux.tar.gz
```

Apply the [Chromium recipe](../../browser/chromium/README.md) to a verified upstream source tree. Use [mac-release.gn](../../browser/chromium/args/mac-release.gn) or [linux-release.gn](../../browser/chromium/args/linux-release.gn) for a non-component build with credits enabled. Build `chrome`, `squishy_host_unittests` and, on Linux, `chrome_sandbox`. Run the native test binary. From the root of the checkout used for packaging, install the workspace dependencies and build the shell bundle.

```sh
bun install --frozen-lockfile &&
  (cd browser/shell && bun run build)
```

Packaging requires the compiled Rust `sq` sidecar (the unified daemon and CLI). Set `SQ_BIN=/path/to/sq` to package a specific binary, or run `cargo build --release` at the repository root to produce `target/release/sq`. Packaging fails without one. The install guide checks for the bundled executable and the browser’s `browser_action` tool before offering terminal control.

- Follow the [Sparkle guide](sparkle.md) for Apple silicon. Embed the update public key, sign and notarize the app and disk image, then generate the signed appcast from the staged downloads. Test a real upgrade and relaunch on a Mac.
- Follow the [APT guide](apt.md) for Linux x86-64. Keep Debian packages outside the catalog input. Test the portable archive with `release/browser/test-linux-package.sh <archive>`. Verify signed upgrades and rollback.
- Include only reviewed public artifacts. Never point the web server at the source tree or staging input.

## Publish a native release

Rebuild the site into a fresh directory. The packagers' internal names become `Squishy-Browser.dmg` and `squishy-browser-linux.tar.gz`. Stage the signed `appcast.xml` and `apt/` tree for the platforms in the native catalog under `public/browser/`. Set `SPARKLE_PUBLIC_ED_KEY` to the trusted base64 public key for macOS and `SQUISHY_APT_FINGERPRINT` to the trusted primary fingerprint for Linux. Deploy the updated Worker before the first native release. Follow the [publication and verification steps](../../site/cloudflare/README.md) for each promotion.

The publisher preserves the alpha catalog and signed feed and signs `native-releases.json` separately. Existing alpha users install the first native release explicitly. Keep published archives immutable and issue a new version for corrections. See [runtime and recovery](updater/README.md) for profile paths, pairing and rollback.

## Test the site

Run `python3 site/test-site.py` with Python 3.11+ and `cryptography` 40+ to check catalog selection, release inputs, exact signed downloads and the generated agent guide. The tests execute the guide’s verifier against local fixtures with a temporary signing key.

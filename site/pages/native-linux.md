For a native portable install set `SQ="$PWD/malleable-browser/squishy"` from that version directory. For the bundled `sq` capability check, set `SQ_ENTRY="$PWD/malleable-browser/sq"`.

### Signed APT alternative for Debian and Ubuntu

Use APT when you have an independently trusted release fingerprint and authorization to install system packages. Download `squishy-browser.gpg` and `squishy-browser.sources` from `https://squishy.software/browser/apt/` over HTTPS without redirects. Require exactly one primary key and compare the full fingerprint from `gpg --show-keys --with-fingerprint squishy-browser.gpg` with the trusted value. Require a single `Types: deb` source with that HTTPS URL, suite `stable`, component `main`, architecture `amd64` and `Signed-By: /etc/apt/keyrings/squishy-browser.gpg`. Reject extra fields. Stop if the repository or trusted key is unavailable. Never disable signature checks.

Place the verified key at that keyring path and the checked source at `/etc/apt/sources.list.d/squishy-browser.sources`, both readable by APT. Run `apt update`, confirm the expected version and origin with `apt-cache policy squishy-browser`, then run `apt install squishy-browser=VERSION` with the selected release. Return to the regular user and set `SQ=/usr/bin/squishy`. For the bundled `sq` capability check, set `SQ_ENTRY=/opt/squishy-browser/sq`.

For either native install, run `"$SQ_ENTRY" --help` and check for `identities` before using the unified preview steps. Launch the app as the browser owner and let it supervise the daemon.

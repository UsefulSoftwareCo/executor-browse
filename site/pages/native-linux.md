For a native portable install, set `SQ="$PWD/malleable-browser/executor-browse"` in the version directory for 0.2.5 and later. For earlier releases, set `SQ="$PWD/malleable-browser/malleable-browser"`. In both cases, set `SQ_ENTRY="$PWD/malleable-browser/sq"` for the bundled companion.

### Signed APT alternative for Debian and Ubuntu

Use APT when you have an independently trusted release fingerprint and authorization to install system packages. Download [executor-browse.gpg](https://executor.sh/browse/apt/executor-browse.gpg) over HTTPS without redirects. Require exactly one primary key and compare its full fingerprint from `gpg --show-keys --with-fingerprint executor-browse.gpg` with the trusted value. Stop if the repository or trusted key is unavailable. Never disable signature checks.

Place the verified key at `/etc/apt/keyrings/executor-browse.gpg`. Use exactly these fields in `/etc/apt/sources.list.d/executor-browse.sources`. Make both files readable by APT.

```text
Types: deb
URIs: https://executor.sh/browse/apt/
Suites: stable
Components: main
Architectures: amd64
Signed-By: /etc/apt/keyrings/executor-browse.gpg
```

Run `apt update` and require successful signature verification. Set `VERSION` to the selected release. In Bash, read the unique package name from that repository’s verified amd64 index. Stop on any error.

```sh
PACKAGE=$(
  set -eo pipefail
  /usr/lib/apt/apt-helper cat-file /var/lib/apt/lists/executor.sh_browse_apt_dists_stable_main_binary-amd64_Packages* |
    awk '/^Package: / {print $2}' | sort -u |
    awk 'END {if (NR != 1 || $0 !~ /^[a-z0-9][a-z0-9+.-]+$/) exit 1; print}'
)
```

Confirm the expected version and origin with `apt-cache policy "$PACKAGE"`, then run `apt install "$PACKAGE=$VERSION"`. Return to the regular user. Set `SQ=/usr/bin/executor-browse` for 0.2.5 and later or `SQ="/opt/$PACKAGE/malleable-browser"` for earlier releases. Set `SQ_ENTRY="/opt/$PACKAGE/sq"` for the bundled companion.

For either native install, run `"$SQ_ENTRY" --help` and check for `identities` before following the unified setup steps. Launch the app as the browser owner and let it supervise the daemon.

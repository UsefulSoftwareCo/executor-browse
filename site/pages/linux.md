## Install on Linux x86-64

These archives are for Executor Browse on x86-64. For an ARM64 companion, use the separate `sq` installer above.

Run as an unprivileged user with Chromium sandbox support. Even headless mode needs Chromium’s shared libraries. Resolve missing dependencies through the distribution’s package manager. Never disable the sandbox or change system security settings to make a launch work.

On Ubuntu systems that restrict unprivileged user namespaces, use the Executor Browse Debian package. It configures Chromium’s sandbox helper and installs a browser-specific AppArmor profile. If the archive reports a sandbox setup error, ask your administrator to install the package.

For a portable install, set `ARCHIVE` to the absolute path of the verified `executor-browse-linux.tar.gz`. Run these commands in a new permanent version directory and require every check to pass.

```sh
tar --no-same-owner -xzf "$ARCHIVE" &&
  (cd malleable-browser && sha256sum --check --quiet SHA256SUMS) &&
  ./malleable-browser/malleable-browser --version
```

The version command identifies the Chromium engine. Record the Executor Browse release from the signed catalog. Portable installs update manually.

<!-- ALPHA DESKTOP -->

**Local alpha desktop.** Create a private directory once with `ALPHA_HOME=$(mktemp -d "$HOME/.executor-browse-alpha.XXXXXXXX")`. Save its absolute path and set `ALPHA_HOME` to it on every launch. Keep `unused.json` absent to prevent inheriting sync settings. Run this from the installed version directory and confirm a new tab opens.

```sh
ALPHA_HOME=$(cd "${ALPHA_HOME:?}" && pwd -P) &&
  test ! -e "$ALPHA_HOME/unused.json" &&
  test ! -L "$ALPHA_HOME/unused.json" &&
  env -u MALLEABLE_SYNC_TOKEN MALLEABLE_CONFIG="$ALPHA_HOME/unused.json" \
    ./malleable-browser/malleable-browser --user-data-dir="$ALPHA_HOME/profile"
```

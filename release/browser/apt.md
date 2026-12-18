# Debian and Ubuntu amd64 releases

Build the shell, browser assets and Chromium release targets as described in the [release guide](README.md). Run these commands from the repository root, with `staging` set to a private build directory and `build` pointing to Chromium's output directory. Use the release version for the directory name.

```sh
version=0.2.5
release/browser/linux-package.sh --build "$build" \
  --out "$staging/builds/$version" --deb-out "$staging/debs"
release/browser/test-linux-package.sh "$staging/builds/$version/executor-browse-linux.tar.gz"
```

Omit `--deb-out` to build only the portable tar for the signed catalog. Its renderer smoke test needs an unprivileged account with working user namespaces. The Debian build additionally needs `dpkg-deb`, GNU `readelf` (binutils), Perl and Chromium's Debian amd64 sysroot. It packages the same files under `/opt/squishy-browser`, installs the Executor Browse desktop entry and exposes `/usr/bin/executor-browse`. Earlier launcher paths remain available for scripts. Only the Debian package assigns root ownership and mode 4755 to Chromium's sandbox helper. It enables Chromium's path-specific AppArmor profile on compatible systems.

The Debian package takes its minimum libc6 version from Chromium and the bundled `sq` companion. The companion builds separately, so its required glibc versions can exceed those in Chromium’s sysroot. Weak imports do not raise the minimum.

## Test the repository offline

On a non-root account with the browser dependencies, GnuPG and `apt-utils`, supply two builds in ascending version order and the newer build's tar. For the first release, use a separate disposable pair of test builds. Keep test builds out of the release inputs.

```sh
release/browser/test-apt.sh "$older_deb" "$newer_deb" "$newer_tar"
```

The test generates a temporary signing key, uses a local file repository, downloads and compares both versions, and simulates installation, upgrade and rollback against a private copy of the installed package list. It also verifies that APT rejects altered files. No system packages, keys, profiles or APT settings change.

## Stage a signed repository

Build the site first. Verify the production signing key against the independently recorded primary fingerprint below. Include every supported rollback version in the input directory. Keep each published package immutable and assign a new version for corrections.

```sh
fingerprint=384DE277E64BEDE8DED95CD28B58180F9F13B14B
release/browser/apt-repo.sh --out "$staging/public/browser/apt" \
  --fingerprint "$fingerprint" "$staging/debs"/*.deb
```

The output directory must be new. The script verifies both signatures and leaves the complete tree ready to stage at `https://executor.sh/browse/apt/`. Include the entire directory in the same site generation. The script does not publish it.

## Client setup and recovery

Existing installations can keep their source and key. Both endpoints serve the same signed indexes and packages. Configure only one source per machine.

For a new installation, verify the primary fingerprint of `executor-browse.gpg` against an independent trusted source. Place the verified public key at `/etc/apt/keyrings/executor-browse.gpg` and the matching `executor-browse.sources` at `/etc/apt/sources.list.d/executor-browse.sources`, both readable by APT. Check the source uses the HTTPS URL above, suite `stable`, component `main`, architecture `amd64` and that exact key path in `Signed-By`.

For a fresh installation only, run `apt update` and `apt install squishy-browser`. Run `executor-browse run` or `executor-browse run --headless` as the regular user. The portable launcher is `malleable-browser/executor-browse`. On earlier releases use `malleable-browser/malleable-browser` for portable installs or `/opt/squishy-browser/malleable-browser` for Debian.

When upgrading from 0.2.0, follow the [headless service migration instructions](updater/README.md#headless-user-services) while the old service is still running. Record the expected device and absolute profile path. Uninstall an unchanged generated unit with the old executable. Preserve customized units and overrides for manual migration. After upgrading, verify the device ID and the service’s profile path independently before reinstalling it. Use `host status --headless` only if the installed browser supports it. Stop if either value cannot be verified.

Before changing versions, stop the browser and any headless service. Back up the profile and host data together. Use `apt install --only-upgrade squishy-browser` to upgrade. To roll back, choose a retained version from `apt-cache policy squishy-browser` and run `apt install --allow-downgrades squishy-browser=VERSION`. Use `apt-mark hold squishy-browser` to stay on that version and `apt-mark unhold squishy-browser` to resume upgrades. Package rollback replaces binaries only.

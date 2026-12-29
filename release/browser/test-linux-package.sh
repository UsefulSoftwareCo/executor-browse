#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
if (( $# != 1 )); then
  echo "Usage: $0 <executor-browse-linux.tar.gz>" >&2
  exit 2
fi

work=$(mktemp -d /tmp/linux-package-test.XXXXXXXX)
trap 'rm -rf "$work"' EXIT
ulimit -c 0
tar -xzf "$1" --no-same-owner -C "$work"
cd "$work"
[[ $(find . -mindepth 1 -maxdepth 1 -printf '%P') == malleable-browser ]]
cd malleable-browser

# Verify every file, including files absent from the package's own manifest.
find . -type f ! -path ./SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > "$work/checksums"
cmp SHA256SUMS "$work/checksums"
find . -mindepth 1 -printf '%P\0' > "$work/files"
while IFS= read -r -d '' path; do
  if [[ -d $path && ! -L $path ]]; then
    case "$path" in
      locales|resources|resources/shell|resources/shell/*|resources/ublock) continue ;;
    esac
  fi
  [[ -f $path && ! -L $path ]] || { echo "Unexpected file type: $path" >&2; exit 1; }
  case "${path##*/}" in
    go|sqlite3|LICENSE.go) echo "Unexpected runtime: $path" >&2; exit 1 ;;
  esac
  case "$path" in
    NOTICE|LICENSE|LICENSE.chromium|LICENSE.ungoogled-chromium|THIRD_PARTY_NOTICES.html|SHA256SUMS) ;;
    chrome|chrome-sandbox|chrome_crashpad_handler|executor-browse|malleable-browser|squishy) ;;
    sq|resources/shell/*) ;;
    resources/ublock/ublock.crx|resources/ublock/ublock.json|resources/ublock/LICENSE.txt|resources/ublock/SOURCE.txt) ;;
    chrome_100_percent.pak|chrome_200_percent.pak|resources.pak|icudtl.dat|v8_context_snapshot.bin) ;;
    libEGL.so|libGLESv2.so|libvk_swiftshader.so|libvulkan.so.1|vk_swiftshader_icd.json|libqt[56]_shim.so) ;;
    locales/ar-XB*|locales/en-XA*) echo "Unexpected pseudolocale: $path" >&2; exit 1 ;;
    locales/*.pak)
      [[ $path =~ ^locales/[a-z]{2,3}(-[A-Z0-9]{2,3})?(_FEMININE|_MASCULINE|_NEUTER)?\.pak$ ]] || exit 1 ;;
    *) echo "Unexpected file: $path" >&2; exit 1 ;;
  esac
done < "$work/files"
for file in executor-browse malleable-browser squishy chrome sq; do
  [[ -s $file && -x $file && ! -u $file ]] || { echo "Invalid executable: $file" >&2; exit 1; }
done

env -i HOME="$work" PATH=/nonexistent ./sq --help > "$work/sq-help"
grep -qF 'Executor Browse' "$work/sq-help"
env -i HOME="$work" PATH=/nonexistent ./sq help click > "$work/sq-click"
grep -qF 'sq click' "$work/sq-click"
if grep -qiF 'squishy' "$work/sq-help" "$work/sq-click"; then
  echo "Old product name in the bundled sq help" >&2
  exit 1
fi

for file in resources/shell/index.html resources/ublock/{ublock.crx,ublock.json,SOURCE.txt} \
            NOTICE chrome_{100,200}_percent.pak resources.pak icudtl.dat v8_context_snapshot.bin \
            libEGL.so libGLESv2.so libvk_swiftshader.so libvulkan.so.1 vk_swiftshader_icd.json; do
  [[ -s $file ]] || { echo "Missing runtime file: $file" >&2; exit 1; }
done
grep -qF 'MIT License' LICENSE
grep -qF 'GNU GENERAL PUBLIC LICENSE' resources/ublock/LICENSE.txt
grep -qF 'The Chromium Authors' LICENSE.chromium
grep -qF 'The ungoogled-chromium Authors' LICENSE.ungoogled-chromium
grep -qF '<div class="license">' THIRD_PARTY_NOTICES.html
[[ ! -L locales && -x chrome-sandbox && ! -u chrome-sandbox && -x chrome_crashpad_handler && -s locales/en-US.pak ]]
if grep -Eq -- '--(no-sandbox|disable-[[:alnum:]-]*sandbox)' executor-browse; then
  echo "The launcher must leave Chromium's sandbox enabled" >&2
  exit 1
fi

# Probe argument boundaries through a symlink as used by /usr/bin/executor-browse.
cmp executor-browse malleable-browser
cmp executor-browse squishy
mkdir "$work/browser dir"
cp executor-browse "$work/browser dir/"
ln -s "$work/browser dir/executor-browse" "$work/executor-browse"
cat > "$work/browser dir/chrome" <<'PROBE'
#!/bin/sh
printf '%s\0' "$@"
PROBE
chmod +x "$work/browser dir/chrome"
check_args() {
  printf '%s\0' --squishy-local-backend "$@" > "$work/expected"
  "$work/executor-browse" "$@" > "$work/actual"
  cmp "$work/expected" "$work/actual"
}
check_args run --headless "--user-data-dir=$work/test profile"
check_args mcp token create --name "a * literal"

browser=$PWD/executor-browse
cd "$work"
run_browser() {
  local home
  home=$(mktemp -d "$work/home.XXXXXXXX")
  env -i HOME="$home" PATH=/usr/bin:/bin LANG=C.UTF-8 TMPDIR="$home" \
    timeout 90 "$browser" --user-data-dir="$home/profile" "$@"
}
version=$(run_browser --version)
echo "$version"
[[ $version =~ ^Executor[[:space:]]Browse[[:space:]]156\.[0-9]+\.[0-9]+\.[0-9]+($|[[:space:]]) ]]
# A local, public fixture exercises a real renderer without contacting a service.
dom=$(run_browser --headless=new --no-first-run --disable-background-networking \
  --disable-component-update --disable-sync --password-store=basic --dump-dom \
  'data:text/html,<title>Example Domain</title><body><script>document.body.textContent=6*7</script>')
grep -qF '<title>Example Domain</title></head><body>42</body>' <<< "$dom"
if grep -Eq '^node |^http://127\.0\.0\.1:' <<< "$dom"; then
  echo "Sidecar startup output leaked into --dump-dom" >&2
  exit 1
fi
echo 'Linux package smoke passed'

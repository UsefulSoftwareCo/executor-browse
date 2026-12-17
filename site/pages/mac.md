## Install on Apple silicon

These checks apply to Executor Browse on Apple silicon. Intel Macs can use the separate `sq` installer above.

Run `hdiutil verify Squishy-Browser.dmg`, then `hdiutil attach -readonly -nobrowse Squishy-Browser.dmg`. Set `APP` to the absolute path of the browser’s `.app` bundle on the newly mounted volume. Require all three checks to pass.

```sh
codesign --verify --deep --strict "$APP" &&
  spctl --assess --type execute "$APP" &&
  codesign --display --verbose=4 "$APP" 2>&1 | grep -Fx 'TeamIdentifier=A7SQ9BT93Y'
```

Check `sw_vers -productVersion` meets the minimum macOS version shown by `plutil -extract LSMinimumSystemVersion raw "$APP/Contents/Info.plist"`.

Copy the verified app to Applications as a complete bundle. Set `APP` to the absolute path of the **installed** bundle and repeat the checks on that copy. Detach the volume even if a check fails. Read the executable name from the verified bundle and check that the executable exists. Stop if any step fails.

```sh
EXECUTABLE=$(plutil -extract CFBundleExecutable raw "$APP/Contents/Info.plist") &&
  SQ="$APP/Contents/MacOS/$EXECUTABLE" &&
  test -x "$SQ"
```

For example, older builds use `/Applications/Squishy Browser.app/Contents/MacOS/Squishy Browser`.

<!-- ALPHA DESKTOP -->

**Local alpha desktop.** Create a private directory once with `ALPHA_HOME=$(mktemp -d "$HOME/.squishy-alpha.XXXXXXXX")`. Save its absolute path and set `ALPHA_HOME` to it on every launch. Keep `unused.json` absent to prevent inheriting sync settings. Launch as follows, confirm a new tab opens and update manually.

```sh
ALPHA_HOME=$(cd "${ALPHA_HOME:?}" && pwd -P) &&
  test ! -e "$ALPHA_HOME/unused.json" &&
  test ! -L "$ALPHA_HOME/unused.json" &&
  env -u MALLEABLE_SYNC_TOKEN MALLEABLE_CONFIG="$ALPHA_HOME/unused.json" \
    "$SQ" --user-data-dir="$ALPHA_HOME/profile"
```

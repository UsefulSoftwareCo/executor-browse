If `transportReady` is true but the device is missing from `connectedDevices`, ask the owner to check the Mac for a Keychain prompt. A headless service can also wait for this dialog. Leave the decision to the owner and check status again before signing in.

To check the bundled `sq` on native builds, set `SQ_ENTRY="$APP/Contents/Helpers/sq"` using the installed bundle. On older builds this resolves to `/Applications/Squishy Browser.app/Contents/Helpers/sq`.

Run `"$SQ_ENTRY" --help` and check for `identities` before following the unified preview steps. The app manages the bundled daemon.

Sparkle checks [appcast.xml](https://squishy.software/browser/appcast.xml) for signed desktop updates. Report an unavailable feed. Update headless services manually.

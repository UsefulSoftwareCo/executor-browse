## Private server for earlier alpha releases only

Require matching `linux-x64` and `hub-linux-x64` artifacts from one alpha release and Node.js 24 on the hub’s PATH. Verify both downloads as above. Extract the hub archive into a separate private directory. Use a dedicated browser profile.

1. Before starting the hub, require `ss -H -ltn 'sport = :7520'` to succeed with no rows. If the port is busy, stop setup and report the conflict. Leave the existing process alone.
2. Set `HUB_DIR` to the absolute path of the single extracted directory ending in `-hub`. Check that `"$HUB_DIR/${HUB_DIR##*/}"` is executable and run it as an unprivileged service with `PORT=7520` explicitly set. Inject separate random durable `BROWSER_TOKEN` and `BROWSER_ENCRYPTION_KEY` values through the server’s secret manager. Preserve them and `BROWSER_DATA_DIR` across updates. Keep secrets out of arguments, service definitions, chat and logs.
3. As the service user, run `ss -H -ltnp 'sport = :7520'`. Require a single listener on `127.0.0.1:7520` owned by the hub PID reported by the service manager. Run `curl -q --noproxy '*' --max-time 5 -i http://127.0.0.1:7520/healthz` without credentials and require HTTP 200 with `{"ok":true}`. If ownership or health is uncertain, stop before sending any token.
4. Run the alpha Linux browser as a separate service with only the hub token as `MALLEABLE_SYNC_TOKEN`. Set `PROFILE` to the dedicated absolute profile directory and `DEVICE` to a unique name of 1–128 ASCII letters, digits or `._:@-`. Launch the browser with `--headless=new --no-first-run --user-data-dir="$PROFILE" --malleable-device-id="$DEVICE" --malleable-device-role=headless --malleable-sync-url=ws://127.0.0.1:7520/v1/sync about:blank`.
5. Configure the server agent for `http://127.0.0.1:7520/mcp` with the hub bearer token. Call `browser_list_tabs` with `endpointId` set to `device:` followed by the chosen device name. Require that same endpoint in the result. Keep the dashboard, port and tab contents private.
6. To shut down, stop the browser and then the hub with their service manager. The hub handles SIGTERM with exit status 130. For systemd, set `SuccessExitStatus=130` on the hub. Update both downloads manually.

### Remote access to an alpha server

For work that must continue when a laptop sleeps, run the agent on the server. For remote control, verify the SSH host alias and run `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:17520:127.0.0.1:7520 HOST_ALIAS` on the client. While the tunnel is open, use `http://127.0.0.1:17520/mcp` with the hub bearer token from the client’s secret manager. Keep `BROWSER_ENCRYPTION_KEY` on the server. Verify the same endpoint as above.

Only connect an alpha desktop if the owner approves sharing browser control, signed-in sessions, history and bookmarks with everyone who has hub access. Use a fresh dedicated profile and a different device name. With the tunnel open, inject the hub token as `MALLEABLE_SYNC_TOKEN` through the secret manager. Start the alpha browser with `--user-data-dir="$PROFILE" --malleable-device-id="$DEVICE" --malleable-device-role=interactive --malleable-sync-url=ws://127.0.0.1:17520/v1/sync`.

Check `browser_list_tabs` on both endpoints. Have the owner sign in themselves. Some sites require a separate login on each device. Quit the desktop, close the tunnel and verify the server agent can still use the headless browser. Removing the sync settings and token injection leaves previously shared data in place.

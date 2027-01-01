"""Sites kept on one device, with a real desktop browser on each device.

Usage: python3 tests/local-sites-browser.py target/debug/sq /path/to/unpackaged/chrome

Two headless browsers, each with its own profile and its own sq. The browsers have no network, and
every sign-in is made up. The first device runs as the desktop app's companion, which keeps Google
by default. The second one keeps nothing. A packaged browser starts its own sq, so use a build
without one beside it.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from client_socket import ClientSocket
from devices import Device, pair

SQ, CHROME = (Path(arg).resolve() for arg in sys.argv[1:3])
GOOGLE, SHOP, NOTES = "google.com", "shop.test", "notes.test"
SAVE = """new Promise((done, fail) => {
  const open = indexedDB.open("app", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("kv").put(%s, "v");
  open.onerror = () => fail(open.error);
  open.onsuccess = () => { open.result.close(); done(); };
})"""


class Browser:
    def __init__(self, device):
        self.device, self.profile, self.calls = device, device.dir / "browser", 0
        self.start()

    def start(self):
        port_file = self.profile / "DevToolsActivePort"
        port_file.unlink(missing_ok=True)
        flags = ["--no-sandbox"] if os.environ.get("SQUISHY_E2E_NO_SANDBOX") == "1" else []
        self.log = open(self.device.dir / "browser.log", "ab")
        self.process = subprocess.Popen(
            [CHROME, "--headless=new", "--disable-gpu", "--no-first-run",
             "--no-default-browser-check", "--disable-background-networking",
             "--password-store=basic", "--use-mock-keychain", "--remote-debugging-port=0",
             "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
             f"--user-data-dir={self.profile}", "--malleable-device-role=interactive",
             f"--malleable-device-id={self.device.name}",
             f"--malleable-sync-url=http://127.0.0.1:{self.device.port}", *flags, "about:blank"],
            env=dict(HOME=str(self.device.dir), PATH="/usr/bin:/bin",
                     MALLEABLE_CONFIG=str(self.device.dir / "no-config.json"),
                     MALLEABLE_SYNC_TOKEN=self.device.token_file.read_text().strip()),
            stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log)
        deadline = time.monotonic() + 60
        while not (port_file.exists() and "\n" in port_file.read_text()):
            log = (self.device.dir / "browser.log").read_text()[-1500:]
            assert self.process.poll() is None and time.monotonic() < deadline, log
            time.sleep(0.1)
        port, path = port_file.read_text().split("\n")[:2]
        self.cdp = ClientSocket(port, path=path)

    def call(self, method, page=None, **params):
        self.calls += 1
        call = self.calls
        message = {"id": call, "method": method, "params": params}
        self.cdp.send(dict(message, sessionId=page) if page else message)
        while (reply := self.cdp.receive()).get("id") != call:
            if reply.get("method") == "Fetch.requestPaused":
                # Every page of every site is this empty one.
                self.calls += 1
                self.cdp.send({"id": self.calls, "method": "Fetch.fulfillRequest",
                               "sessionId": reply["sessionId"],
                               "params": {"requestId": reply["params"]["requestId"],
                                          "responseCode": 200, "body": ""}})
        assert "error" not in reply, reply
        return reply["result"]

    def save_database(self, site, value):
        """A page of the site saves `value` in IndexedDB."""
        target = self.call("Target.createTarget", url="about:blank")["targetId"]
        page = self.call("Target.attachToTarget", targetId=target, flatten=True)["sessionId"]
        self.call("Fetch.enable", page)
        self.call("Page.navigate", page, url=f"https://{site}/")
        result = self.call("Runtime.evaluate", page, awaitPromise=True,
                           expression=SAVE % json.dumps(value))
        assert "exceptionDetails" not in result, result
        self.call("Target.closeTarget", targetId=target)

    def stop(self):
        self.call("Browser.close")
        self.process.wait(20)
        self.log.close()

    def sign_in(self, site, value):
        self.call("Storage.setCookies", cookies=[{
            "name": "session", "value": value, "domain": "." + site, "path": "/", "secure": True,
            "httpOnly": True, "expires": time.time() + 86400}])

    def session(self, site):
        return next((c["value"] for c in self.call("Storage.getCookies")["cookies"]
                     if c["domain"] == "." + site and c["name"] == "session"), None)

    def sees(self, site, value):
        self.device.wait(lambda: self.session(site) == value, f"browser: {site} is not {value}", 40)


def settled(*browsers):
    """Everything sent before this point has arrived: a marker went from each browser to all."""
    stamp = str(time.monotonic())
    for browser in browsers:
        marker = f"marker-{browser.device.name}.test"
        browser.sign_in(marker, stamp)
        for other in browsers:
            other.sees(marker, stamp)


def has_database(device, site):
    """Whether this device's sq has the site's IndexedDB, with every file it names."""
    hashes = [f["sha256"] for origin in (device.site(site) or {}).get("origins", [])
              for f in (origin.get("nativeIndexedDb") or {}).get("files", [])]
    return bool(hashes) and not device.api("POST", "/v1/blobs/missing", {"hashes": hashes})["missing"]


def signed_in(browser, **expected):
    for site, value in ((GOOGLE, expected["google"]), (SHOP, expected["shop"])):
        assert browser.session(site) == value, (browser.device.name, site, browser.session(site))


with tempfile.TemporaryDirectory() as root:
    devices, browsers = [], []
    try:
        for name in ("laptop", "desk"):
            devices.append(Device(root, name, SQ, app=name == "laptop"))
        pair(*devices)
        for device in devices:
            browsers.append(Browser(device))
        laptop, desk = browsers

        laptop.sign_in(GOOGLE, "laptop-1")
        laptop.sign_in(SHOP, "laptop-1")
        desk.sees(SHOP, "laptop-1")
        settled(laptop, desk)
        signed_in(desk, google=None, shop="laptop-1")
        assert laptop.device.site(GOOGLE) is None and laptop.device.secrets(GOOGLE) == 0
        laptop.save_database(NOTES, "laptop-1")
        laptop.device.wait(lambda: has_database(laptop.device, NOTES), "no database", 40)
        laptop.save_database(GOOGLE, "laptop-1")
        settled(laptop, desk)
        assert not has_database(laptop.device, GOOGLE)
        print("ok: a shop sign-in syncs, a Google sign-in stays in this browser")

        desk.sign_in(GOOGLE, "desk-1")
        desk.device.sees(GOOGLE, "desk-1")
        settled(laptop, desk)
        signed_in(laptop, google="laptop-1", shop="laptop-1")
        print("ok: Google from the other device does not replace the one here")

        laptop.device.api("POST", "/v1/hosting/local-sites", {"sites": [SHOP, NOTES]})
        settled(laptop, desk)
        signed_in(laptop, google="laptop-1", shop="laptop-1")
        signed_in(desk, google="desk-1", shop="laptop-1")
        for site in (SHOP, NOTES):
            assert laptop.device.site(site) is None and laptop.device.secrets(site) == 0
        laptop.sign_in(SHOP, "laptop-2")
        desk.sign_in(SHOP, "desk-2")
        settled(laptop, desk)
        signed_in(laptop, google="laptop-1", shop="laptop-2")
        signed_in(desk, google="desk-1", shop="desk-2")
        print("ok: another site can be kept, and nobody is signed out")

        laptop.stop()
        laptop.start()
        settled(laptop, desk)
        signed_in(laptop, google="laptop-1", shop="laptop-2")
        signed_in(desk, google="desk-1", shop="desk-2")
        print("ok: it holds after the browser restarts")

        laptop.device.api("POST", "/v1/hosting/local-sites", {"google": False, "sites": []})
        for site, value in ((GOOGLE, "laptop-1"), (SHOP, "laptop-2")):
            desk.sees(site, value)
        settled(laptop, desk)
        signed_in(laptop, google="laptop-1", shop="laptop-2")
        for site in (GOOGLE, NOTES):
            laptop.device.wait(lambda: has_database(laptop.device, site), f"no database of {site}", 40)
        print("ok: released sites sync again, and the sign-in used here wins")

        laptop.device.api("POST", "/v1/hosting/local-sites", {"google": True, "sites": [SHOP]})
        settled(laptop, desk)
        for site in (GOOGLE, SHOP):
            laptop.sign_in(site, "laptop-3")
        settled(laptop, desk)
        signed_in(desk, google="laptop-1", shop="laptop-2")
        laptop.stop()
        laptop.device.api("POST", "/v1/hosting/local-sites", {"google": False, "sites": []})
        laptop.start()
        for site in (GOOGLE, SHOP):
            desk.sees(site, "laptop-3")
        settled(laptop, desk)
        signed_in(laptop, google="laptop-3", shop="laptop-3")
        print("ok: so do sites released while the browser was closed")
    finally:
        for running in (*browsers, *devices):
            if running.process.poll() is None:
                running.process.kill()
                running.process.wait()

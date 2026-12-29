"""Sites kept on one device, between real sq daemons with made-up sign-ins.

Usage: python3 tests/local-sites.py target/debug/sq [another sq for the other device]

The first device runs as the desktop app's companion, which keeps Google by default. The other
device can be an older release that knows nothing about the choice.
"""
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parent))
from client_socket import ClientSocket

APP = Path(sys.argv[1]).resolve()
OTHER = Path(sys.argv[2] if len(sys.argv) > 2 else sys.argv[1]).resolve()
KEPT = ("google.com", "google.co.uk", "youtube.com")
SHARED = "shop.test"


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Device:
    def __init__(self, root, name, binary, app):
        self.dir = Path(root, name)
        self.dir.mkdir()
        self.name, self.binary, self.app, self.port = name, binary, app, free_port()
        self.start()

    def start(self, binary=None):
        self.binary = binary or self.binary
        args = [str(self.binary), "--port", str(self.port), "--data-dir", str(self.dir), "serve",
                "--no-browser"]
        if self.app:
            control = self.dir / "control.token"
            if not control.exists():
                control.write_text("t" * 43)
                control.chmod(0o600)
            args += ["--sidecar", "--control-token-file", str(control)]
            self.token_file = control
        else:
            self.token_file = self.dir / "local.token"
        env = dict(HOME=str(self.dir), PATH="/usr/bin:/bin", SQUISHY_P2P_LOOPBACK="1",
                   TOKIO_WORKER_THREADS="2", SQUISHY_NAME=self.name)
        self.log = open(self.dir / "test.log", "ab")
        # A sidecar ends with its parent's pipe.
        self.process = subprocess.Popen(args, env=env, stdin=subprocess.PIPE, stdout=self.log,
                                        stderr=self.log)
        self.wait(self.ready, "start")

    def ready(self):
        assert self.process.poll() is None, (self.dir / "test.log").read_text()[-2000:]
        try:
            return self.api("GET", "/v1/status")["ok"]
        except (OSError, urllib.error.URLError):
            return False

    def stop(self):
        self.process.stdin.close()
        self.process.terminate()
        self.process.wait(15)
        self.log.close()

    def api(self, method, path, body=None):
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}", method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers={"Content-Type": "application/json",
                     "Authorization": f"Bearer {self.token_file.read_text().strip()}"})
        with urllib.request.urlopen(request, timeout=15) as r:
            return json.load(r)

    def wait(self, check, what, timeout=25):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if check():
                return
            time.sleep(0.1)
        raise AssertionError(f"{self.name}: {what}\n" + (self.dir / "test.log").read_text()[-1500:])

    def site(self, site):
        try:
            return self.api("GET", f"/v1/sites/{site}")
        except urllib.error.HTTPError as e:
            assert e.code == 404, e.code
            return None

    def session(self, site):
        found = self.site(site)
        return found["cookies"][0]["value"] if found and found["cookies"] else None

    def sees(self, site, value):
        self.wait(lambda: self.session(site) == value, f"{site} is not {value}")

    def secrets(self, text):
        """Whether any saved file still holds `text`, or any row the site."""
        db = sqlite3.connect(f"file:{self.dir}/sync.sqlite3?mode=ro", uri=True)
        try:
            return sum(db.execute(f"SELECT COUNT(*) FROM {table} WHERE site_key = ?", (text,)).fetchone()[0]
                       for table in ("cookies", "origin_storage", "site_bundles", "site_conflicts"))
        finally:
            db.close()


class Browser:
    """What a desktop browser says to its companion."""

    def __init__(self, device, kind="native"):
        self.device, self.base = device, {}
        self.ws = ClientSocket(device.port, device.token_file.read_text().strip())
        self.ws.send({"tag": "Hello", "protocolVersion": 1, "clientId": f"{device.name}-browser",
                      "clientKind": kind, "deviceName": device.name,
                      "capabilities": ["site-bundles", "flush", "apply-bundle", "bookmarks",
                                       "history"],
                      "vaultBindings": [{"contextId": "default", "vaultId": "personal"}]})
        self.welcome = self.ws.until("Welcome")

    def sign_in(self, site, value):
        head = self.device.site(site)
        base = (head["epoch"], head["nodeId"]) if head else self.base.get(site, (0, ""))
        self.ws.send({
            "tag": "SiteBundlePush", "requestId": "push", "vaultId": "personal", "siteKey": site,
            "baseEpoch": base[0], "baseNodeId": base[1],
            "cookies": [{"name": "session", "value": value, "domain": "." + site, "path": "/",
                         "secure": True, "httpOnly": True}],
            "origins": [{"origin": "https://" + site, "localStorage": {"v": value}, "indexedDb": []}],
            "opfsManifests": []})
        reply = self.ws.until("SiteBundleApplied")
        assert reply["applied"], reply
        assert reply["epoch"] > base[0], (reply, base)
        self.base[site] = (reply["epoch"], reply["nodeId"])


def pair(host, guest):
    host.api("POST", "/v1/hosting/enabled", {"enabled": True})
    guest.api("POST", "/v1/hosting/enabled", {"enabled": True})
    code = host.api("POST", "/v1/hosting/pair", {})["code"]
    guest.api("POST", "/v1/hosting/connect", {"code": code})
    for d in (host, guest):
        d.wait(lambda: any(p["connected"] for p in d.api("GET", "/v1/peers")["peers"]), "pairing")


def settled(*devices):
    """Everything sent before this point has arrived: a marker made a round trip."""
    stamp = str(time.monotonic())
    for d in devices:
        marker = f"marker-{d.name}.test"
        browser = Browser(d)
        browser.sign_in(marker, stamp)
        browser.ws.close()
        for other in devices:
            other.sees(marker, stamp)


with tempfile.TemporaryDirectory() as root:
    devices = []
    try:
        # The app's first run with this version, on data saved by the version before it.
        laptop = Device(root, "laptop", OTHER, app=False)
        devices.append(laptop)
        browser = Browser(laptop)
        for site in (*KEPT, SHARED):
            browser.sign_in(site, "laptop-1")
        browser.ws.close()
        desk = Device(root, "desk", OTHER, app=False)
        devices.append(desk)
        pair(laptop, desk)
        for site in (*KEPT, SHARED):
            desk.sees(site, "laptop-1")
        laptop.stop()
        laptop.app = True
        laptop.start(APP)
        status = laptop.api("GET", "/v1/hosting/status")
        assert status["localSites"] == {"google": True, "sites": []}, status["localSites"]
        for site in KEPT:
            assert laptop.site(site) is None and laptop.secrets(site) == 0, site
        assert laptop.session(SHARED) == "laptop-1"
        print("ok: updating erases the saved Google copy and nothing else")

        settled(laptop, desk)
        for site in KEPT:
            assert desk.session(site) == "laptop-1", site
        print("ok: the other device is not signed out")

        browser = Browser(laptop)
        assert set(KEPT) <= set(browser.welcome["localSites"])
        browser.sign_in("google.com", "laptop-2")
        browser.sign_in("google.com", "laptop-3")
        browser.sign_in(SHARED, "laptop-2")
        desk.sees(SHARED, "laptop-2")
        settled(laptop, desk)
        assert desk.session("google.com") == "laptop-1" and laptop.site("google.com") is None
        print("ok: a kept site does not leave, even from a browser that offers it")

        theirs = Browser(desk, "extension")
        theirs.sign_in("google.com", "desk-1")
        theirs.sign_in("youtube.com", "desk-1")
        theirs.sign_in(SHARED, "desk-2")
        laptop.sees(SHARED, "desk-2")
        settled(laptop, desk)
        for site in ("google.com", "youtube.com"):
            assert laptop.site(site) is None and laptop.secrets(site) == 0, site
        print("ok: a copy from the other device is refused")

        for restarted in (laptop, desk):
            restarted.stop()
            restarted.start()
            for d in (laptop, desk):
                d.wait(lambda: any(p["connected"] for p in d.api("GET", "/v1/peers")["peers"]),
                       "reconnect", 40)
            settled(laptop, desk)
        assert laptop.site("google.com") is None and desk.session("google.com") == "desk-1"
        print("ok: both hold after a restart")

        reply = laptop.api("POST", "/v1/hosting/local-sites", {"sites": ["https://www.shop.test/x"]})
        assert reply["localSites"] == {"google": True, "sites": [SHARED]}, reply
        assert laptop.site(SHARED) is None
        settled(laptop, desk)
        assert desk.session(SHARED) == "desk-2"
        for bad in ({"sites": ["not a site"]}, {"google": "yes"}):
            try:
                laptop.api("POST", "/v1/hosting/local-sites", bad)
                raise AssertionError(bad)
            except urllib.error.HTTPError as e:
                assert e.code in (400, 422), e.code
        print("ok: any site can be kept, and nobody is signed out")

        browser = Browser(laptop)
        browser.sign_in("google.com", "laptop-4")
        laptop.api("POST", "/v1/hosting/local-sites", {"google": False, "sites": []})
        sites = browser.ws.until("LocalSites")["sites"]
        assert sites == [], sites
        browser.sign_in("google.com", "laptop-4")
        browser.sign_in(SHARED, "laptop-4")
        for site in ("google.com", SHARED):
            desk.sees(site, "laptop-4")
        print("ok: a released site syncs again, and the sign-in used here wins")
    finally:
        for d in devices:
            if d.process.poll() is None:
                d.process.kill()
                d.process.wait()

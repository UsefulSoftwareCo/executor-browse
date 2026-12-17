"""Exercise installed sq binaries with isolated profiles and no external network.

Usage: python3 tests/pairing.py [path/to/sq]   (default: target/debug/sq)
"""
import base64
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid

SOURCE = Path(sys.argv[1] if len(sys.argv) > 1 else
              Path(__file__).resolve().parents[1] / "target/debug/sq").resolve()
HEALTH = {"ok": True, "protocolVersion": 1, "authRequired": True}
SITE = "squishy.test"


class ClientSocket:
    """Minimal stdlib RFC 6455 client for `/v1/client/ws` (unfragmented text frames only)."""

    def __init__(self, port, token):
        self.sock = socket.create_connection(("127.0.0.1", int(port)), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((f"GET /v1/client/ws HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
                           f"Authorization: Bearer {token}\r\nUpgrade: websocket\r\n"
                           f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
                           "Sec-WebSocket-Version: 13\r\n\r\n").encode())
        self.buf = b""
        while b"\r\n\r\n" not in self.buf:
            chunk = self.sock.recv(4096)
            assert chunk, "connection closed during the WebSocket handshake"
            self.buf += chunk
        head, self.buf = self.buf.split(b"\r\n\r\n", 1)
        assert head.startswith(b"HTTP/1.1 101"), head

    def send(self, msg):
        data = json.dumps(msg).encode()
        n = len(data)
        if n < 126:
            size = bytes([0x80 | n])
        elif n < 1 << 16:
            size = bytes([0x80 | 126]) + n.to_bytes(2, "big")
        else:
            size = bytes([0x80 | 127]) + n.to_bytes(8, "big")
        mask = os.urandom(4)
        self.sock.sendall(b"\x81" + size + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def read(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            assert chunk, "WebSocket closed"
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def until(self, tag):
        while True:
            b0, b1 = self.read(2)
            n = b1 & 0x7F
            if n >= 126:
                n = int.from_bytes(self.read(2 if n == 126 else 8), "big")
            payload, opcode = self.read(n), b0 & 0x0F
            assert opcode != 8, "WebSocket closed"
            if opcode == 1:
                msg = json.loads(payload)
                assert msg.get("tag") != "Error", msg
                if msg.get("tag") == tag:
                    return msg

    def close(self):
        self.sock.close()


class Device:
    def __init__(self, root, name):
        self.home = Path(root, name)
        self.home.mkdir()
        self.env = dict(HOME=str(self.home), PATH="/usr/bin:/bin", SQUISHY_P2P_LOOPBACK="1",
                        TOKIO_WORKER_THREADS="2", SQUISHY_NAME=name)
        self.binary = self.home / ".local/bin/sq"
        self.device = str(uuid.uuid4())
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            self.port = str(listener.getsockname()[1])

    def run(self, *args, stdin="", ok=True):
        result = subprocess.run([SOURCE if args[0] == "install" else self.binary,
                                 "--port", self.port, *args], cwd=self.home, env=self.env,
                                input=stdin, text=True, capture_output=True, timeout=45)
        assert (result.returncode == 0) == ok, (args[0], result.stdout, result.stderr)
        return result.stdout

    def token(self):
        return (self.home / ".squishy/local.token").read_text().strip()

    def request(self, method, path, body=None, headers=None, auth=True):
        data = None if body is None else json.dumps(body).encode()
        headers = {"Content-Type": "application/json", **(headers or {})}
        if auth:
            headers["Authorization"] = f"Bearer {self.token()}"
        return urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data,
                                      method=method, headers=headers)

    def api(self, method, path, body=None):
        """Call the daemon the way the extension does: loopback Host plus the bearer token."""
        with urllib.request.urlopen(self.request(method, path, body), timeout=10) as r:
            return r.status, (json.load(r) if r.status != 204 else None)

    def health(self):
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/v1/health", timeout=4) as r:
            return json.load(r)

    def peers(self):
        return self.api("GET", "/v1/peers")[1]["peers"]

    def browsers_running(self):
        return any(b["running"] for b in self.api("GET", "/v1/status")[1]["browsers"])

    def expect(self, name, connected):
        deadline = time.monotonic() + 22
        while time.monotonic() < deadline:
            links = [p for p in self.peers() if not p["revoked"]]
            if any(p["name"] == name and p["connected"] == connected for p in links):
                return
            time.sleep(0.15)
        raise AssertionError((name, connected, links))

    def rejected(self, code, method, path, headers=None, auth=True):
        try:
            urllib.request.urlopen(self.request(method, path, headers=headers, auth=auth), timeout=3)
        except urllib.error.HTTPError as e:
            assert e.code == code, (path, e.code)
            return
        raise AssertionError(path)

    def site(self):
        try:
            return self.api("GET", f"/v1/sites/{SITE}")[1]
        except urllib.error.HTTPError as e:
            assert e.code == 404, e.code
            return {"epoch": 0, "nodeId": "", "cookies": [], "origins": [], "opfsManifests": []}

    def upload_cookie(self, name, value):
        """Push the cookie the way the extension does: a whole-site bundle on the current head."""
        site = self.site()
        cookies = [c for c in site["cookies"] if c["name"] != name]
        cookies.append({"name": name, "value": value, "domain": SITE, "path": "/"})
        ws = ClientSocket(self.port, self.token())
        try:
            ws.send({"tag": "Hello", "protocolVersion": 1, "clientId": self.device,
                     "clientKind": "extension", "deviceName": f"{self.home.name} browser",
                     "capabilities": ["site-bundles", "flush", "apply-bundle", "bookmarks", "history"],
                     "vaultBindings": [{"contextId": "default", "vaultId": "personal"}]})
            ws.until("Welcome")
            ws.send({"tag": "SiteBundlePush", "requestId": "push", "vaultId": "personal",
                     "siteKey": SITE, "baseEpoch": site["epoch"], "baseNodeId": site["nodeId"],
                     "cookies": cookies, "origins": site["origins"],
                     "opfsManifests": site["opfsManifests"]})
            applied = ws.until("SiteBundleApplied")
        finally:
            ws.close()
        assert applied["applied"] and "conflictId" not in applied, applied
        # Desktop installs never start Chromium just because cookies arrived.
        assert not self.browsers_running()

    def cookies(self):
        _, reply = self.api("GET", "/v1/cookies?domain=squishy.test&values=true")
        return reply["cookies"]

    def expect_cookie(self, name, value):
        deadline = time.monotonic() + 22
        while time.monotonic() < deadline:
            cookies = self.cookies()
            if any(c["name"] == name and c.get("value") == value for c in cookies):
                return
            time.sleep(0.15)
        raise AssertionError((name, value, cookies))


with tempfile.TemporaryDirectory() as root:
    a, b, c = Device(root, "laptop"), Device(root, "server"), Device(root, "desk")
    try:
        for device in (a, b):
            output = device.run("install", "--agent", "none", "--no-modify-path")
            assert "sq-pair:" not in output
            # Only the minimal health probe is public; everything else needs the token.
            assert device.health() == HEALTH, device.health()
            assert (device.home / ".squishy/local.token").stat().st_mode & 0o777 == 0o600
            assert device.peers() == []
            assert not device.browsers_running()
            assert device.api("GET", "/v1/status")[1]["version"] == device.run("--version").split()[1]
            assert device.api("GET", "/v1/sites")[0] == 200
            device.rejected(401, "GET", "/v1/status", auth=False)
            device.rejected(401, "POST", "/v1/hosting/pair", auth=False)
            device.rejected(401, "GET", "/v1/sites", auth=False)
            device.rejected(403, "GET", "/v1/status", {"Host": "squishy.example"})
            # Stopping the managed service needs its private per-run key as well.
            device.rejected(403, "POST", "/v1/service/stop")
            assert json.loads(device.run("cookies", "--domain", "squishy.test"))["cookies"] == []
        code = b.run("pair").strip()
        assert code.startswith("sq-pair:") and "\n" not in code
        b.run("join", code, ok=False)
        a.run("join", stdin="invalid", ok=False)
        assert "Connected to server" in a.run("join", code)
        a.run("join", stdin=code, ok=False)
        a.expect("server", True)
        b.expect("laptop", True)

        # One command installs a fresh machine and pairs it with the server.
        code = b.run("pair").strip()
        c.run("install", "--join", "not-a-code", ok=False)
        assert not c.binary.exists()
        output = c.run("install", "--agent", "none", "--no-modify-path", "--join", code)
        assert code not in output and "Connected to server" in output, output
        assert "Paired with server" in output, output
        c.expect("server", True)
        b.expect("desk", True)
        c.run("uninstall")
        desk = next(p for p in b.peers() if p["name"] == "desk")
        b.run("revoke", desk["nodeId"])

        a.upload_cookie("from_laptop", "1")
        b.expect_cookie("from_laptop", "1")
        b.upload_cookie("from_server", "2")
        a.expect_cookie("from_server", "2")
        assert "from_server" in a.run("cookies", "--domain", "squishy.test", "--values")

        b.run("stop")
        a.expect("server", False)
        a.upload_cookie("while_offline", "3")
        b.run("start")
        b.expect("laptop", True)
        a.expect("server", True)
        b.expect_cookie("while_offline", "3")

        b.run("restart")
        a.expect("server", True)

        peer = next(p for p in json.loads(b.run("peers"))["peers"] if p["name"] == "laptop")
        b.run("revoke", peer["nodeId"])
        a.expect("server", False)
        assert not [p for p in b.peers() if not p["revoked"]]
        b.run("stop")
        b.run("start")
        assert not [p for p in json.loads(b.run("peers"))["peers"] if not p["revoked"]]
        print("Pair, one-command install and join, replay rejection, cookie sync, offline catch-up, reconnect, restart, "
              "bearer authorization and revocation passed")
    finally:
        for device in (a, b, c):
            if device.binary.exists():
                device.run("uninstall")

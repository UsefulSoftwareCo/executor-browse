# Copyright 2026 The Malleable Authors
# Use of this source code is governed by the MIT license in the LICENSE file.

"""Two disposable headless browsers in one isolated Linux network namespace.

Run with a packaged Squishy (including its matching sq) and OpenSSL installed:

sudo unshare --net sh -ec '
  ip link set lo up
  ip link add sq-lan type dummy
  ip addr add 192.168.90.10/24 dev sq-lan
  ip addr add 192.168.90.11/24 dev sq-lan
  ip link set sq-lan up
  exec setpriv --reuid="$SUDO_UID" --regid="$SUDO_GID" --clear-groups python3 "$@"
' sh browser/chromium/tools/e2e-lan-sync.py /path/to/malleable-browser/squishy
"""

import argparse
import base64
import hashlib
import http.server
import json
import os
import select
import socket
import socketserver
import ssl
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path

HOST = "192.168.90.10"
CLIENT = "192.168.90.11"
HOST_PORT = 8201
CLIENT_PORT = 8202


class PortForward(socketserver.BaseRequestHandler):
    """Each client dials its own MCP port. Relay bytes unchanged to the host port."""

    def handle(self):
        try:
            with socket.create_connection(
                (HOST, HOST_PORT), timeout=5, source_address=(CLIENT, 0)
            ) as remote:
                sockets = (self.request, remote)
                while True:
                    for sender in select.select(sockets, [], [])[0]:
                        data = sender.recv(65536)
                        if not data:
                            return
                        (remote if sender is self.request else self.request).sendall(data)
        except (ConnectionError, TimeoutError):
            return


class Page(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(b"<!doctype html><title>LAN fixture</title><h1>LAN fixture</h1>")

    def log_message(self, *args):
        pass


@contextmanager
def serving(server):
    with server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


def until(label, condition):
    deadline = time.monotonic() + 45
    while not condition():
        if time.monotonic() >= deadline:
            raise TimeoutError(label)
        time.sleep(0.25)


class Browser:
    def __init__(self, binary, root, name, port, flags):
        self.binary = binary
        self.home = root / name
        self.home.mkdir(mode=0o700)
        self.name, self.port, self.flags = name, port, flags
        self.env = {
            "HOME": str(self.home),
            "TMPDIR": str(self.home),
            "PATH": "/usr/bin:/bin",
            "XDG_DATA_HOME": str(self.home / "data"),
            "MALLEABLE_CONFIG": str(self.home / "empty.json"),
            "SQUISHY_DEVICE_ID": name,
            "SQUISHY_MCP_PORT": str(port),
        }

    def cli(self, *args, code=None):
        if self.process.poll() is not None:
            raise RuntimeError(f"{self.name} stopped with {self.process.returncode}")
        result = subprocess.run(
            [self.binary, *args],
            env=self.env,
            capture_output=True,
            check=False,
            input=(code + "\n").encode() if code else None,
            timeout=25,
        )
        if result.returncode:
            raise RuntimeError(f"{self.name} {args[0]} failed ({result.returncode})")
        return json.loads(result.stdout)

    def status(self):
        return self.cli("host", "status", "--headless")

    def ready(self):
        if self.process.poll() is not None:
            raise RuntimeError(f"{self.name} failed to launch ({self.process.returncode})")
        if not any(self.home.rglob("control.sock")):
            return False
        status = self.status()
        return status["transportReady"] and any(
            d["deviceId"] == self.name and d.get("supportsCommands")
            for d in status["connectedDevices"]
        )

    @contextmanager
    def running(self):
        self.process = subprocess.Popen(
            [
                self.binary,
                "run",
                "--headless",
                "--no-first-run",
                "--disable-background-networking",
                "--disable-component-update",
                "--use-mock-keychain",
                "--password-store=basic",
                *self.flags,
                "about:blank",
            ],
            env=self.env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            until(self.name + " startup", self.ready)
            yield self
        finally:
            self.process.terminate()
            try:
                self.process.wait(20)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
                raise

    @contextmanager
    def terminal(self):
        issued = self.cli("mcp", "token", "create", "--name", "lan-test")

        def sq(*args):
            result = subprocess.run(
                [self.binary.with_name("sq"), *args],
                timeout=30,
                capture_output=True,
                check=False,
                env=dict(
                    self.env,
                    SQ_TOKEN=issued["token"],
                    SQ_MCP_URL=f"http://127.0.0.1:{self.port}/mcp",
                ),
            )
            if result.returncode:
                raise RuntimeError(f"{self.name} sq {args[0]} failed ({result.returncode})")
            return result.stdout.strip()

        try:
            yield sq
        finally:
            try:
                sq("end")
            finally:
                self.cli("mcp", "token", "revoke", issued["clientId"])


def listener_pin():
    pem = ssl.get_server_certificate((HOST, HOST_PORT), timeout=5)
    public = subprocess.check_output(["openssl", "x509", "-pubkey", "-noout"], input=pem.encode())
    der = subprocess.check_output(["openssl", "pkey", "-pubin", "-outform", "DER"], input=public)
    return base64.urlsafe_b64encode(hashlib.sha256(der).digest()).rstrip(b"=").decode()


def online(host, client):
    def connected():
        return client.status().get("remoteOnline") and all(
            {
                d["deviceId"]
                for d in peer.status()["connectedDevices"]
                if d.get("online") and d.get("supportsCommands")
            }
            == {host.name, client.name}
            for peer in (host, client)
        )

    until("both devices online", connected)


def pair(host, client):
    invitation = host.cli("pair")
    assert invitation["host"] == HOST
    assert invitation["code"].partition(".")[2] == listener_pin()
    assert client.cli("connect", HOST, "--pair-code-stdin", code=invitation["code"])["ok"]
    online(host, client)
    assert not host.status()["pairingActive"]
    assert host.status()["pairedDevices"] == [{"deviceId": client.name, "address": CLIENT}]


def exchange(host, client, url):
    with host.terminal() as office, client.terminal() as laptop:
        for command, device in [(office, client.name), (laptop, host.name)]:
            opened = json.loads(command("--device", device, "open", url))
            assert opened["endpointId"] == "device:" + device
            command("wait", "--text", "LAN fixture")
        office("eval", 'localStorage.setItem("lan-test","from-client")')
        until(
            "sync to host",
            lambda: laptop("eval", 'localStorage.getItem("lan-test")') == b"from-client",
        )
        laptop("eval", 'localStorage.setItem("lan-test","from-host")')
        until(
            "sync to client",
            lambda: office("eval", 'localStorage.getItem("lan-test")') == b"from-host",
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument(
        "--no-sandbox", action="store_true", help="For sandbox-restricted isolated CI only"
    )
    args = parser.parse_args()
    if (
        not __debug__
        or os.getuid() == 0
        or {name for _, name in socket.if_nameindex()} != {"lo", "sq-lan"}
    ):
        parser.error("Run unprivileged, with assertions enabled, in a private sq-lan namespace")
    flags = ["--no-sandbox"] if args.no_sandbox else []
    with tempfile.TemporaryDirectory(prefix="sq-lan-") as tmp:
        host = Browser(args.binary.resolve(), Path(tmp), "office", HOST_PORT, flags)
        client = Browser(args.binary.resolve(), Path(tmp), "laptop", CLIENT_PORT, flags)
        with (
            serving(socketserver.ThreadingTCPServer((HOST, CLIENT_PORT), PortForward)),
            serving(http.server.ThreadingHTTPServer(("127.0.0.1", 0), Page)) as fixture,
            client.running(),
        ):
            url = f"http://127.0.0.1:{fixture.server_port}/"
            with host.running():
                assert HOST in host.status()["localAddresses"]
                assert host.cli("host", "enable", "--host-ip", HOST)["ok"]
                assert host.status()["hostUrl"] == f"https://{HOST}:{HOST_PORT}"
                pin = listener_pin()
                pair(host, client)
                print("PASS LAN pairing and certificate pin", flush=True)
                exchange(host, client, url)
                print("PASS cross-device commands and bidirectional sync", flush=True)
            with host.running():
                online(host, client)
                assert listener_pin() == pin
                print("PASS host restart and automatic reconnect", flush=True)
                assert host.cli("host", "revoke", client.name)["ok"]
                until("revocation", lambda: client.status().get("remoteRejected"))
                assert not host.status()["pairedDevices"]
                assert client.cli("host", "disconnect")["ok"]
                pair(host, client)
                print("PASS revocation, disconnect and re-pair", flush=True)


if __name__ == "__main__":
    main()

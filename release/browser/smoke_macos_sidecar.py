"""Start the packaged Mac browser and require its own authenticated native connection."""

from contextlib import closing, suppress
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import time


def get(port, path, headers):
    with closing(HTTPConnection("127.0.0.1", port, timeout=2)) as connection:
        connection.request("GET", path, headers=headers)
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError(f"{path} returned HTTP {response.status}")
        return json.load(response)


def wait_for_sidecar(browser, port, token_file):
    deadline = time.monotonic() + 45
    waiting = "browser to create the sidecar control token"
    while time.monotonic() < deadline:
        if browser.poll() is not None:
            raise ValueError(f"Browser exited ({browser.returncode}) waiting for {waiting}")
        if token_file.is_file():
            try:
                waiting = "sidecar health"
                health = get(port, "/v1/health", {})
                if health.get("ok") is not True or health.get("protocolVersion") != 1:
                    raise ValueError("Unexpected sidecar health response")
                waiting = "authenticated sidecar status"
                headers = {"Authorization": "Bearer " + token_file.read_text().strip()}
                status = get(port, "/v1/status", headers)
                if status.get("sidecar") is not True or status.get("port") != port:
                    raise ValueError("Unexpected sidecar on smoke test port")
                waiting = "native browser attachment"
                if any(client.get("clientKind") == "native" for client in status["clients"]):
                    return
            except (OSError, HTTPException):
                pass  # The browser creates the token before sq starts listening.
        time.sleep(0.25)
    raise ValueError(f"Timed out waiting for {waiting}")


def wait_for_shutdown(browser):
    # sq and Chromium helpers may still hold the mounted image after the
    # browser exits. The smoke test owns a separate process group.
    with suppress(ProcessLookupError):
        os.killpg(browser.pid, signal.SIGTERM)
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        browser.poll()
        try:
            os.killpg(browser.pid, 0)
        except ProcessLookupError:
            browser.wait()
            return
        time.sleep(0.05)
    with suppress(ProcessLookupError):
        os.killpg(browser.pid, signal.SIGKILL)
    browser.wait()
    raise ValueError("Timed out waiting for the browser process group to exit")


def smoke(app):
    contents = app.resolve() / "Contents"
    helper = contents / "Helpers/sq"
    if not helper.is_file() or helper.is_symlink() or not os.access(helper, os.X_OK):
        raise ValueError("Expected an executable Contents/Helpers/sq")
    if (contents / "MacOS/sq").exists() or (contents / "Resources/sq").exists():
        raise ValueError("A second copy of sq could mask a broken helper lookup")

    with tempfile.TemporaryDirectory(prefix="squishy-smoke-") as temp:
        home = Path(temp).resolve()
        profile = home / "Browser Profile"
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        # Headless startup runs the same host controller without starting Sparkle.
        command = [
            contents / "MacOS/Squishy Browser", "--headless=new", "--no-first-run",
            "--disable-background-networking", "--use-mock-keychain",
            f"--user-data-dir={profile}", f"--squishy-sidecar-port={port}", "about:blank",
        ]
        env = {
            "HOME": str(home), "CFFIXED_USER_HOME": str(home), "TMPDIR": str(home),
            "MALLEABLE_CONFIG": str(home / "config.json"), "PATH": "/usr/bin:/bin",
        }
        browser = subprocess.Popen(
            command, cwd=home, env=env, start_new_session=True,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        try:
            wait_for_sidecar(browser, port, profile / "squishy/control.token")
        finally:
            wait_for_shutdown(browser)


if __name__ == "__main__":
    smoke(Path(sys.argv[1]))

"""Run the authenticated Git publisher against a disposable, loopback-only Knot."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
import urllib.request
from contextlib import ExitStack

HERE = Path(__file__).resolve().parent


def candidate(base):
    state = base / "state"
    doc = json.loads((base / "identity/browser.json").read_bytes())
    key = doc["verificationMethod"][0]["publicKeyMultibase"]
    env = dict(PATH=os.environ["PATH"], HOME=str(base),
               KNOT_SCAN_PATH=str(state / "repos"), KNOT_SEALED_KEY_FILE=str(state / "sealed-keys"),
               KNOT_SSH_HOST_KEY_FILE=str(state / "ssh_host_key"), KNOT_LFS_STORE_PATH=str(state / "lfs"),
               KNOT_MASTER_KEY=os.environ["KNOT_MASTER_KEY"])
    with ExitStack() as sockets:
        for name in ("KNOT_LISTEN_ADDR", "KNOT_INTERNAL_LISTEN_ADDR", "KNOT_SSH_LISTEN_ADDR"):
            listener = sockets.enter_context(socket.socket())
            listener.bind(("127.0.0.1", 0))
            env[name] = "127.0.0.1:" + str(listener.getsockname()[1])
    address = env["KNOT_LISTEN_ADDR"]
    with subprocess.Popen([HERE / "image/knot-server", "--config", HERE / "../tangled/knot.toml"],
                          env=env, cwd=base, stdout=sys.stderr) as knot:
        try:
            for _ in range(100):
                if knot.poll() is not None:
                    raise RuntimeError("Knot stopped before publication")
                try:
                    with urllib.request.urlopen("http://" + address + "/.well-known/did.json", timeout=2) as res:
                        actual = json.load(res)
                except OSError:
                    time.sleep(0.1)
                    continue
                if actual["id"] != "did:web:git.squishy.software" or actual["verificationMethod"][0]["publicKeyMultibase"] != key:
                    raise ValueError("Candidate Knot identity changed")
                break
            else:
                raise TimeoutError("Candidate Knot did not start")
            subprocess.run(["node", HERE / "../tangled/src/publisher.ts", "publish", base / "site/browser",
                            address.split(":")[1]], check=True, timeout=120,
                           env=dict(PATH=os.environ["PATH"], PUBLISHER_KEY=os.environ["PUBLISHER_KEY"]))
        finally:
            if knot.poll() is None:
                knot.terminate()
            knot.wait(timeout=30)
        if knot.returncode:
            raise RuntimeError("Candidate Knot failed to drain")


if __name__ == "__main__":
    candidate(Path(sys.argv[1]).resolve())

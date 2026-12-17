"""Restore only the authenticated archive supplied by the container's private Worker binding."""
import os
import tarfile
import urllib.request
from pathlib import Path


def restore(stream, state):
    state.mkdir()
    with tarfile.open(fileobj=stream, mode="r|gz") as archive:
        for entry in archive:
            if not (entry.isfile() or entry.isdir()):
                raise ValueError("Unexpected link or special file")
            archive.extract(entry, state, filter="data")
    for name in ("sealed-keys", "ssh_host_key", "ssh_host_key.ssh-mldsa44-ed25519"):
        if not (state / name).stat().st_size:
            raise ValueError(f"Missing {name}")
    repos = state / "repos/web"
    for repo in ("br/owser.squishy.software", "gi/t.squishy.software"):
        if not (repos / repo / "HEAD").is_file():
            raise ValueError("Missing repository")
    if not (state / "lfs").is_dir():
        raise ValueError("Missing LFS store")


if __name__ == "__main__":
    os.umask(0o077)
    with urllib.request.urlopen("http://recovery.internal/state", timeout=30) as response:
        restore(response, Path("/tmp/state"))
    os.execvp("knot-server", ["knot-server", "--config", "/opt/knot.toml"])

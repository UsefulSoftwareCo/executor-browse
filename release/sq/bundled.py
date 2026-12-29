"""Check that an sq binary was built from this checkout before a desktop app ships with it.

Desktop apps carry their own sq and never update it on their own, so an old one stays old for
everybody until the next app release.
"""

import os
from pathlib import Path
import subprocess
import sys

from version import release_at

ROOT = Path(__file__).resolve().parents[2]


def reported(binary):
    """What the binary says its version is, or None when it can't run on this machine."""
    try:
        result = subprocess.run([binary, "--version"], capture_output=True, text=True, timeout=20)
    except OSError:
        return None
    if result.returncode:
        raise ValueError(f"{binary} --version failed: {result.stderr.strip()[-200:]}")
    name, _, version = result.stdout.strip().partition(" ")
    if name != "sq" or not version:
        raise ValueError(f"{binary} is not sq")
    return version


def check(binary, expected):
    binary = Path(binary).resolve()
    version = reported(binary)
    if version is None:
        # Built for another system: its version is still in the file.
        if expected.encode() in binary.read_bytes():
            return
        version = "another version"
    if version != expected:
        raise ValueError(
            f"{binary} is {version}, but this checkout is sq {expected}. Build it here with "
            f"`python3 release/sq/version.py --stamp {expected}` and `cargo build --release "
            "--locked --bin sq`, or use the published build of that version."
        )


if __name__ == "__main__":
    os.chdir(ROOT)
    try:
        check(sys.argv[1], release_at("HEAD")[1])
    except ValueError as error:
        sys.exit(str(error))

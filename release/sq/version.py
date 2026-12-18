"""Derive the standalone sq version from CLI changes on the first-parent history."""

import argparse
from pathlib import Path
import re
import subprocess
import tomllib

INPUTS = ("Cargo.toml", "Cargo.lock", "build.rs", ".cargo", "src", "release/sq/install")
STABLE = r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}"


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def package_at(revision):
    package = tomllib.loads(git("show", f"{revision}:Cargo.toml"))["package"]
    if package["name"] != "squishy" or not re.fullmatch(STABLE, package["version"]):
        raise ValueError("expected a stable sq package version")
    return package["version"]


def release_at(revision):
    if git("rev-parse", "--is-shallow-repository") != "false":
        raise ValueError("release version requires full history")
    version = package_at(revision)
    # Only read manifests where they changed. A new explicit version starts a new series.
    commits = git("log", "--first-parent", "--format=%H", revision, "--", "Cargo.toml")
    for commit in commits.splitlines():
        if package_at(commit) != version:
            break
        anchor = commit
    changes = git("rev-list", "--first-parent", f"{anchor}..{revision}", "--", *INPUTS).splitlines()
    major, minor, patch = version.split(".")
    return (changes[0] if changes else anchor), f"{major}.{minor}.{int(patch) + len(changes)}"


def stamp(version):
    if not re.fullmatch(STABLE, version):
        raise ValueError("invalid release version")
    for file in ("Cargo.toml", "Cargo.lock"):
        path = Path(file)
        text = path.read_text()
        text, count = re.subn(
            rf'(?m)(^name = "squishy"\nversion = "){STABLE}"$',
            lambda match: match[1] + version + '"', text,
        )
        if count != 1:
            raise ValueError(f"expected exactly one sq version in {file}")
        path.write_text(text)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stamp")
    args = parser.parse_args()
    if args.stamp:
        stamp(args.stamp)
    else:
        print(release_at("HEAD")[1])

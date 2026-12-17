"""Stage the static HTTPS download directory for a stable sq release."""

import argparse
import hashlib
from pathlib import Path
import re
import shutil


INSTALLER = Path(__file__).resolve().with_name("install")
ASSETS = ("sq-darwin-arm64", "sq-darwin-x64", "sq-linux-arm64", "sq-linux-x64")


def check_file(path):
    if path.is_symlink() or not path.is_file() or not path.stat().st_size:
        raise ValueError(f"expected a nonempty regular file at {path}")


def stage(source, output, version, partial):
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
        raise ValueError("expected a stable version like 0.4.0")
    if output.is_symlink() or (
        output.exists() and (not output.is_dir() or any(output.iterdir()))
    ):
        raise ValueError(f"output must be an empty or nonexistent directory: {output}")

    binaries = []
    for name in ASSETS:
        path = source / name
        if partial and not path.exists() and not path.is_symlink():
            continue
        check_file(path)
        binaries.append(path)
    if not binaries:
        raise ValueError("at least one supported sq binary is required")
    check_file(INSTALLER)

    release = output / version
    release.mkdir(parents=True)
    shutil.copyfile(INSTALLER, output / "install")
    (output / "install").chmod(0o755)
    sums = []
    for binary in binaries:
        dest = release / binary.name
        digest = hashlib.sha256()
        with binary.open("rb") as src, dest.open("xb") as dst:
            while chunk := src.read(1024 * 1024):
                digest.update(chunk)
                dst.write(chunk)
        dest.chmod(0o755)
        sums.append(f"{digest.hexdigest()}  {binary.name}\n")
    (release / "SHA256SUMS").write_text("".join(sums), encoding="ascii")
    (output / "stable.txt").write_text(version + "\n", encoding="ascii")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--input", type=Path, required=True, help="directory of raw sq binaries")
    parser.add_argument("--output", type=Path, required=True, help="empty or new site directory")
    parser.add_argument("--version", required=True, help="stable version, e.g. 0.4.0")
    parser.add_argument(
        "--partial", action="store_true", help="allow missing targets for smoke tests"
    )
    args = parser.parse_args()
    try:
        stage(args.input, args.output, args.version, args.partial)
    except (OSError, ValueError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()

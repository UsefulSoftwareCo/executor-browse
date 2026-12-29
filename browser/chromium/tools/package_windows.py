#!/usr/bin/env python3
"""Build the Executor Browse Windows x64 installer and portable archive."""

import argparse
import hashlib
import mmap
import re
import shutil
import subprocess
import sys
import struct
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

from runtime_assets import checked, runtime_files
import ublock

ROOT = Path(__file__).resolve().parents[3]
PRODUCT = "Executor Browse"
REQUIRED = (
    "chrome.exe",
    "chrome.dll",
    "chrome_elf.dll",
    "icudtl.dat",
    "resources.pak",
    "chrome_100_percent.pak",
    "chrome_200_percent.pak",
    "libEGL.dll",
    "libGLESv2.dll",
    "locales/en-US.pak",
    "vk_swiftshader.dll",
    "vk_swiftshader_icd.json",
    "vulkan-1.dll",
    "d3dcompiler_47.dll",
)
OPTIONAL = (
    "chrome_wer.dll",
    "chrome_child.dll",
    "chrome_renderer.dll",
    "eventlog_provider.dll",
    "dxcompiler.dll",
    "dxil.dll",
    "notification_helper.exe",
    "chrome_proxy.exe",
    "chrome_pwa_launcher.exe",
    "chrome.exe.manifest",
    "chrome.dll.manifest",
    "chrome.VisualElementsManifest.xml",
    "Logo.png",
    "SmallLogo.png",
    "libLiteRtWebGpuAccelerator.dll",
    "optimization_guide_internal.dll",
    "msvcp140_atomic_wait.dll",
    "vcruntime140.dll",
    "vcruntime140_1.dll",
    "msvcp140.dll",
)


def check_machine(path):
    with path.open("rb") as f:
        if f.read(2) == b"MZ":
            f.seek(60)
            offset = f.read(4)
            if len(offset) == 4:
                f.seek(struct.unpack("<I", offset)[0])
                if f.read(6) == b"PE\0\0\x64\x86":
                    return
    raise ValueError(f"Expected x64 Windows image at {path}")


def check_product_icons(chromium, files):
    # Incremental RC builds can miss changes to the ICO referenced by both .rc files.
    icon = checked(chromium / "branding/chromium.ico").read_bytes()
    count = int.from_bytes(icon[4:6], "little")
    directory_end = 6 + 16 * count
    if icon[:4] != b"\0\0\1\0" or not count or len(icon) < directory_end:
        raise ValueError("Invalid Chromium icon directory")
    frames = []
    for index in range(count):
        size, offset = struct.unpack_from("<II", icon, 6 + 16 * index + 8)
        if not size or offset < directory_end or offset + size > len(icon):
            raise ValueError("Invalid Chromium icon frame")
        frames.append(icon[offset:offset + size])
    for name in ("chrome.exe", "chrome.dll"):
        with (
            files[name].open("rb") as stream,
            mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as image,
        ):
            if any(image.find(frame) < 0 for frame in frames):
                raise ValueError(
                    f"Stale product icon in {name}. Rebuild the Chromium Windows resources."
                )


def runtime(build, sidecar, root):
    checked(build, True)
    source = build.parents[1]
    args = checked(build / "args.gn").read_text(encoding="utf-8")
    for setting, expected in (
        ("target_os", '"win"'),
        ("target_cpu", '"x64"'),
        ("is_component_build", "false"),
        ("is_debug", "false"),
    ):
        values = re.findall(rf"^\s*{setting}\s*=\s*([^#\s]+)", args, re.MULTILINE)
        if values != [expected]:
            raise ValueError(f"Expected {setting} = {expected} in args.gn")
    chromium = root / "browser/chromium"
    series = checked(chromium / "series").read_text().splitlines()
    if checked(source / ".malleable.stamp").read_text().splitlines() != series:
        raise ValueError("Chromium patch series does not match this checkout")
    locales = checked(build / "locales", True)
    images = {path.name.lower(): path for path in build.iterdir()}
    flags = checked(build / "gen/tools/v8_context_snapshot/buildflags.h").read_text()
    snapshot = re.search(
        r"^#define BUILDFLAG_INTERNAL_USE_V8_CONTEXT_SNAPSHOT\(\) \(([01])\)$",
        flags,
        re.MULTILINE,
    )
    if not snapshot:
        raise ValueError("Cannot determine the V8 startup snapshot")
    name = "v8_context_snapshot.bin" if snapshot[1] == "1" else "snapshot_blob.bin"
    # chrome.exe declares this side-by-side assembly to locate chrome_elf.dll.
    version = checked(chromium / "chromium_version.txt").read_text().strip()
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+){3}", version):
        raise ValueError("Invalid Chromium version")
    manifest = f"{version}.manifest"
    files = {name: checked(build / name), manifest: checked(build / manifest)}
    files["sq.exe"] = checked(sidecar)
    files["software.squishy.sq.json"] = checked(chromium / "software.squishy.sq.json")
    for name in REQUIRED + OPTIONAL:
        path = images.get(name.lower(), build / name)
        if name in REQUIRED or path.exists():
            files[name] = checked(path)
    for name, path in files.items():
        if Path(name).suffix.lower() in (".exe", ".dll"):
            check_machine(path)
    check_product_icons(chromium, files)
    for path in locales.iterdir():
        if re.fullmatch(
            r"[a-z]{2,3}(?:-[A-Z]{2}|-419)?(?:_(?:FEMININE|MASCULINE|NEUTER))?\.pak",
            path.name,
        ):
            files[f"locales/{path.name}"] = checked(path)
    for asset, path in runtime_files(root).items():
        files[f"resources/{asset}"] = path
    credits = checked(build / "gen/components/resources/about_credits.html")
    if b'<div class="license">' not in credits.read_bytes():
        raise ValueError("Build Chromium with generate_about_credits=true")
    files.update(
        {
            "THIRD_PARTY_NOTICES.html": credits,
            "START-HERE.txt": checked(chromium / "windows-start.txt"),
            "LICENSE.chromium": checked(source / "LICENSE"),
            "LICENSE": checked(chromium / "LICENSE"),
            "NOTICE": checked(root / "release/browser/licenses/NOTICE"),
            "LICENSE.ungoogled-chromium": checked(
                root / "release/browser/licenses/LICENSE.ungoogled-chromium"
            ),
        }
    )
    if len({name.casefold() for name in files}) != len(files):
        raise ValueError("Case-insensitive filename collision")
    return files


def sign(path, thumbprint):
    subprocess.run([
        "signtool.exe", "sign", "/sha1", thumbprint, "/fd", "SHA256",
        "/tr", "http://timestamp.digicert.com", "/td", "SHA256", path,
    ], check=True, stdout=sys.stderr)
    subprocess.run(["signtool.exe", "verify", "/pa", path], check=True, stdout=sys.stderr)


def package(
    build, output, root=ROOT, *, sidecar, installer=None, installer_version=None, certificate=None
):
    files = runtime(build, sidecar, root)
    with tempfile.TemporaryDirectory() as temp:
        resources = Path(temp).resolve()
        ublock.stage(resources)
        for path in sorted((resources / "ublock").iterdir()):
            files[f"resources/ublock/{path.name}"] = checked(path)
        package_files(
            files, output, root, installer=installer, installer_version=installer_version,
            certificate=certificate,
        )


def package_files(files, output, root, *, installer, installer_version, certificate):
    if certificate is not None and not re.fullmatch(r"[0-9a-fA-F]{40}", certificate):
        raise ValueError("Expected a certificate thumbprint")
    if installer and (installer.parent != output.parent or installer == output):
        raise ValueError("Use separate installer and archive names in one directory")
    if installer:
        if installer_version is None:
            import tomllib

            installer_version = tomllib.loads((root / "Cargo.toml").read_text())["package"]["version"]
        if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", installer_version):
            raise ValueError("Expected an X.Y.Z version")
    elif installer_version is not None:
        raise ValueError("An installer version requires an installer")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        stage = Path(temp).resolve() / PRODUCT
        archive = stage.parent / "portable.zip"
        with ZipFile(archive, "w", compression=ZIP_DEFLATED) as bundle:
            for name, path in sorted(files.items()):
                target = stage / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(path, target)
                if certificate and target.suffix.lower() in (".dll", ".exe"):
                    sign(target, certificate)
                bundle.write(target, f"{PRODUCT}/{name}")
        artifacts = [(archive, output)]
        if installer:
            setup = stage.parent / "ExecutorBrowseInstaller.exe"
            args = [f"-DSOURCE={stage}", f"-DOUTPUT={setup}", f"-DVERSION={installer_version}"]
            if certificate:
                args.append(f"-DCERTIFICATE={certificate}")
            subprocess.run([
                "makensis", "-V2", *args, root / "release/browser/windows.nsi",
            ], check=True, stdout=sys.stderr)
            if certificate:
                subprocess.run(["signtool.exe", "verify", "/pa", setup], check=True, stdout=sys.stderr)
            artifacts.append((checked(setup), installer))
        for path, destination in artifacts:
            with path.open("rb") as stream:
                digest = hashlib.sha256()
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
            print(f"{digest.hexdigest()}  {destination.name}")
            path.replace(destination)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--sidecar", type=Path, required=True, help="Release build of sq.exe")
    parser.add_argument("--installer", type=Path, help="Build Setup using NSIS 3 (Python 3.11+)")
    parser.add_argument("--installer-version", help="Setup X.Y.Z version (defaults to Cargo.toml)")
    signing = parser.add_mutually_exclusive_group(required=True)
    signing.add_argument("--certificate", help="Sign with SignTool using this certificate thumbprint")
    signing.add_argument("--unsigned", action="store_true", help="Private test builds only")
    options = parser.parse_args()
    release = Path(__file__).resolve().parents[3] / "release/sq/bundled.py"
    subprocess.run([sys.executable, "-B", release, options.sidecar.absolute()], check=True)
    package(
        options.build.absolute(), options.output.absolute(),
        sidecar=options.sidecar, installer=options.installer and options.installer.absolute(),
        installer_version=options.installer_version, certificate=options.certificate,
    )

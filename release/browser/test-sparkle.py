"""Check Sparkle signing on the disposable ad hoc DMG from test-macos-package.sh."""

import base64
import io
import os
from pathlib import Path
import subprocess
import sys
import xml.etree.ElementTree as ET

from sparkle_appcast import read_seed, sign_feed, verify_app, verify_metadata


work = Path(sys.argv[1])
tools = work / "sparkle/bin"
archives = work / "archives"
archives.mkdir()
dmg = archives / "Squishy-Browser.dmg"
(work / "Executor-Browse.dmg").rename(dmg)
feed = work / "appcast.xml"
version = os.environ["SQUISHY_VERSION"]
prefix = f"releases/{version}/"

try:
    verify_app(dmg, work.resolve() / "mount")
except subprocess.CalledProcessError as error:
    # codesign returns 3 for valid code that fails the explicit requirement.
    if error.cmd[0] != "codesign" or error.returncode != 3:
        raise
else:
    sys.exit("Accepted an ad hoc app as the production Developer ID")

# RFC 8032 section 7.1 vector 1. Never access a developer's Keychain in tests.
seed = base64.b64encode(bytes.fromhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"))
artifact = {"url": prefix + dmg.name, "bytes": dmg.stat().st_size}


def verify(*args):
    return subprocess.run([tools / "sign_update", "--ed-key-file", "-", "--verify", *args], input=seed)


for invalid in (b"", b"!", base64.b64encode(bytes(32)), seed[:-4], seed + b"\r\n!"):
    try:
        read_seed(io.BytesIO(invalid))
    except ValueError:
        continue
    sys.exit("Accepted invalid signing input")
sign_feed(tools, archives, feed, dmg, version, artifact, read_seed(io.BytesIO(seed + b"\n")))
assert ET.parse(feed).findtext("channel/title") == "Executor Browse"
signature = verify_metadata(feed, version, artifact)
feed.write_bytes(feed.read_bytes().replace(b"Squishy-Browser.dmg", b"Changed-Browser.dmg"))
if verify(feed).returncode == 0:
    sys.exit("Sparkle accepted a modified feed")
with dmg.open("ab") as stream:
    stream.write(b"!")
if verify(dmg, signature).returncode == 0:
    sys.exit("Sparkle accepted a modified DMG")

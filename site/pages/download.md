## Verify an Executor Browse download

The verifier checks the original path in the signed catalog before downloading the same bytes under the Executor Browse filename. The standalone companion has its own installer and checksum manifest. Never substitute an alpha hub for a unified companion.

Initial installation trusts this HTTPS guide and its public key. Use Python 3.9+ with `cryptography`. If needed, run `python3 -m venv .venv && . .venv/bin/activate && python3 -m pip install cryptography` in your private download directory.

Save the following as `fetch.py` and run the selected command above. This only downloads and verifies the file. Stop on any error. If the verifier is unavailable, perform the same checks with a trusted Ed25519 implementation.

```python
import hashlib, http.client, json, os, re, sys, tempfile
from base64 import b64decode
from contextlib import closing, contextmanager
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

version, target = sys.argv[1:]
if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
    sys.exit("Expected MAJOR.MINOR.PATCH")
signed_names = <!-- FILES -->
download_names = <!-- DOWNLOAD NAMES -->
if tuple(map(int, version.split("."))) >= (0, 2, 0):
    catalog, feed = "native-releases.json", "native-updates.json"
    prefix = b"squishy-browser-native-releases-v1\n"
    if target == "hub-linux-x64":
        sys.exit("Native builds already include hosting")
else:
    catalog, feed = "releases.json", "releases/updates.json"
    prefix = b"squishy-browser-releases-v1\n"

@contextmanager
def get(path):
    with closing(http.client.HTTPSConnection("executor.sh", timeout=60)) as conn:
        conn.request("GET", "/browse/" + path)
        with conn.getresponse() as response:
            if response.status != 200:
                sys.exit(f"{path} returned HTTP {response.status}")
            yield response

def metadata(path):
    limit = 4 * 1024 * 1024
    with get(path) as response:
        data = response.read(limit + 1)
        if len(data) > limit:
            sys.exit("Catalog or signature too large")
        return data

payload = metadata(catalog)
envelope = json.loads(metadata(feed))
if b64decode(envelope["payload"], validate=True) != payload:
    sys.exit("Signed catalog differs from download")
key = Ed25519PublicKey.from_public_bytes(b64decode("<!-- PUBLIC KEY -->", validate=True))
key.verify(b64decode(envelope["signature"], validate=True), prefix + payload)

manifest = json.loads(payload)
matches = [a for r in manifest["releases"] if r["version"] == version
           for a in r["artifacts"] if a["target"] == target]
if manifest["name"] != "Squishy Browser" or len(matches) != 1 or target not in signed_names:
    sys.exit("No unique matching download")
item = matches[0]
signed_path = f"releases/{version}/{signed_names[target]}"
if item["url"] != signed_path or type(item["bytes"]) is not int or item["bytes"] <= 0:
    sys.exit("Invalid release entry")
name = download_names.get(target, "")
if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", name):
    sys.exit("Invalid download name")
path = f"releases/{version}/{name}"
with tempfile.TemporaryDirectory(dir=".") as directory:
    temp = os.path.join(directory, "download")
    with get(path) as response, open(temp, "xb") as out:
        digest = hashlib.sha256()
        while chunk := response.read(1048576):
            if out.tell() + len(chunk) > item["bytes"]:
                sys.exit("Download too large")
            digest.update(chunk)
            out.write(chunk)
        if out.tell() != item["bytes"] or digest.hexdigest() != item["sha256"]:
            sys.exit("Size or SHA-256 mismatch")
    os.link(temp, name)
print("Verified", version, name)
```

The verifier requires HTTP 200 over HTTPS without redirects, the exact signed catalog bytes, the expected versioned URL, byte count and SHA-256. For native releases it checks [native-updates.json](https://executor.sh/browse/native-updates.json). For alphas it checks [updates.json](https://executor.sh/browse/releases/updates.json).

Before changing versions, quit the old browser and stop its services. Back up the profile, host data and keys together. Never run two browsers against one profile. Keep the previous verified package for recovery.

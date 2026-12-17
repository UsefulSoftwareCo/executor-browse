# Executor Browse distribution on Cloudflare

The three squishy.software hostnames have Worker Routes and originless AAAA records
pointing to the reserved discard address `100::`. Route failure is closed.
Neither public traffic nor publishing needs the previous origin. The Worker
serves the homepage, downloads, DIDs and publisher reads from the private
`squishy-public-release` R2 bucket. The Git hostname forwards only discovery,
read-only XRPC and Git fetches to a real Knot 2 container. The four HTTPS
clone aliases share one repository DID. SSH and administration stay private.

The Executor Browse homepage, privacy policy, setup guide, social image and extension ZIP are served from the same generation at `executor.sh/browse` and `executor.sh/browse/*`. Cloudflare includes the query string when matching routes, so the route ends in `browse*` to cover campaign links. The Worker passes other paths with the same prefix, such as `/browser`, unchanged to the existing marketing Worker. Older links on squishy.software continue to work.

The [download map](downloads.json) connects signed catalog filenames to the public names under `/browse/releases/VERSION/`. The site builder, setup guide and Worker share this map. Both addresses return the same archive. The Worker also serves the signed catalogs, Sparkle feed and APT tree under `/browse/`. Both APT source definitions must match the files in `release/browser/` and both public key files must be identical.

The `SQ_RELEASES` binding handles `/browse/install` and versioned CLI downloads under `/browse/sq/`. Publish the [CLI release](../../docs/development.md#stage-a-release-locally) separately. After deployment, check the public installer with `python3 tests/release-smoke.py --public` from the repository root.

A release has one random generation ID. The `active` object selects both
website and Knot for each request. Versioned archives have permanent keys.
The Worker starts one named Durable Object and Basic container per requested
generation. It sleeps after five minutes of inactivity. Internet access is
disabled. A private HTTP intercept provides the authenticated archive from
`squishy-knot-recovery`. The image contains only code and configuration.
The Worker checks the Knot DID key, signed catalog CID and advertised main
before forwarding traffic. Unexpected state fails closed.

## Prepare a release machine

Use trusted Linux amd64 with Git, Node 24, Bun, Python 3.13, GnuPG,
apt-utils, dpkg, a configured secret manager
and enough private tmpfs space in `/dev/shm` for the complete site and state.
Build [Tangled core](https://tangled.org/tangled.org/core) with the Rust 1.100
toolchain, clang, mold and the build dependencies in its Knot Containerfile.
Run these commands from this directory.

```sh
uv venv --python 3.13 /tmp/squishy-tools
. /tmp/squishy-tools/bin/activate
uv pip install -r requirements.txt
bun install --frozen-lockfile --ignore-scripts
(cd ../tangled && bun install --frozen-lockfile --ignore-scripts)
bash prepare-image.sh "$tangled_core"
node --test public.test.mjs
python3 -B -m unittest test_release.py
python3 ../test-site.py
```

To check the header and navigation in Chromium and WebKit, run these commands from the repository root.

```sh
bun install --frozen-lockfile --ignore-scripts
bunx playwright install chromium webkit
node --test site/test-brand.mjs
```

## Publish a reviewed release

Build a fresh site with the [release guide](../../release/browser/README.md) using every
reviewed version directory. Keep the original alpha inputs byte for byte.
Put only the reviewed browser downloads in new 0.2.0 or later directories.
Never include a private source archive. Leave both signed envelopes absent
and omit the standalone launcher downloads. Review the contents of
`extension/` before building. The site builder packages that directory as
`chrome/squishy-chrome-extension.zip`. Keep it alongside `browser/` and
`index.html` so the publisher stages the reviewed ZIP with the homepage.

For each native platform, stage its signed updates before publication.
For Mac, run the [Sparkle generator](../../release/browser/sparkle.md) on the signing Mac
and preserve the verified `browser/appcast.xml` byte for byte. Set
`SPARKLE_PUBLIC_ED_KEY` from an independently trusted copy of the base64
public key embedded in the installed app. The Linux publisher verifies the
feed and DMG signatures and checks the enclosure against the latest Mac artifact. For Linux,
include the [signed APT tree](../../release/browser/apt.md) under `browser/apt/`, including
the newest package and supported rollback versions. Export
`SQUISHY_APT_FINGERPRINT` with the independently trusted full primary
fingerprint. The publisher verifies the single-key keyring, exact source definition, both Release signatures, the index
hashes and every package. Only the public verification key belongs in
the tree. Review the site before publication.

Deploy the updated Worker before the first native promotion. It serves
the APT pool from immutable keys and the signed indexes and Sparkle feed
from the selected generation.

```sh
../tangled/publish.sh "$public/browser"
```

Each subsequent publication must retain all existing native releases unchanged.
The publisher requires the generated `releases.json` to match the active
alpha catalog exactly. It copies the active signed `releases/updates.json`
unchanged. Existing launcher archives remain under their permanent keys.
The catalog signer checks every native artifact and signs the exact bytes of
`native-releases.json` with the prefix `squishy-browser-native-releases-v1`
and one LF. The envelope is served at `/browser/native-updates.json`.
A different prefix prevents old clients from accepting a native catalog.

A disposable loopback Knot restores the active generation and accepts the
publisher's authenticated fast-forward of only SKILL.md, releases.json and
native-releases.json. The signer and publisher keys never enter Cloudflare.
The publisher subprocess gets only its own key. Knot gets the existing master.

The release tool checks the prior generation, Git ancestry, identity files,
archive hashes and both Git stores. It uploads the encrypted state and new
objects, then writes the preview pointer. The temporary workers.dev URL
contains an unpredictable generation ID. Its contents and all versioned
downloads must be suitable for public release. Verification downloads every
archive and checks ranges, DIDs, signed CARs, publisher records, signed Git
refs, clone aliases and both catalog signatures. The S3 API conditionally swaps
the active object against its earlier ETag. The preview is removed and public
verification runs again. A failed candidate leaves the previous release live.
After a lost response, check the active generation before retrying.

## Update the Worker or container

Keep both R2 buckets private with public bucket access disabled. The existing
Worker already has the Knot master secret. For disaster recovery only, install
that same key with `provision-key.py` on an existing replacement Worker before
enabling its routes. Never bootstrap new identities. The release account token
is an account-owned Cloudflare API token. The tools resolve its account from
the zone and derive S3 credentials in memory.

With Docker available, build the image inputs as above and run the following
for an approved code update. The configuration includes production routes.
Review the exact changes before deployment. On homepage navigations, the Worker
rounds Cloudflare’s approximate latitude and longitude to whole degrees and
includes them in the private, uncached HTML. The sky renders before first paint
without an extra request or location prompt. Static copies use local time.
The Content Security Policy pins the hashes of [daylight.js](../pages/daylight.js)
and the combined [copy.js](../pages/copy.js), [sky.js](../pages/sky.js), [clouds.js](../pages/clouds.js) and [browser-demo.js](../pages/browser-demo.js) script.
Run the site and Worker tests together after changes. The previous nginx origins still pin the earlier script and lack the
`/privacy` and extension download routes. Update their policy and routing before using them for this
site. Cloudflare staging includes the [privacy policy](../pages/privacy.html)
in the same generation as the homepage.

```sh
agent-vault run --env "CLOUDFLARE_API_TOKEN=${CLOUDFLARE_API_TOKEN_REF:?Set the vault reference}" -- bash deploy.sh
../tangled/verify.sh
```

## Recovery and rollback

Keep old encrypted generations and the master in separate trust domains.
To recover the active Git repositories, sealed keys, SSH keys, LFS and
identity files into a disposable private directory, run the following.

```sh
base=$(mktemp -d /dev/shm/squishy-restore.XXXXXXXX)
agent-vault run --env "CLOUDFLARE_API_TOKEN=${CLOUDFLARE_API_TOKEN_REF:?Set the vault reference}" \
  --env "KNOT_MASTER_KEY=${KNOT_MASTER_KEY_REF:?Set the vault reference}" -- \
  python3 release.py restore "$base"
```

Restore the public files from the matching generation's `site/` prefix and
immutable `site/browser/releases/` and `site/browser/apt/pool/` objects. Run `python3 check.py "$base"`
against the live hosts. Remove the private scratch directory after use.
A public Git clone omits the AT Protocol commit chains and ACLs. The archive
format buffers compressed Knot state in memory and is for this tiny read-only
catalog only. Keep release binaries out of Git. Public writes would need a
different durability design.

For a Worker regression roll back the Worker version while retaining the
active generation. For a bad release publish a corrected fast-forward and
use a higher browser version. Never rewind signed history. To fall back to
the [previous origin](../tangled/README.md), freeze publication, verify its
files, keys, Git and signed heads match active, and restore the three proxied
CNAMEs to the original tunnel while the routes still serve traffic. Remove
the routes only once the tunnel is healthy. Run the public verifier again.

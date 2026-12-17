# Squishy Software distribution

[The browser page](https://squishy.software/browser/) and its
[read-only Git catalog](https://git.squishy.software/squishy.software/browser)
carry the same install instructions and release catalogs. The catalog has a separate
history. Never mirror the private workspace into it.

| Origin                     | Responsibility                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `squishy.software`         | Browser downloads, handle, publisher DID document and signed single-record AT Protocol repository |
| `browser.squishy.software` | Browser catalog DID document pointing at the knot                                                 |
| `git.squishy.software`     | Tangled Knot 2, Git fetches, signed repository manifest and branch refs                           |

The publisher owns `at://did:web:squishy.software/org.tangled.repo.declaration/browser`.
Its subject is `did:web:browser.squishy.software`. The knot signs
`org.tangled.repo.manifest/self` and `org.tangled.git.refs/self` for this repository.
These are the current upstream records. The browser archives stay on the download
origin because Tangled's artifact lexicon limits individual blobs to 50 MiB.

The publisher serves discovery, read and snapshot endpoints only. No signup,
user uploads, outgoing crawl requests or publisher firehose. Indexing by third-party
AppViews is outside this deployment. The public proxy permits Git's read-only
`git-upload-pack` POST, blocks push and XRPC writes, and keeps the knot's admin
and SSH ports on loopback.

## Check production

From this directory, use Node 24, Python 3.11+ with cryptography, Git, curl and Bun. No publisher credentials are needed.

```sh
bun install --frozen-lockfile --ignore-scripts
./verify.sh
```

The check verifies both signed CARs, matches the signed main ref to a fresh
Git clone and compares the instructions and release catalogs with the
download site. It verifies the alpha and native signatures, and can still
check an older deployment with just the alpha catalog.

## Publish and recover

Production uses the [Cloudflare deployment](../cloudflare/README.md). The release
command remains `./publish.sh "$public/browser"`. Include the built homepage,
frozen alpha releases and native artifacts from 0.2.0 onward. Stage the signed
Sparkle appcast and APT repository for their respective native platforms.
Set `SPARKLE_PUBLIC_ED_KEY` to the trusted base64 public key for macOS.
Set `SQUISHY_APT_FINGERPRINT` to the trusted primary fingerprint for Linux.
Omit standalone launchers and signed catalog envelopes. Keep product notes private.

The publisher uses `agent-vault`. Set `UPDATE_SEED_REF`, `CLOUDFLARE_API_TOKEN_REF`, `KNOT_MASTER_KEY_REF` and `PUBLISHER_KEY_REF` to vault references. Keep the secret values out of these variables. The sample Knot configuration has an empty administrator list. Configure the administrator DID for your own deployment before publishing.

#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
core=$(realpath "${1:?Path to Tangled core checkout}")
test "$(git -C "$core" rev-parse HEAD)" = 79e4e4428e39f7994c190b36322f43eada6746d2
test -z "$(git -C "$core" status --porcelain)"
(cd "$core" && CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 cargo +1.100.0 build --locked -p knot-server)
install -m 755 "$core/target/debug/knot-server" image/knot-server
install -m 644 ../tangled/knot.toml image/knot.toml

#!/usr/bin/env bash
# End-to-end on a local Anvil chain with real transactions: deploy the whole pit, then reference
# agents play through the relay, settle proofs, pay for x402 services, beat a stalling opponent on
# the on-chain clock and publish a gambit. See agent/test/e2e.test.js.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/../.." && pwd)"
(cd "$HERE/contracts" && forge build >/dev/null)
cd "$HERE/agent"
[ -d node_modules ] || npm ci --no-audit --no-fund
ANVIL="${ANVIL:-$(command -v anvil)}" node --test --test-timeout=400000 test/*.test.js

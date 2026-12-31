#!/usr/bin/env bash
# Unpack the release archive, install it without development dependencies, and use it. Needs
# MANTRA_CLI. No model is called.
#
#   smoke.sh ARCHIVE VERSION
set -euo pipefail
archive=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
version=$2
work=$(mktemp -d)
trap 'rm -rf "${work:?}"' EXIT
tar -xzf "$archive" -C "$work"
cd "$work/mantra-agents-$version"
bun install --frozen-lockfile --production

check=$(MANTRA_AGENTS_UPDATE_URL=http://127.0.0.1:9/ bun packages/mcp/src/main.ts update-check --json)
echo "$check" | grep -q '"status":"unavailable"'
echo "$check" | grep -q "\"installed\":\"$version\""

mkdir "$work/projects"
printf '{"mantra": "%s", "project_roots": ["%s"]}\n' "$MANTRA_CLI" "$work/projects" > "$work/mcp.json"
bun packages/mcp/src/main.ts --config "$work/mcp.json" < /dev/null 2> "$work/mcp.log"
grep -q '^mantra-mcp: mantra ' "$work/mcp.log"

printf '{"answer": {"message": "Recorded.", "proposals": []}}\n' > "$work/stub.json"
bun -e 'console.log(JSON.stringify((await Bun.file("evals/fixtures/requests/bundle-converged.json").json()).request))' |
  MANTRA_AGENT_STUB="$work/stub.json" bun packages/orchestrator/bin/mantra-agent.ts --provider stub |
  grep -q 'Recorded\.'
echo "$(basename "$archive"): ok"

#!/bin/sh
# Starts the server from only what the image's runtime stage ships (production dependencies, server/ and the built
# dist/) with an empty data folder, and waits for /healthz. Catches without building the image what would stop it
# starting: an import of a devDependency, or of a file the image doesn't copy. Keep the copied files in step with the
# Dockerfile.
# Usage: vp build && scripts/runtime-smoke-test.sh [timeout seconds, default 30]
set -eu

root="$(cd "$(dirname "$0")/.." && pwd)"
timeout="${1:-30}"
# Outside the repo, so imports can't fall back to its node_modules.
app="$(mktemp -d)"
pid=

cleanup() {
  [ -z "$pid" ] || kill "$pid" 2>/dev/null || true
  rm -rf "$app"
}
trap cleanup EXIT

cd "$root"
cp -R package.json pnpm-lock.yaml pnpm-workspace.yaml .node-version server dist "$app/"
cd "$app"
rm -f server/*.test.ts
vp install --frozen-lockfile --prod
# The Node the image gets. Asked for by name: `vp env which` can answer with a system Node.
node="$(vp env exec --node "$(cat .node-version)" node -p process.execPath)"
# Only the install needed these; the image has none of them.
rm pnpm-lock.yaml pnpm-workspace.yaml .node-version

# Port 0 picks a free one, which the server logs.
unset DATABASE_PATH UPLOADS_DIR LOG_LEVEL
NODE_ENV=production NODE_NO_WARNINGS=1 PORT=0 DATA_DIR="$app/data" "$node" server/main.ts >server.log 2>&1 &
pid=$!

elapsed=0
while [ "$elapsed" -lt "$timeout" ]; do
  port="$(sed -n '/rental ledger listening/s/.*"port":\([0-9]*\).*/\1/p' server.log)"
  if [ -n "$port" ] && curl -fsS --max-time 2 "http://127.0.0.1:$port/healthz" >/dev/null 2>&1; then
    echo "/healthz answered after ${elapsed}s."
    exit 0
  fi
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "::error::The server stopped before /healthz answered."
    break
  fi
  sleep 1
  elapsed=$((elapsed + 1))
done
[ "$elapsed" -lt "$timeout" ] || echo "::error::/healthz did not answer within ${timeout}s."

echo "--- server log ---"
cat server.log
exit 1

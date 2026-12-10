#!/bin/sh
# Starts a built image with an empty data folder and waits for /healthz to answer, so an image that builds but can't
# start (a missing system library, a crash at startup) fails CI instead of being published.
# Usage: scripts/container-smoke-test.sh <image> [timeout seconds, default 60]
# Prints the container's logs either way and exits non-zero if it stopped or never answered.
set -eu

image="$1"
timeout="${2:-60}"
name="rental-ledger-smoke-$$"
port=3000

cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

# No volume: /data inside the image is empty, like a first start on a new host.
docker run -d --name "$name" -p "127.0.0.1::$port" "$image" >/dev/null
host_port="$(docker port "$name" "$port/tcp" 2>/dev/null | head -1 | sed 's/.*://')"

result=1
elapsed=0
while [ "$elapsed" -lt "$timeout" ]; do
  if [ "$(docker inspect -f '{{.State.Running}}' "$name")" != true ]; then
    echo "::error::The container stopped (exit code $(docker inspect -f '{{.State.ExitCode}}' "$name")) before /healthz answered."
    break
  fi
  if curl -fsS --max-time 2 "http://127.0.0.1:$host_port/healthz" >/dev/null 2>&1; then
    echo "/healthz answered after ${elapsed}s."
    result=0
    break
  fi
  sleep 1
  elapsed=$((elapsed + 1))
done
[ "$result" -eq 0 ] || [ "$elapsed" -lt "$timeout" ] || echo "::error::/healthz did not answer within ${timeout}s."

echo "--- container logs ---"
docker logs "$name" 2>&1 || true
exit "$result"

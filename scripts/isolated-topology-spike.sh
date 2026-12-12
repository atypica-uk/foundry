#!/usr/bin/env bash
set -euo pipefail

# Probes whether a container-created Unix socket on a bind mount is visible to
# the host that started the container. This is the transport the isolated
# executor relies on for the agent, control and proxy sockets.
#
# Two failures are expected when the daemon cannot share the directory: it
# rejects the bind source before the container starts, or (when it creates an
# empty path) the socket stays hidden. Both are reported as "hidden".
#
# Usage:
#   scripts/isolated-topology-spike.sh
#   DOCKER_HOST=tcp://docker:2375 scripts/isolated-topology-spike.sh
#   SPIKE_EXPECT=hidden scripts/isolated-topology-spike.sh
#
# SPIKE_EXPECT is "visible" (default) or "hidden". The script exits non-zero if
# the observed result does not match.

IMAGE="${SPIKE_IMAGE:-ghcr.io/atypica-uk/foundry-isolated:0.2.6}"
EXPECT="${SPIKE_EXPECT:-visible}"
NAME="foundry-topology-spike-$$"
DIR="$(mktemp -d /tmp/foundry-topology-spike.XXXXXX)"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -rf "$DIR"
}
trap cleanup EXIT

echo "docker context: $(docker context show 2>/dev/null || echo unknown)"
echo "DOCKER_HOST: ${DOCKER_HOST:-<default>}"
echo "bind source: $DIR"
echo "image: $IMAGE"

result="hidden"
if ! run_output=$(docker run -d --name "$NAME" --network none --user 0:0 \
  --mount "type=bind,source=$DIR,destination=/ipc" \
  --entrypoint node "$IMAGE" -e '
    const net = require("node:net");
    net.createServer((socket) => socket.end()).listen("/ipc/test.sock");
  ' 2>&1); then
  if grep -q "bind source path does not exist" <<<"$run_output"; then
    echo "daemon could not see the bind source: $run_output"
    result="hidden"
  else
    echo "$run_output" >&2
    exit 1
  fi
else
  for _ in $(seq 1 50); do
    if [ -S "$DIR/test.sock" ]; then
      result="visible"
      break
    fi
    sleep 0.1
  done
fi

echo "RESULT: $result"
if [ "$result" != "$EXPECT" ]; then
  echo "expected $EXPECT" >&2
  docker logs "$NAME" >&2 || true
  exit 1
fi

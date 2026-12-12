#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/utils.sh"
cd "${SCRIPT_DIR}/.."

ensure_development_data_dir "${SCRIPT_DIR}/.."

# Docker bind mounts require the source to exist as a regular file.
if [ -e .env ] && [ ! -f .env ]; then
  echo "Error: .env must be a regular file, but it is not." >&2
  exit 1
fi

if [ ! -e .env ]; then
  touch .env
fi

# The dev image holds only the toolchain and dependencies, so it is tagged with a hash of what
# goes into it. An unchanged tag is reused as it is: Compose would otherwise rebuild and recreate
# every container on each run. A changed lockfile, manifest or tsconfig gives a new tag, which
# `up` builds and switches the containers to.
DEV_IMAGE_TAG=$(cat Dockerfile.dev package.json bun.lock tsconfig.json turbo.json \
  backend/package.json frontend/package.json backend-e2e/package.json \
  packages/*/package.json packages/*/tsconfig.json services/*/package.json services/*/tsconfig.json |
  { shasum 2>/dev/null || sha1sum; } | cut -c1-12)
export DEV_IMAGE_TAG

docker compose -f docker-compose.dev.yml up -d "$@"

# Drop the images of earlier dependency sets (an image still in use is kept).
docker images miauwatch-dev --format '{{.Tag}}' | grep -vx "$DEV_IMAGE_TAG" |
  sed 's/^/miauwatch-dev:/' | xargs docker rmi >/dev/null 2>&1 || true

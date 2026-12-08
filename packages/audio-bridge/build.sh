#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC_BRIDGE="${ROOT}/packages/audio-bridge/desk_audio_bridge.swift"
SRC_GUARD="${ROOT}/packages/audio-bridge/loopback_gain_guard.swift"
OUT="${ROOT}/bin/desk-audio-bridge"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "desk-audio-bridge: skipping Swift CoreAudio build on non-macOS host." >&2
  exit 0
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "desk-audio-bridge: swiftc not found." >&2
  exit 1
fi

mkdir -p "$(dirname "${OUT}")" /tmp/desk-v2-swift-cache
swiftc -O -parse-as-library -module-cache-path /tmp/desk-v2-swift-cache -target arm64-apple-macosx14.0 \
  -framework CoreAudio \
  -framework AudioToolbox \
  -framework AVFoundation \
  "${SRC_BRIDGE}" "${SRC_GUARD}" -o "${OUT}"
chmod 755 "${OUT}"
echo "Built ${OUT}"

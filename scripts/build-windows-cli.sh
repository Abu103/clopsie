#!/usr/bin/env sh
# Cross-build helper for Linux/macOS; Bun compiles the x64 Windows console executable.
# CI builds natively on Windows with the same output name.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
VERSION=1.4.5
SHA256=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
CACHE=${XDG_CACHE_HOME:-"$HOME/.cache"}/clopsie/bun-$VERSION
mkdir -p "$CACHE"
if [ ! -x "$CACHE/bun" ]; then
  archive="$CACHE/bun.zip"
  curl -fL --retry 3 "https://github.com/oven-sh/bun/releases/download/bun-v$VERSION/bun-linux-x64.zip" -o "$archive"
  printf '%s  %s\n' "$SHA256" "$archive" | sha256sum -c -
  unzip -p "$archive" bun-linux-x64/bun > "$CACHE/bun"
  chmod +x "$CACHE/bun"
fi
cd "$ROOT"
corepack pnpm --filter @clopsie/cli... build
mkdir -p release
"$CACHE/bun" build packages/cli-foss/src/cli.ts --compile --target=bun-windows-x64 --outfile release/clopsie-windows-x64.exe
sha256sum release/clopsie-windows-x64.exe > release/clopsie-windows-x64.exe.sha256

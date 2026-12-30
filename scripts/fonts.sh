#!/usr/bin/env bash
# Downloads the fonts under fonts/ at the versions named here and writes their
# digests to fonts/SHA256SUMS. Run it after a version below has moved; the
# suite is red until then.
set -euo pipefail
cd "$(dirname "$0")/.."

# renovate: datasource=github-releases depName=githubnext/monaspace
MONASPACE_VERSION=v1.400
# renovate: datasource=github-releases depName=cplieger/web-terminal-glyphs
GLYPHS_VERSION=v1.1.10

MONASPACE="https://raw.githubusercontent.com/githubnext/monaspace/${MONASPACE_VERSION}"
GLYPHS="https://github.com/cplieger/web-terminal-glyphs/releases/download/${GLYPHS_VERSION}"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fetch() {
  curl --proto '=https' --tlsv1.2 -fsSL --retry 3 -o "$tmp/$1" "$2"
}

for face in Regular Bold Italic BoldItalic; do
  fetch "MonaspaceNeonNF-${face}.woff2" \
    "${MONASPACE}/fonts/Web%20Fonts/NerdFonts%20Web%20Fonts/Monaspace%20Neon/MonaspaceNeonNF-${face}.woff2"
done
fetch LICENSE-monaspace "${MONASPACE}/LICENSE"
fetch WebTerminalGlyphs.woff2 "${GLYPHS}/WebTerminalGlyphs.woff2"
fetch LICENSE-web-terminal-glyphs "${GLYPHS}/LICENSE"
fetch NOTICE-web-terminal-glyphs "${GLYPHS}/NOTICE"

digests="$(cd "$tmp" && sha256sum -- *)"
{
  printf '# githubnext/monaspace %s\n' "$MONASPACE_VERSION"
  printf '# cplieger/web-terminal-glyphs %s\n' "$GLYPHS_VERSION"
  printf '%s\n' "$digests"
} >"$tmp/SHA256SUMS"
fetch cell.json "${GLYPHS}/cell.json"

mkdir -p fonts
mv "$tmp/cell.json" src/test-helpers/glyphs-cell.json
rm -f fonts/*
mv "$tmp"/* fonts/
cat fonts/SHA256SUMS

#!/bin/bash
# Make a macOS app icon (.icns): an SF Symbol in white on a rounded gradient square.
#   make-icon.sh <sf-symbol> <out.icns> <top hex> <bottom hex>
#   make-icon.sh briefcase.fill build/AppIcon.icns 3B82F6 1D4ED8
set -euo pipefail
[ $# -eq 4 ] || { sed -n 2,4p "$0"; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd); T=$(mktemp -d); SET="$T/icon.iconset"; mkdir -p "$SET"
swift "$HERE/make-icon.swift" "$1" "$T/icon.png" "$3" "$4"
for s in 16 32 128 256 512; do
  sips -z $s $s "$T/icon.png" --out "$SET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) "$T/icon.png" --out "$SET/icon_${s}x${s}@2x.png" >/dev/null
done
mkdir -p "$(dirname "$2")"; iconutil -c icns "$SET" -o "$2"; rm -rf "$T"; echo "wrote $2"

#!/usr/bin/env bash
# Build the Hubble Quick Look extension (.appex) for embedding into the
# Hubble Mac app. macOS only: the extension is a native Xcode target.
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
	echo "build-quicklook.sh: this script builds a macOS Quick Look extension and must run on macOS." >&2
	exit 1
fi

DESKTOP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MACOS_DIR="$DESKTOP_DIR/macos"
RENDERER_DIR="$MACOS_DIR/renderer"
BUILD_DIR="$MACOS_DIR/build"
DERIVED_DATA="$BUILD_DIR/DerivedData"
APPEX_SRC="$DERIVED_DATA/Build/Products/Release/HubbleQuickLook.appex"
APPEX_DEST="$BUILD_DIR/HubbleQuickLook.appex"

# 1. Bundle the JS renderer into HubbleQuickLook/Resources/renderer.js.
cd "$RENDERER_DIR"
if [[ -f package-lock.json ]]; then
	npm ci
else
	npm install
fi
npm run build

# 2. Build the extension with Xcode.
xcodebuild \
	-project "$MACOS_DIR/HubbleQuickLook.xcodeproj" \
	-scheme HubbleQuickLook \
	-configuration Release \
	-derivedDataPath "$DERIVED_DATA" \
	build

# 3. Stage the product where the electron-builder afterPack hook looks for it.
rm -rf "$APPEX_DEST"
cp -R "$APPEX_SRC" "$APPEX_DEST"

echo "HubbleQuickLook.appex built at: $APPEX_DEST"

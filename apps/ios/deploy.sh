#!/bin/bash
set -eo pipefail

# Run `pnpm install` at the repo root first.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
SRC_TAURI="$SCRIPT_DIR/src-tauri"
BUILD_DIR="/tmp/hubble-build"
PBXPROJ="$SRC_TAURI/gen/apple/hubble.xcodeproj/project.pbxproj"

# gen/ is gitignored, so a fresh clone has no Xcode project. Test for the
# project file rather than the folder: a failed init can leave a partial folder.
if [ ! -f "$PBXPROJ" ]; then
  echo "Generating Xcode project..."
  cd "$SCRIPT_DIR"
  pnpm tauri ios init --ci
fi

# `tauri ios init` always writes Tauri's own logo into the asset catalog and does
# not read bundle.icon, so copy the Hubble icons over it. This runs every time,
# which also fixes projects generated earlier. Regenerate the committed set with
# generate-ios-icons.py.
cp "$SRC_TAURI/icons/ios/"*.png "$SRC_TAURI/gen/apple/Assets.xcassets/AppIcon.appiconset/"

# The generated "Build Rust Code" phase runs `tauri ios xcode-script`, which
# needs a server owned by a running `tauri ios dev` or `tauri ios build`, and
# panics without one. This script builds libapp.a itself, so the phase gets a
# guard that exits early when HUBBLE_PREBUILT_RUST is set (see xcodebuild below).
# A guard, unlike removing the phase or keeping our own copy of Tauri's project
# template, leaves the tauri commands working and also fixes projects generated
# earlier. A phase that no longer calls xcode-script, or is missing, is left
# alone.
python3 - "$PBXPROJ" <<'EOF'
import re
import sys

path = sys.argv[1]
# Carries pbxproj string escaping because it goes inside a quoted value.
guard = r'[ -n \"${HUBBLE_PREBUILT_RUST:-}\" ] && exit 0; '
phase = re.compile(r'(shellScript = ")((?:[^"\\]|\\.)*?ios xcode-script(?:[^"\\]|\\.)*";)')


def add_guard(match):
    if "HUBBLE_PREBUILT_RUST" in match[2]:
        return match[0]
    return match[1] + guard + match[2]


with open(path, encoding="utf-8") as f:
    before = f.read()
after = phase.sub(add_guard, before)
if "ios xcode-script" in after and "HUBBLE_PREBUILT_RUST" not in after:
    sys.exit(f"Could not patch the Build Rust Code phase in {path}")

if after != before:
    with open(path, "w", encoding="utf-8") as f:
        f.write(after)
EOF

# The app imports the built output of the workspace packages it depends on.
echo "Building workspace packages..."
cd "$ROOT_DIR"
pnpm --filter "@hubble.md/ios^..." --if-present build

echo "Building frontend..."
cd "$SCRIPT_DIR"
pnpm vite build

echo "Building Rust library..."
cd "$SRC_TAURI"
cargo build --release --target aarch64-apple-ios --lib

echo "Copying library..."
mkdir -p "$SRC_TAURI/gen/apple/Externals/arm64/release"
cp "$SRC_TAURI/target/aarch64-apple-ios/release/libhubble.a" \
   "$SRC_TAURI/gen/apple/Externals/arm64/release/libapp.a"

echo "Merging Info.ios.plist (file associations) into generated Info.plist..."
python3 - "$SRC_TAURI/gen/apple/hubble_iOS/Info.plist" "$SRC_TAURI/Info.ios.plist" <<'EOF'
import plistlib
import sys

target_path, overlay_path = sys.argv[1], sys.argv[2]

with open(target_path, "rb") as f:
    target = plistlib.load(f)
with open(overlay_path, "rb") as f:
    overlay = plistlib.load(f)

target.update(overlay)

with open(target_path, "wb") as f:
    plistlib.dump(target, f)
EOF

echo "Finding iPhone..."
# Newer devicectl reports a USB-attached device as "connected"; older ones
# use "available (paired)". Both skip stale pairings ("unavailable").
# `|| true` keeps set -e/pipefail from exiting silently when grep finds nothing.
DEVICE_ID=$(xcrun devicectl list devices 2>/dev/null | grep -i "iphone" | grep -i "physical" | grep -iE "[[:space:]](connected|available \(paired\))[[:space:]]" | grep -oE '[0-9A-F]{8}-[0-9A-F-]{16,}' | head -1 || true)
if [ -z "$DEVICE_ID" ]; then
  echo "No available iPhone found. Connect it via USB, unlock it, and trust this Mac."
  exit 1
fi

DEV_MODE=$(xcrun devicectl device info details --device "$DEVICE_ID" 2>/dev/null | grep -i "Developer Mode Status" || true)
if echo "$DEV_MODE" | grep -qi "disabled"; then
  echo "Developer Mode is off on the iPhone."
  echo "Enable it in Settings > Privacy & Security > Developer Mode, then re-run."
  exit 1
fi

echo "Building Xcode project..."
rm -rf "$BUILD_DIR"
# -destination (not -sdk/-arch) so automatic signing resolves provisioning
# against the actual connected device instead of falling back to a generic
# team-wide profile lookup, which fails with a misleading "no devices" error
# on free-tier Apple ID accounts.
BUILD_LOG="$BUILD_DIR.log"
if ! xcodebuild \
  -project "$SRC_TAURI/gen/apple/hubble.xcodeproj" \
  -scheme hubble_iOS \
  -configuration release \
  -destination "id=$DEVICE_ID" \
  CODE_SIGN_STYLE=Automatic \
  DEVELOPMENT_TEAM=9SHT95CC5X \
  -derivedDataPath "$BUILD_DIR" \
  -allowProvisioningUpdates \
  HUBBLE_PREBUILT_RUST=1 \
  build \
  >"$BUILD_LOG" 2>&1; then
  # Multi-line errors (e.g. destination lists) lose context under a line grep,
  # so show the tail of the log as well.
  grep -E "error:" "$BUILD_LOG" || true
  echo "--- last 40 lines ---"
  tail -40 "$BUILD_LOG"
  echo "BUILD FAILED. Full log: $BUILD_LOG"
  exit 1
fi
echo "BUILD SUCCEEDED"

echo "Installing on iPhone..."
xcrun devicectl device install app \
  --device "$DEVICE_ID" \
  "$BUILD_DIR/Build/Products/release-iphoneos/Hubble.app"

echo "Done! App installed on iPhone."

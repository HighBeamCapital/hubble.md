# /// script
# dependencies = ["pillow"]
# ///
"""Regenerate the committed iOS app icon set from the desktop icon master.

Run from anywhere after `pnpm install`, then commit src-tauri/icons/ios:

    uv run apps/ios/generate-ios-icons.py

(or `python3 apps/ios/generate-ios-icons.py` with Pillow installed).

Do not run `tauri icon` with its default output folder instead: it rewrites
src-tauri/icons/icon.png, adds icons for every other platform, and fills
transparency with white.
"""

import subprocess
import tempfile
from pathlib import Path

from PIL import Image

IOS_DIR = Path(__file__).resolve().parent
MASTER = IOS_DIR.parent / "desktop" / "assets" / "icon-master-1024.png"
OUT_DIR = IOS_DIR / "src-tauri" / "icons" / "ios"
# The fill of the master's rounded square. Any other colour outlines the corners.
BACKGROUND = "#0a0a0a"

with tempfile.TemporaryDirectory() as tmp:
    # Flatten before resizing, so transparent pixels cannot darken the edges.
    master = Image.open(MASTER).convert("RGBA")
    flat = Path(tmp) / "flat.png"
    Image.alpha_composite(Image.new("RGBA", master.size, BACKGROUND), master).save(flat)

    subprocess.run(
        ["pnpm", "exec", "tauri", "icon", str(flat), "-o", f"{tmp}/icons",
         "--ios-color", BACKGROUND],
        cwd=IOS_DIR,
        check=True,
    )

    # iOS icons must have no alpha channel, and the CLI always writes RGBA.
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for icon in sorted(Path(tmp, "icons", "ios").glob("*.png")):
        Image.open(icon).convert("RGB").save(OUT_DIR / icon.name, optimize=True)

"use strict";

// electron-builder afterPack hook: embed the Hubble Quick Look extension into
// the packaged Mac app at Contents/PlugIns, where Quick Look discovers it.
//
// The .appex is produced ahead of packaging by scripts/build-quicklook.sh and
// staged at macos/build/HubbleQuickLook.appex. Release builds that must ship
// the extension set HUBBLE_REQUIRE_QUICKLOOK=1, which turns a missing .appex
// into a hard failure instead of a silent omission.

const fs = require("node:fs");
const path = require("node:path");

exports.default = async function afterPack(context) {
	if (context.electronPlatformName !== "darwin") return;

	const projectDir = context.packager.projectDir;
	const appexSource = path.join(
		projectDir,
		"macos",
		"build",
		"HubbleQuickLook.appex",
	);

	if (!fs.existsSync(appexSource)) {
		const message =
			"HubbleQuickLook.appex not found at " +
			appexSource +
			". Run apps/desktop/scripts/build-quicklook.sh on a Mac first.";
		if (process.env.HUBBLE_REQUIRE_QUICKLOOK === "1") {
			throw new Error(message);
		}
		console.warn("[hubble] Skipping Quick Look extension: " + message);
		return;
	}

	const appName =
		(context.packager.appInfo && context.packager.appInfo.productFilename) ||
		"Hubble";
	const plugInsDir = path.join(
		context.appOutDir,
		`${appName}.app`,
		"Contents",
		"PlugIns",
	);
	const appexDest = path.join(plugInsDir, "HubbleQuickLook.appex");

	fs.mkdirSync(plugInsDir, { recursive: true });
	fs.rmSync(appexDest, { recursive: true, force: true });
	fs.cpSync(appexSource, appexDest, { recursive: true });
	console.log(`[hubble] Embedded Quick Look extension at ${appexDest}`);
};

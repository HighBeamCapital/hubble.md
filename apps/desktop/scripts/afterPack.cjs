"use strict";

// electron-builder afterPack hook: embed the Hubble Quick Look extension into
// the packaged Mac app at Contents/PlugIns, where Quick Look discovers it,
// and sign the extension as part of the embed.
//
// The .appex is produced ahead of packaging by scripts/build-quicklook.sh and
// staged at macos/build/HubbleQuickLook.appex. Release builds that must ship
// the extension set HUBBLE_REQUIRE_QUICKLOOK=1, which turns a missing .appex
// into a hard failure instead of a silent omission.
//
// Signing the .appex here is not optional polish. The Xcode target builds
// with code signing off, so the staged .appex carries no bundle signature,
// and electron-builder's own signing pass never fixes that: app-builder-lib
// excludes everything under Contents/PlugIns from the files it signs, so
// the extension would stay unsigned, and codesign then refuses to sign the
// app itself ("code object is not signed at all" in the .appex
// subcomponent). Signing the embedded .appex with its own entitlements
// before electron-builder's pass lets that pass seal it as a resource and
// leave the signature untouched.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// Resolve the identity the extension is signed with, in the same order
// electron-builder resolves the app's: an explicit CSC_NAME wins, then the
// "identity" key of the mac build config, then keychain discovery (a
// Developer ID Application identity first, else the first valid codesigning
// identity), then ad hoc. An explicit null identity in the mac config means
// the build opted out of signing entirely; that returns null here too and
// the caller leaves the extension unsigned, matching the app.
function resolveSigningIdentity(context) {
	if (process.env.CSC_NAME) return process.env.CSC_NAME;

	const configured =
		context.packager.platformSpecificBuildOptions?.identity ??
		context.packager.config?.mac?.identity;
	if (configured === null) return null;
	if (typeof configured === "string" && configured !== "") return configured;

	try {
		const output = execFileSync(
			"security",
			["find-identity", "-v", "-p", "codesigning"],
			{ encoding: "utf8" },
		);
		const identities = [];
		for (const line of output.split("\n")) {
			const match = line.match(/^\s*\d+\)\s+([0-9A-F]{40})\s+"(.+)"\s*$/);
			if (match) identities.push({ hash: match[1], name: match[2] });
		}
		const developerId = identities.find((identity) =>
			identity.name.startsWith("Developer ID Application"),
		);
		const chosen = developerId ?? identities[0];
		if (chosen) return chosen.hash;
	} catch {
		// Keychain discovery is best effort; ad hoc below still produces a
		// valid bundle signature.
	}
	return "-";
}

function signAppex(context, appexDest) {
	const identity = resolveSigningIdentity(context);
	if (identity === null) {
		console.log(
			"[hubble] Signing disabled by the mac identity config; " +
				"leaving the Quick Look extension unsigned like the app.",
		);
		return;
	}

	const entitlements = path.join(
		context.packager.projectDir,
		"macos",
		"HubbleQuickLook",
		"HubbleQuickLook.entitlements",
	);
	const args = ["--force", "--sign", identity];
	if (identity !== "-") {
		// Match the flags electron-builder's own pass applies to the app
		// (secure timestamp, hardened runtime). Neither is available to an
		// ad hoc signature.
		args.push("--timestamp", "--options", "runtime");
	}
	args.push("--entitlements", entitlements, appexDest);
	execFileSync("codesign", args, { stdio: "inherit" });
	console.log(`[hubble] Signed Quick Look extension with identity ${identity}`);
}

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
		console.warn(`[hubble] Skipping Quick Look extension: ${message}`);
		return;
	}

	const appName = context.packager.appInfo?.productFilename || "Hubble";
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

	signAppex(context, appexDest);
};

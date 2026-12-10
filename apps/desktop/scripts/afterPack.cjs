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

// The identity resolution below mirrors electron-builder's own mac signing
// flow (app-builder-lib's MacPackager.sign and macCodeSign.findIdentity, as
// pinned by this repo), so the extension ends up with the same identity the
// app is about to get:
//
// - MacPackager.sign first checks isSignAllowed: no signing on a non-macOS
//   host, and none in a pull request build unless CSC_FOR_PULL_REQUEST
//   opts in. The hook applies the same gate, so it never creates the
//   CSC_LINK keychain or signs in a build whose app stays unsigned.
// - The mac config "identity" is the qualifier. An explicit null skips
//   signing entirely, before any environment variable is consulted.
// - The effective name is the qualifier, or CSC_NAME when no qualifier is
//   set. "-" is the ad hoc qualifier. A name is matched against the
//   keychain identities (substring match, in electron-builder's certificate
//   type order for the configured build type) and the match's SHA-1 hash
//   is what gets passed to codesign, never the raw name.
// - With no name, keychain discovery runs only when
//   CSC_IDENTITY_AUTO_DISCOVERY is not "false".
// - When CSC_LINK is in play, electron-builder imports the certificate
//   into a temporary keychain during its signing step, which runs after
//   this hook. The hook pulls the same keychain file out of the packager's
//   memoized codeSigningInfo (awaiting it creates the keychain early;
//   electron-builder reuses the same value later) and searches and signs
//   against it, so the certificate is visible here too.
// - If nothing resolves, electron-builder falls back to an ad hoc
//   signature on the arm64 and universal targets this repo builds, and so
//   does the hook, with a warning. The one deliberate divergence: if
//   CSC_LINK is set but no keychain file could be obtained, the hook
//   throws instead of silently signing ad hoc while the app gets the real
//   certificate.

const APPLE_CERTIFICATE_PREFIXES = [
	"Developer ID Application:",
	"Developer ID Installer:",
	"3rd Party Mac Developer Application:",
	"3rd Party Mac Developer Installer:",
];

// List the keychain identities the way app-builder-lib's
// getValidIdentities does: the plain list filtered to the Apple
// distribution prefixes, merged with the codesigning-policy list, minus
// the lines that are not identities. Each entry keeps a "line" of
// `HASH "NAME"`, the string electron-builder's matcher runs against.
function listIdentities(keychainFile) {
	const run = (args) => {
		const full = keychainFile ? [...args, keychainFile] : args;
		return execFileSync("/usr/bin/security", full, { encoding: "utf8" });
	};
	const plain = run(["find-identity", "-v"])
		.trim()
		.split("\n")
		.filter((line) =>
			APPLE_CERTIFICATE_PREFIXES.some((prefix) => line.includes(prefix)),
		);
	const codesigning = run(["find-identity", "-v", "-p", "codesigning"])
		.trim()
		.split("\n");
	const seen = new Set();
	const identities = [];
	for (const raw of [...plain, ...codesigning]) {
		if (
			raw.includes("(Missing required extension)") ||
			raw.includes("valid identities found") ||
			raw.includes("iPhone ") ||
			raw.includes("com.apple.idms.appleid.prd.")
		) {
			continue;
		}
		const match = raw.match(/([0-9A-F]{40})\s+"(.+)"/);
		if (!match || seen.has(match[1])) continue;
		seen.add(match[1]);
		identities.push({
			hash: match[1],
			name: match[2],
			line: `${match[1]} "${match[2]}"`,
		});
	}
	return identities;
}

// Mirror of app-builder-lib's _findIdentity for one certificate type,
// including its Developer ID fallback: when no line carries the type
// prefix, the first candidate that is not an Apple distribution identity
// and not a Mac Developer identity wins. (That fallback is how an
// "Apple Development" certificate gets picked for a distribution build.)
function findByType(identities, type, name) {
	const candidates = identities.filter(
		(identity) => name == null || identity.line.includes(name),
	);
	const typed = candidates.find((identity) =>
		identity.line.includes(`${type}:`),
	);
	if (typed) return typed;
	if (type === "Developer ID Application") {
		const fallback = candidates.find(
			(identity) =>
				!APPLE_CERTIFICATE_PREFIXES.some((prefix) =>
					identity.line.includes(prefix),
				) && !identity.line.includes("Mac Developer:"),
		);
		if (fallback) return fallback;
	}
	return null;
}

function searchIdentities(keychainFile, name, options) {
	const identities = listIdentities(keychainFile);
	// Certificate type order from getCertificateTypes, plus the extra
	// "Mac Developer" attempt MacPackager.sign makes for a build whose
	// type is neither development nor explicitly distribution.
	const isDevelopment = options.type === "development";
	const types = isDevelopment
		? ["Mac Developer", "Developer ID Application"]
		: ["Developer ID Application"];
	for (const type of types) {
		const found = findByType(identities, type, name);
		if (found) return found;
	}
	if (!isDevelopment && options.type !== "distribution") {
		return findByType(identities, "Mac Developer", name);
	}
	return null;
}

// Mirror of app-builder-lib's isSignAllowed check, which MacPackager.sign
// runs before it looks at any identity: signing is skipped on a non-macOS
// host, and in a pull request build unless CSC_FOR_PULL_REQUEST opts in.
// The hook applies the same gate so it never creates the CSC_LINK
// keychain, or signs the extension, in a build whose app stays unsigned.
function isSignAllowed() {
	if (process.platform !== "darwin") return false;
	const isSet = (value) => Boolean(value) && value !== "false";
	const isPullRequest =
		isSet(process.env.TRAVIS_PULL_REQUEST) ||
		isSet(process.env.CIRCLE_PULL_REQUEST) ||
		isSet(process.env.BITRISE_PULL_REQUEST) ||
		isSet(process.env.APPVEYOR_PULL_REQUEST_NUMBER) ||
		isSet(process.env.GITHUB_BASE_REF);
	if (!isPullRequest) return true;
	const cscForPr = process.env.CSC_FOR_PULL_REQUEST?.trim();
	return cscForPr === "true" || cscForPr === "" || cscForPr === "1";
}

async function resolveSigning(context) {
	if (!isSignAllowed()) {
		console.log(
			"[hubble] Code signing is not allowed for this build " +
				"(non-macOS host, or a pull request build without " +
				"CSC_FOR_PULL_REQUEST); leaving the Quick Look extension " +
				"unsigned like the app.",
		);
		return null;
	}
	const options = context.packager.platformSpecificBuildOptions ?? {};
	const qualifier = options.identity;
	if (qualifier === null) {
		console.log(
			"[hubble] The mac identity config is null, opting this " +
				"build out of signing; leaving the Quick Look extension " +
				"unsigned like the app.",
		);
		return null;
	}

	// Awaiting the packager's memoized codeSigningInfo creates the
	// CSC_LINK temporary keychain now instead of in electron-builder's
	// signing step; the memoized value is reused there, so nothing is
	// created twice.
	let keychainFile = process.env.CSC_KEYCHAIN || null;
	if (context.packager.codeSigningInfo) {
		const info = await context.packager.codeSigningInfo.value;
		if (info?.keychainFile) keychainFile = info.keychainFile;
	}
	const cscLink =
		options.cscLink || process.env.CSC_LINK || context.packager.config?.cscLink;
	if (cscLink && !keychainFile) {
		throw new Error(
			"CSC_LINK is set but electron-builder's temporary keychain was " +
				"not available to the afterPack hook, so the Quick Look " +
				"extension cannot be signed with the same identity as the " +
				"app. Set CSC_NAME or the mac identity config instead.",
		);
	}

	// findIdentity treats a whitespace-only name as unset and trims any
	// other name before matching; do the same, so a CSC_NAME with a
	// trailing newline from a CI secret still matches.
	const rawName = qualifier || process.env.CSC_NAME;
	const name = rawName && rawName.trim() !== "" ? rawName.trim() : null;
	if (name === "-") return { identity: "-", keychainFile };
	if (name) {
		for (const prefix of APPLE_CERTIFICATE_PREFIXES) {
			if (name.startsWith(prefix)) {
				throw new Error(
					`Remove the prefix "${prefix}" from the signing identity ` +
						"name; the matching certificate is chosen automatically.",
				);
			}
		}
		const found = searchIdentities(keychainFile, name, options);
		if (found) return { identity: found.hash, keychainFile };
		console.warn(
			`[hubble] No keychain identity matches "${name}"; ` +
				"signing the Quick Look extension ad hoc, as " +
				"electron-builder does for the app in this case.",
		);
		return { identity: "-", keychainFile };
	}

	if (process.env.CSC_IDENTITY_AUTO_DISCOVERY !== "false") {
		let found = null;
		try {
			found = searchIdentities(keychainFile, null, options);
		} catch (error) {
			console.warn(
				"[hubble] Keychain identity discovery failed; " +
					"signing the Quick Look extension ad hoc.",
				error,
			);
		}
		if (found) return { identity: found.hash, keychainFile };
		console.warn(
			"[hubble] No signing identity found in the keychain; " +
				"signing the Quick Look extension ad hoc.",
		);
	}
	return { identity: "-", keychainFile };
}

async function signAppex(context, appexDest) {
	const resolved = await resolveSigning(context);
	if (resolved === null) return;
	const { identity, keychainFile } = resolved;

	const entitlements = path.join(
		context.packager.projectDir,
		"macos",
		"HubbleQuickLook",
		"HubbleQuickLook.entitlements",
	);
	const args = ["--force", "--sign", identity];
	if (keychainFile) args.push("--keychain", keychainFile);
	if (identity !== "-") {
		// Match the flags electron-builder's own pass applies to the app,
		// read from the same mac options. The app pass collapses the
		// timestamp option with `|| undefined` before handing it to
		// osx-sign, so a null or empty value still means the default secure
		// timestamp; only a non-empty string overrides the server. The
		// hardened runtime flag follows the config the same way. Both
		// flags are skipped for an ad hoc signature: a secure timestamp
		// needs a real identity, and the runtime flag, though codesign
		// would accept it ad hoc, is omitted on purpose so an ad hoc
		// extension keeps the form verified by hand.
		const options = context.packager.platformSpecificBuildOptions ?? {};
		if (typeof options.timestamp === "string" && options.timestamp !== "") {
			args.push(`--timestamp=${options.timestamp}`);
		} else {
			args.push("--timestamp");
		}
		if (options.hardenedRuntime !== false) {
			args.push("--options", "runtime");
		}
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

	await signAppex(context, appexDest);
};

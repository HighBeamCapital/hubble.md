import { isInFolder } from "./folder";

/**
 * The URL an HTML artifact loads from, in desktop's `toAssetUrl` shape. Only
 * the root slash is encoded; the others stay real separators so the artifact's
 * relative links resolve next to it. src-tauri/src/asset_path.rs decodes this.
 *
 * WKWebView keeps the custom scheme as written. The
 * `http://hubble-asset.localhost` form is for Windows and Android, which Hubble
 * iOS doesn't target.
 *
 * Returns null for anything but an absolute file path.
 */
export function toAssetUrl(path: string, suffix = ""): string | null {
	if (!path.startsWith("/")) return null;
	const encoded = path.slice(1).split("/").map(encodeURIComponent).join("/");
	return `hubble-asset://local/%2F${encoded}${suffix}`;
}

/**
 * The directory the protocol may serve while `filePath` is open, as arguments
 * to `set_asset_root`: the folder for a file inside it, otherwise only the
 * file's own directory.
 */
export function assetRootFor(
	filePath: string | null,
	folderPath: string | null,
): { folder: string | null; file: string | null } {
	if (!filePath) return { folder: null, file: null };
	return isInFolder(filePath, folderPath)
		? { folder: folderPath, file: null }
		: { folder: null, file: filePath };
}

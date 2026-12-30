import { dirname, joinPath, normalizePath } from "./filePath";
import { isInFolder } from "./folder";

// Same patterns as desktop's EmbedExtension, so a note embeds on both or neither.
const BLOCKED_IFRAME_SCHEME = /^(file:|data:|javascript:|hubble-asset:)/i;
const LOCAL_IFRAME_SRC = /^(\.{1,2}\/|[^:/\\]+(?:\/|$)).*\.html(?:[?#].*)?$/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export type EmbedTarget = { path: string } | { error: string };

/**
 * Resolves an iframe embed to a local .html file inside the opened folder. Any
 * query or hash is dropped, since the file is rendered from its contents.
 */
export function resolveEmbedSource({
	src,
	notePath,
	folderPath,
}: {
	src: string;
	notePath: string;
	folderPath: string | null;
}): EmbedTarget {
	if (
		!src.trim() ||
		BLOCKED_IFRAME_SCHEME.test(src) ||
		HAS_SCHEME.test(src) ||
		/^[\\/]/.test(src) ||
		!LOCAL_IFRAME_SRC.test(src)
	) {
		return { error: "Iframe embed src must be a local .html path." };
	}
	// Access to a note opened on its own doesn't cover its neighbors.
	if (!folderPath || !isInFolder(notePath, folderPath)) {
		return { error: "Open this note's folder to show its embeds." };
	}
	const file = src.split(/[?#]/, 1)[0] ?? src;
	const path = normalizePath(joinPath(dirname(notePath) ?? folderPath, file));
	if (!isInFolder(path, folderPath)) {
		return { error: "Iframe embed src must stay inside the folder." };
	}
	return { path };
}

import { dirname, joinPath, normalizePath } from "./filePath";
import { isInFolder } from "./folder";

export type ImageSource =
	| { kind: "direct"; url: string }
	| { kind: "local"; path: string }
	| { kind: "unavailable" };

const DIRECT_SRC = /^(https?:|data:)/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Where an image in a note should load from. Local paths are relative to the
 * note and may not leave the opened folder, or the note's own directory when
 * the note was opened on its own.
 */
export function resolveImageSource({
	src,
	notePath,
	folderPath,
}: {
	src: string;
	notePath: string;
	folderPath: string | null;
}): ImageSource {
	const unavailable: ImageSource = { kind: "unavailable" };
	if (!src.trim()) return unavailable;
	if (DIRECT_SRC.test(src)) return { kind: "direct", url: src };

	let relative = src;
	try {
		relative = decodeURIComponent(src);
	} catch {
		/* keep the raw src */
	}
	// Checked after decoding so "%2F..." can't slip through as relative.
	if (HAS_SCHEME.test(relative) || /^[\\/]/.test(relative)) return unavailable;

	const noteDir = dirname(notePath);
	if (!noteDir) return unavailable;
	const root =
		folderPath && isInFolder(notePath, folderPath) ? folderPath : noteDir;
	const path = normalizePath(joinPath(noteDir, relative));
	return isInFolder(path, root) ? { kind: "local", path } : unavailable;
}

const IMAGE_TYPES: Record<string, string> = {
	avif: "image/avif",
	bmp: "image/bmp",
	gif: "image/gif",
	heic: "image/heic",
	jpeg: "image/jpeg",
	jpg: "image/jpeg",
	png: "image/png",
	svg: "image/svg+xml",
	webp: "image/webp",
};

/** WebKit won't render an SVG blob without its MIME type. */
export function imageMimeType(path: string): string {
	const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
	return IMAGE_TYPES[extension] ?? "";
}

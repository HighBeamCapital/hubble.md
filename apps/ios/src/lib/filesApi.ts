import { hasMarkdownExtension, withMarkdownExtension } from "@hubble.md/editor";
import { z } from "zod/v4";
import { joinPath } from "./filePath";
import { isInFolder } from "./folder";
import {
	applyPatchToMarkdown,
	type HtmlAppFilePatch,
	parseMarkdownFile,
} from "./htmlAppFileApi";
import { type DirectoryListing, listFiles } from "./listFiles";

/**
 * The `window.hubble.files` methods for artifacts on iOS. Message shapes, path
 * rules and schemas mirror desktop's IframeView.
 */

// Under the runtime's 10s request timeout, so an artifact that was told the
// request failed can't have its file deleted by a later tap.
export const REMOVE_CONFIRM_MS = 9000;
const MAX_GLOB_LENGTH = 256;

const NO_WORKSPACE = "Open a workspace to query files.";
const CHANGED_ON_DISK =
	"Cannot update: the open file changed on disk and has unsaved edits.";
const BUSY = "The open file is being saved. Try again.";
const MAX_DISK_READS = 3;
const CANCELLED = "File deletion was cancelled.";
const OUTSIDE = "File path must stay inside the workspace.";
const NOT_MARKDOWN = "File path must point to a Markdown file.";
const GENERIC = "Hubble couldn't complete the file request.";

export type FilesRequest = {
	type?: unknown;
	id?: unknown;
	method?: unknown;
	params?: unknown;
	token?: unknown;
};

export type FilesResponse =
	| { ok: true; value: unknown }
	| { ok: false; error: { message: string } };

/** The frame a request came from. */
export type FilesFrame = {
	/** The file that was open when the frame mounted: the artifact or its note. */
	ownerPath: string;
	/** Aborts when the frame goes away. */
	signal: AbortSignal;
};

/** Native commands, scoped by Rust to the opened folder. */
export type FilesBackend = {
	list(folder: string, path: string): Promise<DirectoryListing>;
	inspect(
		folder: string,
		path: string,
		openPath: string | null,
	): Promise<{ exists: boolean; sameFile: boolean; sameEntry: boolean }>;
	read(folder: string, path: string): Promise<string>;
	create(folder: string, path: string, content: string): Promise<void>;
	update(folder: string, path: string, content: string): Promise<void>;
	remove(folder: string, path: string): Promise<void>;
};

export type FilesHost = {
	folder(): string | null;
	activePath(): string | null;
	/** The open file's text, including unsaved edits. */
	content(): string;
	isDirty(): boolean;
	/** The text last known to be on disk for the open file. */
	baseline(): string;
	/** Counts autosave writes, which run outside this API's queue. */
	saves(): { started: number; settled: number };
	/** Replaces the open note's text `previous` with newer text from disk. */
	showDisk(path: string, previous: string, disk: string): void;
	/** Shows `next` for the open note after it was written over `previous`. */
	showSaved(path: string, previous: string, next: string): void;
	/** Stops saves to the open note before it is deleted. */
	detachOpenNote(): { close(): void | Promise<void>; restore(): void };
	openNote(path: string): Promise<void>;
	confirmRemove(path: string, signal: AbortSignal): Promise<boolean>;
};

/** An error whose message the artifact may see. */
class FilesError extends Error {}

const propertyValueSchema = z.union([
	z.string(),
	z.number().finite(),
	z.boolean(),
	z.array(z.string()),
	z.null(),
]);
const propertiesSchema = z.record(z.string(), propertyValueSchema);
const workspacePathSchema = z
	.string()
	.refine(isSafeWorkspacePath, "File path must be workspace-relative.");
const markdownPathSchema = workspacePathSchema.refine(
	hasMarkdownExtension,
	NOT_MARKDOWN,
);
const createInputSchema = z
	.object({
		// Checked again after adding the extension: desktop's helper turns
		// "x#y.js" into "x.md#y.js".
		path: workspacePathSchema
			.transform(withMarkdownExtension)
			.refine(hasMarkdownExtension, NOT_MARKDOWN),
		body: z.string().optional().default(""),
		properties: propertiesSchema.optional(),
		open: z.boolean().optional(),
	})
	.strict();
const filePatchSchema = z
	.object({
		body: z.string().optional(),
		properties: propertiesSchema.optional(),
	})
	.strict()
	.refine(
		(patch) => patch.body !== undefined || patch.properties !== undefined,
		{ message: "Pass body, properties, or both." },
	);

function isSafeWorkspacePath(path: string): boolean {
	if (
		!path ||
		path.startsWith("/") ||
		path.includes(":") ||
		// Desktop treats a backslash as a separator; here it would name a file.
		path.includes("\\") ||
		path.includes("\0")
	) {
		return false;
	}
	return !path
		.split("/")
		.some((part) => part === "" || part === "." || part === "..");
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
	const result = schema.safeParse(value);
	if (result.success) return result.data;
	throw new FilesError(result.error.issues[0]?.message ?? "Invalid input");
}

function patchMarkdown(markdown: string, patch: HtmlAppFilePatch): string {
	try {
		return applyPatchToMarkdown(markdown, patch);
	} catch (error) {
		// Its messages describe the patch, never the device.
		throw new FilesError(error instanceof Error ? error.message : GENERIC);
	}
}

/** Maps a native refusal code, keeping system errors and device paths out. */
function errorMessage(error: unknown, path: string | null): string {
	if (error instanceof FilesError) return error.message;
	switch (error) {
		case "outside":
			return OUTSIDE;
		case "not_markdown":
		case "not_file":
			return NOT_MARKDOWN;
		case "not_found":
			return `File not found: ${path}`;
		case "no_folder":
			return NO_WORKSPACE;
		default:
			console.error("Files API request failed:", error);
			return GENERIC;
	}
}

/**
 * The request in a message, or null unless this frame's window posted it with
 * this frame's token.
 */
export function filesRequestFromFrame(
	event: { data: unknown; source: unknown },
	frame: { token: string; window: unknown },
): FilesRequest | null {
	if (!frame.window || event.source !== frame.window) return null;
	const data = event.data as FilesRequest | null;
	if (data?.token !== frame.token || data.type !== "hubble:request") {
		return null;
	}
	return data;
}

/** Runs the work handed to it one piece at a time, in order. */
function serialQueue() {
	let tail: Promise<unknown> = Promise.resolve();
	return <T>(work: () => Promise<T>): Promise<T> => {
		const result = tail.then(work);
		tail = result.catch(() => {});
		return result;
	};
}

export function createFilesApi(host: FilesHost, backend: FilesBackend) {
	// Writes and navigation run one at a time, so two patches to a note can't
	// both start from the same text.
	const writes = serialQueue();
	// Listing is the expensive read, so an artifact gets one walk at a time.
	const lists = serialQueue();
	let confirming = false;

	const workspaceFor = (frame: FilesFrame): string => {
		const folder = host.folder();
		// The owner checks keep out a frame from a file opened on its own, even
		// while a folder is also open, and one the app is about to replace.
		if (
			frame.signal.aborted ||
			!folder ||
			!isInFolder(frame.ownerPath, folder) ||
			host.activePath() !== frame.ownerPath
		) {
			throw new FilesError(NO_WORKSPACE);
		}
		return folder;
	};

	/** Queues `work`, checking the frame again when its turn comes. */
	const enqueue = <T>(
		frame: FilesFrame,
		work: (folder: string) => Promise<T>,
	): Promise<T> => writes(async () => work(workspaceFor(frame)));

	const removeFile = async (
		frame: FilesFrame,
		folder: string,
		path: string,
	) => {
		if (confirming) {
			throw new FilesError("Another file deletion is awaiting confirmation.");
		}
		confirming = true;
		const cancel = new AbortController();
		const abort = () => cancel.abort();
		const timer = setTimeout(abort, REMOVE_CONFIRM_MS);
		frame.signal.addEventListener("abort", abort);
		try {
			if (!(await backend.inspect(folder, path, null)).exists) {
				throw "not_found";
			}
			const confirmed = await host.confirmRemove(path, cancel.signal);
			if (!confirmed || cancel.signal.aborted) throw new FilesError(CANCELLED);
		} finally {
			clearTimeout(timer);
			frame.signal.removeEventListener("abort", abort);
			confirming = false;
		}
		await enqueue(frame, async (current) => {
			const openPath = host.activePath();
			const found = await backend.inspect(current, path, openPath);
			// A pending or unmount save would bring the open note back.
			const detached = found.sameEntry ? host.detachOpenNote() : null;
			try {
				await backend.remove(current, path);
			} catch (error) {
				detached?.restore();
				throw error;
			}
			await detached?.close();
		});
	};

	const run = async (
		request: FilesRequest,
		frame: FilesFrame,
		params: Record<string, unknown>,
	): Promise<unknown> => {
		const folder = workspaceFor(frame);
		if (request.method === "files.list") {
			const glob = typeof params.glob === "string" ? params.glob : "**/*";
			if (glob.length > MAX_GLOB_LENGTH) {
				throw new FilesError("Glob is too long.");
			}
			// Checked per directory, so a walk stops when its frame goes away.
			return lists(() =>
				listFiles(async (dir) => backend.list(workspaceFor(frame), dir), glob),
			);
		}
		if (request.method === "files.read") {
			const path = parseInput(markdownPathSchema, params.path);
			return parseMarkdownFile(path, await backend.read(folder, path));
		}
		if (request.method === "files.open") {
			const path = parseInput(markdownPathSchema, params.path);
			await enqueue(frame, async (current) => {
				if (!(await backend.inspect(current, path, null)).exists) {
					throw "not_found";
				}
				try {
					await host.openNote(joinPath(current, path));
				} catch {
					throw new FilesError(`Couldn't open ${path}`);
				}
			});
			return { path };
		}
		if (request.method === "files.create") {
			const input =
				params.input && typeof params.input === "object"
					? params.input
					: params;
			const { path, body, properties, open } = parseInput(
				createInputSchema,
				input,
			);
			const patch: HtmlAppFilePatch = { body };
			if (properties !== undefined) patch.properties = properties;
			const markdown = patchMarkdown("", patch);
			await enqueue(frame, async (current) => {
				await backend.create(current, path, markdown).catch((error) => {
					// Named here because `path` now has its extension.
					if (error !== "exists") throw error;
					throw new FilesError(`File already exists: ${path}`);
				});
				if (open !== true) return;
				// The file exists now, so a failed open isn't a failed create. The
				// app reports it to the user.
				await host.openNote(joinPath(current, path)).catch(() => {});
			});
			return parseMarkdownFile(path, markdown);
		}
		if (request.method === "files.update") {
			const path = parseInput(markdownPathSchema, params.path);
			const patch = parseInput(filePatchSchema, params.patch);
			return enqueue(frame, async (current) => {
				const openPath = host.activePath();
				const found = await backend.inspect(current, path, openPath);
				if (!found.exists) throw "not_found";
				if (openPath && found.sameFile) {
					// iOS doesn't watch the open file, so a synced change shows up
					// only by reading it.
					let disk: string;
					let content: string;
					let dirty: boolean;
					for (let reads = 1; ; reads++) {
						const baseline = host.baseline();
						const saves = host.saves();
						disk = await backend.read(current, path);
						// Navigation isn't queued: another note's text may be open now.
						workspaceFor(frame);
						// Taken after the awaits, so typing during them counts.
						content = host.content();
						dirty = host.isDirty();
						// A save during the read can leave these bytes older than the
						// editor, or half written. One that rewrites unchanged text moves
						// no baseline, so bytes about to replace a clean editor also need
						// a read that no save overlapped.
						const overlapped =
							saves.started !== saves.settled ||
							host.saves().started !== saves.started;
						const replaces = !dirty && disk !== content;
						if (host.baseline() === baseline && !(replaces && overlapped)) {
							break;
						}
						if (reads === MAX_DISK_READS) throw new FilesError(BUSY);
					}
					// A body patch needs a clean note, as on desktop.
					if (Object.keys(patch).includes("body") && dirty) {
						throw new FilesError(
							"Cannot update body while the open file has unsaved edits.",
						);
					}
					// Disk matching the editor is a save whose baseline is still pending.
					if (dirty && disk !== host.baseline() && disk !== content) {
						throw new FilesError(CHANGED_ON_DISK);
					}
					// A properties patch applies on top of unsaved text.
					const previous = dirty ? content : disk;
					const next = patchMarkdown(previous, patch);
					// Before the write, so typing during it starts from the disk text.
					if (previous !== content) host.showDisk(openPath, content, disk);
					await backend.update(current, path, next);
					host.showSaved(openPath, previous, next);
					return parseMarkdownFile(path, next);
				}
				const next = patchMarkdown(await backend.read(current, path), patch);
				await backend.update(current, path, next);
				return parseMarkdownFile(path, next);
			});
		}
		if (request.method === "files.remove") {
			const path = parseInput(markdownPathSchema, params.path);
			await removeFile(frame, folder, path);
			return { path };
		}
		throw new FilesError(
			`Unknown Hubble HTML app method: ${String(request.method)}`,
		);
	};

	return async function handle(
		request: FilesRequest,
		frame: FilesFrame,
	): Promise<FilesResponse> {
		const params =
			request.params && typeof request.params === "object"
				? (request.params as Record<string, unknown>)
				: {};
		try {
			return { ok: true, value: await run(request, frame, params) };
		} catch (error) {
			const path = typeof params.path === "string" ? params.path : null;
			return { ok: false, error: { message: errorMessage(error, path) } };
		}
	};
}

export type FilesApiHandler = ReturnType<typeof createFilesApi>;

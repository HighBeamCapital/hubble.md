import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createFilesApi,
	type FilesBackend,
	type FilesRequest,
	filesRequestFromFrame,
	REMOVE_CONFIRM_MS,
} from "./filesApi";
import { createOpenNoteHost } from "./openNoteHost";

const FOLDER = "/notes";
const APP = "/notes/app.html";
const NOTE = "/notes/open.md";

function setup({
	owner = APP,
	folder = FOLDER as string | null,
	files = {} as Record<string, string>,
} = {}) {
	const disk = new Map(
		Object.entries({ "a.md": "# A", "open.md": "old", ...files }),
	);
	const absolute = (path: string) => `${FOLDER}/${path}`;
	const backend = {
		list: vi.fn(async () => ({
			entries: [...disk.keys()].map((name) => ({
				name,
				is_dir: false,
				modified_at: 1,
				size: 1,
			})),
			ignore_files: [],
		})),
		inspect: vi.fn(async (_: string, path: string, open: string | null) => ({
			exists: disk.has(path),
			sameFile: open === absolute(path),
			sameEntry: open === absolute(path),
		})),
		read: vi.fn(async (_: string, path: string) => {
			const text = disk.get(path);
			if (text === undefined) throw "not_found";
			return text;
		}),
		create: vi.fn(async (_: string, path: string, content: string) => {
			if (disk.has(path)) throw "exists";
			disk.set(path, content);
		}),
		update: vi.fn(async (_: string, path: string, content: string) => {
			disk.set(path, content);
		}),
		remove: vi.fn(async (_: string, path: string) => {
			disk.delete(path);
		}),
	} satisfies FilesBackend;

	const activePathRef = { current: owner as string | null };
	const markdownRef = { current: "old" };
	const baselineRef = { current: "old" };
	const savesRef = { current: { started: 0, settled: 0 } };
	const showText = vi.fn();
	const closeView = vi.fn();
	const openNote = vi.fn(async (path: string) => {
		activePathRef.current = path;
	});
	const confirmRemove = vi.fn(
		async (_path: string, _signal: AbortSignal) => true,
	);
	const handle = createFilesApi(
		{
			...createOpenNoteHost({
				activePathRef,
				markdownRef,
				baselineRef,
				savesRef,
				showText,
				closeView,
			}),
			folder: () => folder,
			openNote,
			confirmRemove,
		},
		backend,
	);
	const gone = new AbortController();
	const call = (method: unknown, params?: unknown) =>
		handle(
			{ type: "hubble:request", id: 1, method, params },
			{ ownerPath: owner, signal: gone.signal },
		);
	const writes = () =>
		backend.create.mock.calls.length +
		backend.update.mock.calls.length +
		backend.remove.mock.calls.length;
	return {
		call,
		disk,
		backend,
		openNote,
		confirmRemove,
		showText,
		closeView,
		writes,
		gone,
		activePathRef,
		markdownRef,
		baselineRef,
		savesRef,
	};
}

const failure = (message: string) => ({ ok: false, error: { message } });

afterEach(() => vi.useRealTimers());

describe("filesRequestFromFrame", () => {
	const window = {};
	const frame = { token: "t", window };
	const data: FilesRequest = { type: "hubble:request", token: "t" };

	it("accepts the frame's own window with its token", () => {
		expect(filesRequestFromFrame({ data, source: window }, frame)).toBe(data);
	});

	it.each([
		["another window", data, {}],
		["a wrong token", { ...data, token: "x" }, window],
		["no token", { type: "hubble:request" }, window],
		["another type", { ...data, type: "hubble:response" }, window],
		["no data", null, window],
	])("ignores %s", (_, message, source) => {
		expect(filesRequestFromFrame({ data: message, source }, frame)).toBeNull();
	});

	it("ignores everything before the frame has a window", () => {
		expect(
			filesRequestFromFrame(
				{ data, source: null },
				{ token: "t", window: null },
			),
		).toBeNull();
	});
});

describe("files API", () => {
	it("lists a folder name the other methods refuse", async () => {
		const t = setup();
		t.backend.list.mockImplementation(async (...args: unknown[]) => ({
			entries: [
				{
					name: args[1] ? "n.md" : "Q1:Q2",
					is_dir: !args[1],
					modified_at: 1,
					size: 1,
				},
			],
			ignore_files: [],
		}));
		expect(await t.call("files.list")).toMatchObject({
			ok: true,
			value: [{ path: "Q1:Q2/n.md" }],
		});
		expect((await t.call("files.read", { path: "Q1:Q2/n.md" })).ok).toBe(false);
	});

	it("lists, reads, creates, updates and opens", async () => {
		const t = setup();
		expect(await t.call("files.list", { glob: "a*" })).toEqual({
			ok: true,
			value: [{ name: "a.md", path: "a.md", modified_at: 1, size: 1 }],
		});
		expect(await t.call("files.read", { path: "a.md" })).toEqual({
			ok: true,
			value: { path: "a.md", body: "# A", properties: {} },
		});
		expect(
			await t.call("files.create", {
				input: { path: "new/n", body: "hi", properties: { done: true } },
			}),
		).toEqual({
			ok: true,
			value: { path: "new/n.md", body: "hi", properties: { done: true } },
		});
		expect(t.disk.get("new/n.md")).toBe("---\ndone: true\n---\nhi");
		expect(
			await t.call("files.update", { path: "a.md", patch: { body: "B" } }),
		).toMatchObject({ ok: true, value: { body: "B" } });
		expect(t.disk.get("a.md")).toBe("B");
		expect(await t.call("files.open", { path: "a.md" })).toEqual({
			ok: true,
			value: { path: "a.md" },
		});
		expect(t.openNote).toHaveBeenCalledWith("/notes/a.md");
	});

	it("opens a created file when asked", async () => {
		const t = setup();
		await t.call("files.create", { input: { path: "n", open: true } });
		expect(t.openNote).toHaveBeenCalledWith("/notes/n.md");
	});

	it("reports a missing or existing file by relative path", async () => {
		const t = setup();
		expect(await t.call("files.read", { path: "no.md" })).toEqual(
			failure("File not found: no.md"),
		);
		expect(await t.call("files.create", { input: { path: "a" } })).toEqual(
			failure("File already exists: a.md"),
		);
		expect(
			await t.call("files.update", { path: "no.md", patch: { body: "" } }),
		).toEqual(failure("File not found: no.md"));
		expect(await t.call("files.open", { path: "no.md" })).toEqual(
			failure("File not found: no.md"),
		);
		expect(await t.call("files.remove", { path: "no.md" })).toEqual(
			failure("File not found: no.md"),
		);
		expect(t.confirmRemove).not.toHaveBeenCalled();
		expect(t.writes()).toBe(1);
	});

	it("runs one listing at a time", async () => {
		const t = setup();
		let running = 0;
		let most = 0;
		t.backend.list.mockImplementation(async () => {
			most = Math.max(most, ++running);
			await new Promise((resolve) => setTimeout(resolve, 1));
			running--;
			return { entries: [], ignore_files: [] };
		});
		await Promise.all([t.call("files.list"), t.call("files.list")]);
		expect(most).toBe(1);
	});

	it("keeps system errors and device paths out of responses", async () => {
		const t = setup();
		vi.spyOn(console, "error").mockImplementation(() => {});
		t.backend.read.mockRejectedValueOnce("EPERM /var/mobile/notes/a.md");
		expect(await t.call("files.read", { path: "a.md" })).toEqual(
			failure("Hubble couldn't complete the file request."),
		);
	});

	it.each([
		["files.nope", {}],
		[undefined, {}],
		["files.read", undefined],
		["files.read", { path: 3 }],
		["files.create", { input: { path: "n", extra: 1 } }],
		["files.create", { input: { path: "n", body: 3 } }],
		["files.create", { input: { path: "n", properties: { a: {} } } }],
		["files.create", { input: { path: "x#y.js" } }],
		["files.update", { path: "a.md", patch: {} }],
		["files.update", { path: "a.md" }],
		["files.update", { path: "a.md", patch: { nope: 1 } }],
		["files.update", { path: "a.md", patch: { properties: { "a:": "b" } } }],
		["files.list", { glob: "a".repeat(300) }],
	])("rejects %s %j without side effects", async (method, params) => {
		const t = setup();
		const response = await t.call(method, params);
		expect(response.ok).toBe(false);
		expect(t.writes()).toBe(0);
		expect(t.openNote).not.toHaveBeenCalled();
		expect(t.confirmRemove).not.toHaveBeenCalled();
	});

	it.each([
		"/etc/passwd.md",
		"../out.md",
		"a/../../out.md",
		"a//b.md",
		"..\\out.md",
		"a\0.md",
		"file:///x.md",
		"app.js",
		"page.html",
		"",
	])("refuses the path %j before touching the folder", async (path) => {
		const t = setup();
		for (const [method, params] of [
			["files.read", { path }],
			["files.open", { path }],
			["files.update", { path, patch: { body: "" } }],
			["files.remove", { path }],
		] as const) {
			expect((await t.call(method, params)).ok).toBe(false);
		}
		expect(t.backend.inspect).not.toHaveBeenCalled();
		expect(t.backend.read).not.toHaveBeenCalled();
		expect(t.writes()).toBe(0);
	});

	it("never decodes percent escapes into traversal", async () => {
		const t = setup();
		await t.call("files.read", { path: "%2E%2E%2Fout.md" });
		expect(t.backend.read).toHaveBeenCalledWith(FOLDER, "%2E%2E%2Fout.md");
	});

	it("passes on a native containment refusal", async () => {
		const t = setup();
		t.backend.create.mockRejectedValueOnce("outside");
		expect(await t.call("files.create", { input: { path: "link/n" } })).toEqual(
			failure("File path must stay inside the workspace."),
		);
	});
});

describe("files API workspace", () => {
	const methods = [
		["files.list", {}],
		["files.read", { path: "a.md" }],
		["files.open", { path: "a.md" }],
		["files.create", { input: { path: "n" } }],
		["files.update", { path: "a.md", patch: { body: "" } }],
		["files.remove", { path: "a.md" }],
	] as const;

	it.each([
		["no folder", { folder: null }],
		["a file outside the folder", { owner: "/elsewhere/app.html" }],
	])("refuses every method for %s", async (_, options) => {
		const t = setup(options);
		for (const [method, params] of methods) {
			expect(await t.call(method, params)).toEqual(
				failure("Open a workspace to query files."),
			);
		}
		expect(t.backend.inspect).not.toHaveBeenCalled();
		expect(t.backend.read).not.toHaveBeenCalled();
		expect(t.backend.list).not.toHaveBeenCalled();
		expect(t.writes()).toBe(0);
	});

	it("refuses a frame once another file is open", async () => {
		const t = setup();
		t.activePathRef.current = "/notes/other.md";
		expect((await t.call("files.read", { path: "a.md" })).ok).toBe(false);
	});

	it("drops a queued write when its frame goes away", async () => {
		const t = setup();
		const pending = t.call("files.create", { input: { path: "n" } });
		t.gone.abort();
		expect((await pending).ok).toBe(false);
		expect(t.writes()).toBe(0);
	});
});

describe("files.update on the open note", () => {
	const inNote = () => setup({ owner: NOTE });

	it("updates a clean note on disk and in the editor", async () => {
		const t = inNote();
		await t.call("files.update", { path: "open.md", patch: { body: "new" } });
		expect(t.disk.get("open.md")).toBe("new");
		expect(t.markdownRef.current).toBe("new");
		expect(t.baselineRef.current).toBe("new");
		expect(t.showText).toHaveBeenCalledWith("old", "new");
	});

	it("refuses a body patch while there are unsaved edits", async () => {
		const t = inNote();
		t.markdownRef.current = "typed";
		expect(
			await t.call("files.update", { path: "open.md", patch: { body: "new" } }),
		).toEqual(
			failure("Cannot update body while the open file has unsaved edits."),
		);
		expect(t.writes()).toBe(0);
		expect(t.markdownRef.current).toBe("typed");
	});

	it("applies properties on top of unsaved edits, like desktop", async () => {
		const t = inNote();
		t.markdownRef.current = "typed";
		await t.call("files.update", {
			path: "open.md",
			patch: { properties: { done: true } },
		});
		expect(t.disk.get("open.md")).toBe("---\ndone: true\n---\ntyped");
		expect(t.markdownRef.current).toBe("---\ndone: true\n---\ntyped");
	});

	const synced = "---\nrev: 2\n---\nsynced";
	const tick = { properties: { done: true } };

	it("patches newer disk text when the editor is clean", async () => {
		const t = inNote();
		t.disk.set("open.md", synced);
		const merged = "---\nrev: 2\ndone: true\n---\nsynced";
		expect(
			await t.call("files.update", { path: "open.md", patch: tick }),
		).toMatchObject({ ok: true, value: { body: "synced" } });
		expect(t.disk.get("open.md")).toBe(merged);
		expect(t.markdownRef.current).toBe(merged);
		expect(t.baselineRef.current).toBe(merged);
		expect(t.showText.mock.calls).toEqual([
			["old", synced],
			[synced, merged],
		]);
	});

	it.each([
		["properties", tick],
		["body", { body: "new" }],
	])("refuses a %s patch when disk changed under unsaved edits", async (_, patch) => {
		const t = inNote();
		t.disk.set("open.md", synced);
		t.markdownRef.current = "typed";
		expect((await t.call("files.update", { path: "open.md", patch })).ok).toBe(
			false,
		);
		expect(t.writes()).toBe(0);
		expect(t.disk.get("open.md")).toBe(synced);
		expect(t.markdownRef.current).toBe("typed");
		expect(t.showText).not.toHaveBeenCalled();
	});

	it("accepts disk that already holds the unsaved text", async () => {
		const t = inNote();
		t.disk.set("open.md", "typed");
		t.markdownRef.current = "typed";
		expect(
			(await t.call("files.update", { path: "open.md", patch: tick })).ok,
		).toBe(true);
		expect(t.disk.get("open.md")).toBe("---\ndone: true\n---\ntyped");
	});

	it("keeps typing made during a merged write", async () => {
		const t = inNote();
		t.disk.set("open.md", synced);
		t.backend.update.mockImplementationOnce(async (_, path, content) => {
			// The editor shows the disk text by now, so typing starts from it.
			expect(t.markdownRef.current).toBe(synced);
			t.markdownRef.current = `${synced} typed`;
			t.disk.set(path, content);
		});
		await t.call("files.update", { path: "open.md", patch: tick });
		expect(t.markdownRef.current).toBe(`${synced} typed`);
		expect(t.markdownRef.current).not.toBe(t.baselineRef.current);
	});

	it("writes nothing if another note is opened during the disk read", async () => {
		const t = inNote();
		t.backend.read.mockImplementationOnce(async () => {
			t.activePathRef.current = "/notes/other.md";
			t.markdownRef.current = "other note";
			return "old";
		});
		expect(
			(await t.call("files.update", { path: "open.md", patch: tick })).ok,
		).toBe(false);
		expect(t.writes()).toBe(0);
	});

	// What autosave leaves behind: typed text on disk, in the editor and as
	// the baseline.
	const autosave = (t: ReturnType<typeof setup>, text: string) => {
		t.savesRef.current.started++;
		t.savesRef.current.settled++;
		t.disk.set("open.md", text);
		t.markdownRef.current = text;
		t.baselineRef.current = text;
	};

	it.each([
		["pre-save", "old"],
		["empty, half written", ""],
	])("reads again when a save lands during a read of %s bytes", async (_, stale) => {
		const t = inNote();
		t.backend.read.mockImplementationOnce(async () => {
			autosave(t, "typed");
			return stale;
		});
		expect(
			(await t.call("files.update", { path: "open.md", patch: tick })).ok,
		).toBe(true);
		const merged = "---\ndone: true\n---\ntyped";
		expect(t.disk.get("open.md")).toBe(merged);
		expect(t.markdownRef.current).toBe(merged);
		expect(t.showText.mock.calls).toEqual([["typed", merged]]);
		expect(t.backend.read).toHaveBeenCalledTimes(2);
	});

	it("refuses, writing nothing, while saves keep landing", async () => {
		const t = inNote();
		let saves = 0;
		t.backend.read.mockImplementation(async () => {
			autosave(t, `typed ${++saves}`);
			return "";
		});
		expect(
			await t.call("files.update", { path: "open.md", patch: tick }),
		).toEqual(failure("The open file is being saved. Try again."));
		expect(t.writes()).toBe(0);
		expect(t.showText).not.toHaveBeenCalled();
		expect(t.markdownRef.current).toBe("typed 3");
	});

	it("writes nothing if another note is opened during the second read", async () => {
		const t = inNote();
		t.backend.read
			.mockImplementationOnce(async () => {
				autosave(t, "typed");
				return "";
			})
			.mockImplementationOnce(async () => {
				t.activePathRef.current = "/notes/other.md";
				return "typed";
			});
		expect(
			(await t.call("files.update", { path: "open.md", patch: tick })).ok,
		).toBe(false);
		expect(t.backend.read).toHaveBeenCalledTimes(2);
		expect(t.writes()).toBe(0);
	});

	it("keeps the body when a save of unchanged text truncates the file mid read", async () => {
		const t = inNote();
		t.backend.read.mockImplementationOnce(async () => {
			// Type then undo: autosave rewrites the same text.
			autosave(t, "old");
			return "";
		});
		await t.call("files.update", { path: "open.md", patch: tick });
		expect(t.disk.get("open.md")).toBe("---\ndone: true\n---\nold");
	});

	it.each([
		["began before the read", 1],
		["is still running after it", 0],
	])("reads again when an unchanged save %s", async (_, before) => {
		const t = inNote();
		t.savesRef.current.started = before;
		t.backend.read.mockImplementationOnce(async () => {
			// Ends the earlier save, or starts one that doesn't end.
			if (before) t.savesRef.current.settled++;
			else t.savesRef.current.started++;
			return "";
		});
		if (!before) {
			t.backend.read.mockImplementationOnce(async () => {
				t.savesRef.current.settled++;
				return "";
			});
		}
		expect(
			(await t.call("files.update", { path: "open.md", patch: tick })).ok,
		).toBe(true);
		expect(t.disk.get("open.md")).toBe("---\ndone: true\n---\nold");
		expect(t.backend.read).toHaveBeenCalledTimes(before ? 2 : 3);
	});

	it("leaves the editor alone for another note", async () => {
		const t = inNote();
		t.markdownRef.current = "typed";
		await t.call("files.update", { path: "a.md", patch: { body: "new" } });
		expect(t.disk.get("a.md")).toBe("new");
		expect(t.markdownRef.current).toBe("typed");
		expect(t.showText).not.toHaveBeenCalled();
	});

	it("applies concurrent patches one after another", async () => {
		const t = setup();
		await Promise.all(
			["x", "y"].map((key) =>
				t.call("files.update", {
					path: "a.md",
					patch: { properties: { [key]: 1 } },
				}),
			),
		);
		expect(t.disk.get("a.md")).toBe("---\nx: 1\ny: 1\n---\n# A");
	});
});

describe("files.remove", () => {
	it("deletes after a yes", async () => {
		const t = setup();
		expect(await t.call("files.remove", { path: "a.md" })).toEqual({
			ok: true,
			value: { path: "a.md" },
		});
		expect(t.confirmRemove).toHaveBeenCalledWith("a.md", expect.anything());
		expect(t.disk.has("a.md")).toBe(false);
		expect(t.closeView).not.toHaveBeenCalled();
	});

	it("deletes nothing after a no", async () => {
		const t = setup();
		t.confirmRemove.mockResolvedValueOnce(false);
		expect(await t.call("files.remove", { path: "a.md" })).toEqual(
			failure("File deletion was cancelled."),
		);
		expect(t.writes()).toBe(0);
	});

	it("cancels an unanswered question before the runtime gives up", async () => {
		vi.useFakeTimers();
		const t = setup();
		t.confirmRemove.mockImplementation(
			(_, signal) =>
				new Promise((resolve) => {
					signal.addEventListener("abort", () => resolve(false));
				}),
		);
		const first = t.call("files.remove", { path: "a.md" });
		await vi.advanceTimersByTimeAsync(0);
		expect(await t.call("files.remove", { path: "open.md" })).toEqual(
			failure("Another file deletion is awaiting confirmation."),
		);
		await vi.advanceTimersByTimeAsync(REMOVE_CONFIRM_MS);
		expect(await first).toEqual(failure("File deletion was cancelled."));
		expect(t.writes()).toBe(0);
	});

	it("closes the open note without letting a save bring it back", async () => {
		const t = setup({ owner: NOTE });
		t.markdownRef.current = "unsaved";
		let activeDuringDelete: string | null = "unset";
		t.backend.remove.mockImplementationOnce(async (_, path) => {
			activeDuringDelete = t.activePathRef.current;
			t.disk.delete(path);
		});
		expect((await t.call("files.remove", { path: "open.md" })).ok).toBe(true);
		expect(activeDuringDelete).toBeNull();
		expect(t.closeView).toHaveBeenCalledWith(NOTE);
		expect(t.baselineRef.current).toBe(t.markdownRef.current);
	});

	it("keeps the open note when the delete fails", async () => {
		const t = setup({ owner: NOTE });
		vi.spyOn(console, "error").mockImplementation(() => {});
		t.backend.remove.mockRejectedValueOnce("io");
		expect((await t.call("files.remove", { path: "open.md" })).ok).toBe(false);
		expect(t.activePathRef.current).toBe(NOTE);
		expect(t.closeView).not.toHaveBeenCalled();
	});
});

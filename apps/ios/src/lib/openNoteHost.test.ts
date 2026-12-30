import { describe, expect, it, vi } from "vitest";
import { createOpenNoteHost } from "./openNoteHost";

function setup() {
	const refs = {
		activePathRef: { current: "/n/a.md" as string | null },
		markdownRef: { current: "old" },
		baselineRef: { current: "old" },
		savesRef: { current: { started: 0, settled: 0 } },
	};
	const showText = vi.fn();
	const closeView = vi.fn();
	return {
		...refs,
		showText,
		closeView,
		host: createOpenNoteHost({ ...refs, showText, closeView }),
	};
}

describe("createOpenNoteHost", () => {
	it("shows a saved patch in a clean editor", () => {
		const t = setup();
		t.host.showSaved("/n/a.md", "old", "new");
		expect(t.markdownRef.current).toBe("new");
		expect(t.host.isDirty()).toBe(false);
		expect(t.showText).toHaveBeenCalledWith("old", "new");
	});

	it("keeps text typed during the write, still unsaved", () => {
		const t = setup();
		t.markdownRef.current = "typed";
		t.host.showSaved("/n/a.md", "old", "new");
		expect(t.markdownRef.current).toBe("typed");
		expect(t.host.isDirty()).toBe(true);
		expect(t.showText).not.toHaveBeenCalled();
	});

	it("ignores a note that is no longer open", () => {
		const t = setup();
		t.activePathRef.current = "/n/b.md";
		t.host.showSaved("/n/a.md", "old", "new");
		expect(t.baselineRef.current).toBe("old");
	});

	it("loads newer disk text into the open note as saved", () => {
		const t = setup();
		t.host.showDisk("/n/a.md", "old", "synced");
		expect(t.markdownRef.current).toBe("synced");
		expect(t.host.baseline()).toBe("synced");
		expect(t.showText).toHaveBeenCalledWith("old", "synced");
		t.host.showDisk("/n/b.md", "synced", "other");
		expect(t.markdownRef.current).toBe("synced");
	});

	it("stops saves while deleting, then closes", async () => {
		const t = setup();
		t.markdownRef.current = "unsaved";
		const detached = t.host.detachOpenNote();
		expect(t.activePathRef.current).toBeNull();
		await detached.close();
		expect(t.host.isDirty()).toBe(false);
		expect(t.closeView).toHaveBeenCalledWith("/n/a.md");
	});

	it("restores the note when the delete fails", () => {
		const t = setup();
		t.host.detachOpenNote().restore();
		expect(t.activePathRef.current).toBe("/n/a.md");
	});

	it("leaves a note opened in the meantime alone", async () => {
		const t = setup();
		const detached = t.host.detachOpenNote();
		t.activePathRef.current = "/n/b.md";
		await detached.close();
		detached.restore();
		expect(t.activePathRef.current).toBe("/n/b.md");
		expect(t.closeView).not.toHaveBeenCalled();
	});
});

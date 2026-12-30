type Ref<T> = { current: T };

/** Autosave writes begun and ended, whether or not they succeeded. */
export type SaveCount = { started: number; settled: number };

/**
 * The files API's view of the note in the editor, over App's refs. Kept apart
 * from App so the guards can be tested.
 */
export function createOpenNoteHost({
	activePathRef,
	markdownRef,
	baselineRef,
	savesRef,
	showText,
	closeView,
}: {
	activePathRef: Ref<string | null>;
	markdownRef: Ref<string>;
	baselineRef: Ref<string>;
	savesRef: Ref<SaveCount>;
	/** Replaces the mounted editor's text. */
	showText: (previous: string, next: string) => void;
	/** Leaves the editor for a note that no longer exists. */
	closeView: (path: string) => void | Promise<void>;
}) {
	return {
		activePath: () => activePathRef.current,
		content: () => markdownRef.current,
		isDirty: () => markdownRef.current !== baselineRef.current,
		baseline: () => baselineRef.current,
		saves: (): SaveCount => ({ ...savesRef.current }),
		showDisk(path: string, previous: string, disk: string) {
			if (activePathRef.current !== path) return;
			markdownRef.current = disk;
			baselineRef.current = disk;
			showText(previous, disk);
		},
		showSaved(path: string, previous: string, next: string) {
			if (activePathRef.current !== path) return;
			const typedSince = markdownRef.current !== previous;
			baselineRef.current = next;
			// Newer typing wins: it now differs from disk, so it gets saved.
			if (typedSince) return;
			markdownRef.current = next;
			showText(previous, next);
		},
		detachOpenNote() {
			const path = activePathRef.current;
			activePathRef.current = null;
			// Both do nothing if something else was opened in the meantime.
			return {
				restore() {
					if (activePathRef.current === null) activePathRef.current = path;
				},
				async close() {
					if (activePathRef.current !== null || path === null) return;
					markdownRef.current = "";
					baselineRef.current = "";
					await closeView(path);
				},
			};
		},
	};
}

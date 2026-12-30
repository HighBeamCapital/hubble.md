// @vitest-environment happy-dom
import type { Editor } from "@tiptap/core";
import { act, type ComponentProps } from "react";
// @ts-expect-error This package does not ship @types/react-dom; the test only
// needs createRoot's render/unmount surface.
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "./EditorView";

type Root = {
	render(children: ReturnType<typeof EditorView>): void;
	unmount(): void;
};

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// happy-dom lacks Web Animations, which the link popover uses.
HTMLElement.prototype.animate ??= () =>
	({ addEventListener() {}, cancel() {} }) as unknown as Animation;

let cleanup: (() => void) | null = null;

afterEach(() => {
	cleanup?.();
	cleanup = null;
});

function mount(initialMarkdown: string) {
	const container = document.createElement("div");
	document.body.append(container);
	const root: Root = createRoot(container);
	let mounted = true;
	const unmount = () => {
		if (!mounted) return;
		mounted = false;
		act(() => root.unmount());
		container.remove();
	};
	cleanup = unmount;

	const props = {
		path: "/notes/a.md",
		initialMarkdown,
		onLocalChange: vi.fn(),
		onSave: vi.fn(),
		onContentError: vi.fn(),
		onOpenExternalLink: vi.fn(),
		onOpenWikiLink: vi.fn(),
	} satisfies ComponentProps<typeof EditorView>;
	const render = (markdown: string, path = props.path) =>
		act(() =>
			root.render(
				<EditorView {...props} path={path} initialMarkdown={markdown} />,
			),
		);
	render(initialMarkdown);
	const editor = () =>
		(container.querySelector(".ProseMirror") as unknown as { editor: Editor })
			.editor;
	return { ...props, container, editor, render, unmount };
}

// No image extension is registered here, so an image node cannot be loaded.
const UNLOADABLE = "Text before\n\n![alt](./pic.png)\n";

describe("EditorView load failures", () => {
	it("reports the error and never saves the blank stand-in", () => {
		const view = mount(UNLOADABLE);

		expect(view.onContentError).toHaveBeenCalled();
		expect(view.editor().isEditable).toBe(false);
		// Programmatic edits bypass `editable`, like a command or plugin would.
		act(() => {
			view.editor().commands.insertContent("typed");
		});
		view.unmount();

		expect(view.onLocalChange).not.toHaveBeenCalled();
		expect(view.onSave).not.toHaveBeenCalled();
	});

	it("blocks saves when a later reload fails, then recovers", () => {
		const view = mount("Previous note");
		view.render(UNLOADABLE, "/notes/b.md");
		expect(view.onContentError).toHaveBeenCalled();
		expect(view.editor().getText()).toBe("");
		act(() => {
			view.editor().commands.insertContent("typed");
		});
		expect(view.onLocalChange).not.toHaveBeenCalled();

		view.render("Fine again");
		expect(view.editor().isEditable).toBe(true);
		act(() => {
			view.editor().commands.insertContent("typed ");
		});
		view.unmount();

		expect(view.onSave).toHaveBeenCalledWith(
			"/notes/a.md",
			expect.stringContaining("typed"),
		);
	});

	it("drops a pending save when a reload of the same file fails", () => {
		const view = mount("Fine");
		act(() => {
			view.editor().commands.insertContent("typed ");
		});
		view.render(UNLOADABLE);
		view.unmount();

		expect(view.onSave).not.toHaveBeenCalled();
	});

	it.each([
		["a loadable", "---\ntitle: x\n---\nFine\n", 1],
		["an unloadable", `---\ntitle: x\n---\n${UNLOADABLE}`, 0],
	])("guards properties panel edits on %s note", (_name, markdown, calls) => {
		const view = mount(markdown);
		const add = [...view.container.querySelectorAll("button")].find((button) =>
			button.textContent?.includes("Add property"),
		);
		act(() => add?.click());
		expect(add).toBeDefined();
		expect(view.onLocalChange).toHaveBeenCalledTimes(calls);
		view.unmount();

		expect(view.onSave).toHaveBeenCalledTimes(calls);
	});

	it.each([
		["an empty file", ""],
		["a bold link", "**[bold](https://example.com)**"],
		["bold inline code", "**`code`**"],
		["an empty blockquote", ">"],
	])("loads and saves %s as before", (_name, markdown) => {
		const view = mount(markdown);
		act(() => {
			view.editor().commands.insertContentAt(0, {
				type: "paragraph",
				content: [{ type: "text", text: "typed" }],
			});
		});
		view.unmount();

		expect(view.onContentError).not.toHaveBeenCalled();
		expect(view.onSave).toHaveBeenCalled();
	});
});

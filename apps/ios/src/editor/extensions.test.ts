import { markdownToTiptapDoc, tiptapDocToMarkdown } from "@hubble.md/editor";
import { getSchema, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vitest";
import { createEmbedExtension } from "./EmbedExtension";
import { createImageExtension } from "./ImageExtension";

const options = { filePath: "/notes/a.md", folderPath: "/notes" };
const schema = getSchema([
	StarterKit,
	createImageExtension(options),
	createEmbedExtension(options),
]);

// A standalone image used to open as a blank document on iOS.
describe("iOS editor extensions", () => {
	it.each([
		"Before\n\n![alt](a.assets/pic.png)\n\nAfter",
		"![remote](https://example.com/a.png)",
		'<iframe src="./chart.html"></iframe>',
	])("load and round-trip %j", (markdown) => {
		const node = schema.nodeFromJSON(markdownToTiptapDoc(markdown));
		const output = tiptapDocToMarkdown(node.toJSON() as JSONContent);

		expect(node.textContent.length + node.childCount).toBeGreaterThan(0);
		expect(schema.nodeFromJSON(markdownToTiptapDoc(output)).eq(node)).toBe(
			true,
		);
		for (const src of markdown.match(/[\w./:-]+\.(png|html)/g) ?? []) {
			expect(output).toContain(src);
		}
	});
});

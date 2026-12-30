import { markdownToTiptapDoc, tiptapDocToMarkdown } from "@hubble.md/editor";
import { getSchema, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vitest";
import { createEmbedExtension } from "./EmbedExtension";
import { createImageExtension } from "./ImageExtension";

const options = {
	filePath: "/notes/a.md",
	folderPath: "/notes",
	files: async () => ({ ok: true as const, value: null }),
};
const schema = getSchema([
	StarterKit,
	createImageExtension(options),
	createEmbedExtension(options),
]);

// A standalone image used to open as a blank document on iOS.
describe("iOS editor extensions", () => {
	it.each([
		["image", "Before\n\n![alt](a.assets/pic.png)\n\nAfter"],
		["image", "![remote](https://example.com/a.png)"],
		["embed", '<iframe src="./chart.html"></iframe>'],
	])("load and round-trip an %s: %j", (type, markdown) => {
		const node = schema.nodeFromJSON(markdownToTiptapDoc(markdown));
		const output = tiptapDocToMarkdown(node.toJSON() as JSONContent);

		const types: string[] = [];
		node.descendants((child) => {
			types.push(child.type.name);
		});
		expect(types).toContain(type);
		expect(schema.nodeFromJSON(markdownToTiptapDoc(output)).eq(node)).toBe(
			true,
		);
		// View URLs for loading local files must never be saved.
		expect(output).not.toMatch(/hubble-asset:|blob:/);
		for (const src of markdown.match(/[\w./:-]+\.(png|html)/g) ?? []) {
			expect(output).toContain(src);
		}
	});
});

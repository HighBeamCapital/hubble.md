import { describe, expect, it } from "vitest";
import * as desktop from "../../../desktop/src/editor/htmlAppFileApi";
import * as ios from "./htmlAppFileApi";

const notes = [
	"",
	"# Body",
	"---\ntitle: Test\ncount: 2\nnested:\n  child: value\n---\n# Body",
	"---\ntitle: [broken\n---\n# Body",
	"---\nalpha: one\nbeta: two\ntags:\n  - a\n---\n",
];
const patches: ios.HtmlAppFilePatch[] = [
	{ body: "# Next" },
	{ body: undefined, properties: { a: 1 } },
	{ properties: {} },
	{ properties: { alpha: null, delta: "new", flag: false, list: ["x"] } },
	{ properties: { "bad key:": "x" } },
];

function outcome(run: () => unknown) {
	try {
		return { value: run() };
	} catch (error) {
		return { error: (error as Error).message };
	}
}

describe("iOS copy of desktop's HTML app file helpers", () => {
	it.each(notes)("reads %j the same", (markdown) => {
		expect(ios.parseMarkdownFile("n.md", markdown)).toEqual(
			desktop.parseMarkdownFile("n.md", markdown),
		);
	});

	it.each(notes)("patches %j the same", (markdown) => {
		for (const patch of patches) {
			expect(outcome(() => ios.applyPatchToMarkdown(markdown, patch))).toEqual(
				outcome(() => desktop.applyPatchToMarkdown(markdown, patch)),
			);
		}
	});
});

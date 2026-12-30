import { describe, expect, it } from "vitest";
import type { DirectoryEntry } from "../tauriApi";
import { hasHtmlExtension } from "./filePath";
import { displayName, renamedEntryName, visibleEntries } from "./folder";

const file = (name: string): DirectoryEntry => ({
	name,
	path: `/root/${name}`,
	is_dir: false,
});
const dir = (name: string): DirectoryEntry => ({
	...file(name),
	is_dir: true,
});

describe("hasHtmlExtension", () => {
	it("matches .html and .htm in any case", () => {
		expect(["a.html", "a.htm", "A.HTML"].every(hasHtmlExtension)).toBe(true);
		expect(
			["a.md", "a.html.md", "html", "a.xhtml"].some(hasHtmlExtension),
		).toBe(false);
	});
});

describe("visibleEntries with HTML files", () => {
	it("lists HTML beside Markdown, folders first, in natural order", () => {
		const entries = [
			file("page10.html"),
			file("b.md"),
			file("page2.htm"),
			file(".hidden.html"),
			file("data.json"),
			dir("Note.assets"),
			dir("zeta"),
		];

		expect(visibleEntries(entries).map((entry) => entry.name)).toEqual([
			"zeta",
			"b.md",
			"page2.htm",
			"page10.html",
		]);
	});
});

describe("displayName", () => {
	it("hides Markdown extensions but keeps HTML ones", () => {
		expect(displayName(file("Plan.md"))).toBe("Plan");
		expect(displayName(file("Plan.html"))).toBe("Plan.html");
	});
});

describe("renamedEntryName", () => {
	it("keeps an HTML file's extension", () => {
		expect(renamedEntryName(file("a.htm"), "b")).toBe("b.htm");
		expect(renamedEntryName(file("a.html"), "b.html")).toBe("b.html");
		expect(renamedEntryName(file("a.html"), "v1.2")).toBe("v1.2.html");
		expect(renamedEntryName(file("a.html"), "b.md")).toBe("b.md.html");
	});

	it("keeps the Markdown and folder behavior", () => {
		expect(renamedEntryName(file("a.markdown"), "b")).toBe("b.markdown");
		expect(renamedEntryName(file("a.md"), "b.mdown")).toBe("b.mdown");
		expect(renamedEntryName(dir("a"), "b")).toBe("b");
	});
});

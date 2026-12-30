import { describe, expect, it } from "vitest";
import { imageMimeType, resolveImageSource } from "./imageSrc";

const notePath = "/root/notes/sub/a.md";
const folderPath = "/root/notes";
const resolve = (src: string, folder: string | null = folderPath) =>
	resolveImageSource({ src, notePath, folderPath: folder });

describe("resolveImageSource", () => {
	it("loads remote and data images directly", () => {
		for (const url of [
			"https://example.com/a.png",
			"data:image/png;base64,A",
		]) {
			expect(resolve(url)).toEqual({ kind: "direct", url });
		}
	});

	it("resolves relative paths against the note, decoding escapes", () => {
		expect(resolve("a.assets/My%20pic.png")).toEqual({
			kind: "local",
			path: "/root/notes/sub/a.assets/My pic.png",
		});
		expect(resolve("../img/b.png")).toEqual({
			kind: "local",
			path: "/root/notes/img/b.png",
		});
	});

	it.each([
		"",
		"../../secret.png",
		"%2E%2E/%2E%2E/secret.png",
		"%2Fetc/x.png",
		"/etc/x.png",
		"file:///x.png",
		"//host/x.png",
	])("refuses %j", (src) => {
		expect(resolve(src)).toEqual({ kind: "unavailable" });
	});

	it("limits a note opened on its own to its directory", () => {
		expect(resolve("pic.png", null)).toEqual({
			kind: "local",
			path: "/root/notes/sub/pic.png",
		});
		expect(resolve("../pic.png", null)).toEqual({ kind: "unavailable" });
	});
});

describe("imageMimeType", () => {
	it("types SVG and leaves unknown extensions blank", () => {
		expect(imageMimeType("/a/b.SVG")).toBe("image/svg+xml");
		expect(imageMimeType("/a/b")).toBe("");
	});
});

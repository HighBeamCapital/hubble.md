import { describe, expect, it } from "vitest";
import { assetRootFor, toAssetUrl } from "./assetUrl";

describe("toAssetUrl", () => {
	// The same vectors as src-tauri/src/asset_path.rs.
	it.each([
		["/var/notes/a.html", "hubble-asset://local/%2Fvar/notes/a.html"],
		[
			"/n/My Notes/a#b?c%d.html",
			"hubble-asset://local/%2Fn/My%20Notes/a%23b%3Fc%25d.html",
		],
		["/n/café/日.html", "hubble-asset://local/%2Fn/caf%C3%A9/%E6%97%A5.html"],
		["/n/%2E%2E/a", "hubble-asset://local/%2Fn/%252E%252E/a"],
	])("encodes %j", (path, url) => {
		expect(toAssetUrl(path)).toBe(url);
	});

	it("appends a query and hash unencoded", () => {
		expect(toAssetUrl("/n/a.html", "?x=1#top")).toBe(
			"hubble-asset://local/%2Fn/a.html?x=1#top",
		);
	});

	it.each([
		"",
		"a.html",
		"./a.html",
		"https://example.com/a.html",
		"file:///a",
	])("rejects %j", (path) => {
		expect(toAssetUrl(path)).toBeNull();
	});

	it.each([
		["style.css", "hubble-asset://local/%2Fn/My%20Notes/sub/style.css"],
		["./img/a b.png", "hubble-asset://local/%2Fn/My%20Notes/sub/img/a%20b.png"],
		["../shared.js", "hubble-asset://local/%2Fn/My%20Notes/shared.js"],
		["#part", "hubble-asset://local/%2Fn/My%20Notes/sub/a.html#part"],
	])("resolves %j beside the artifact", (reference, expected) => {
		const base = toAssetUrl("/n/My Notes/sub/a.html") as string;
		expect(new URL(reference, base).href).toBe(expected);
	});
});

describe("assetRootFor", () => {
	it("serves the folder for a file inside it", () => {
		expect(assetRootFor("/n/sub/a.html", "/n")).toEqual({
			folder: "/n",
			file: null,
		});
	});

	it.each([
		"/n-private/a.html",
		"/n/../other/a.html",
	])("serves only the directory of %j, outside the folder", (path) => {
		expect(assetRootFor(path, "/n")).toEqual({ folder: null, file: path });
	});

	it("serves the file's directory with no folder open", () => {
		expect(assetRootFor("/x/a.html", null)).toEqual({
			folder: null,
			file: "/x/a.html",
		});
	});

	it("serves nothing with no file open", () => {
		expect(assetRootFor(null, "/n")).toEqual({ folder: null, file: null });
	});
});

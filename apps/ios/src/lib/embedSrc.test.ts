import { describe, expect, it } from "vitest";
import { resolveEmbedSource } from "./embedSrc";

const notePath = "/root/notes/sub/a.md";
const folderPath = "/root/notes";
const resolve = (src: string) =>
	resolveEmbedSource({ src, notePath, folderPath });

describe("resolveEmbedSource", () => {
	it("resolves relative .html paths and keeps the query and hash apart", () => {
		expect(resolve("./chart.html")).toEqual({
			path: "/root/notes/sub/chart.html",
			suffix: "",
		});
		expect(resolve("../apps/x.html?tab=1#top")).toEqual({
			path: "/root/notes/apps/x.html",
			suffix: "?tab=1#top",
		});
	});

	it.each([
		"",
		"/etc/x.html",
		"\\x.html",
		"//host/x.html",
		"https://example.com/x.html",
		"file:///x.html",
		"javascript:alert(1)//.html",
		"./x.md",
		"../../outside.html",
		"./../../outside.html",
	])("rejects %j", (src) => {
		expect(resolve(src)).toHaveProperty("error");
	});

	it("needs the note's folder to be open", () => {
		expect(
			resolveEmbedSource({ src: "./x.html", notePath, folderPath: null }),
		).toHaveProperty("error");
		expect(
			resolveEmbedSource({
				src: "./x.html",
				notePath: "/elsewhere/a.md",
				folderPath,
			}),
		).toHaveProperty("error");
	});
});

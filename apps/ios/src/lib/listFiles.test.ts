import { describe, expect, it } from "vitest";
import { type DirectoryListing, listFiles } from "./listFiles";

const file = (name: string) => ({
	name,
	is_dir: false,
	modified_at: 1,
	size: 2,
});
const dir = (name: string) => ({ ...file(name), is_dir: true });

const tree: Record<string, DirectoryListing> = {
	"": {
		entries: [
			file("z.md"),
			file(".gitignore"),
			file("secret.log"),
			dir("node_modules"),
			dir(".hubble"),
			dir(".hidden"),
			dir("sub"),
			dir("skip"),
		],
		ignore_files: ["*.log\nskip/\n"],
	},
	".hidden": { entries: [file("h.md")], ignore_files: [] },
	sub: {
		entries: [file("keep.log"), file("no.md"), file("a.md")],
		ignore_files: ["!keep.log\n/no.md\n"],
	},
};

const list = async (path: string) => {
	const listing = tree[path];
	if (!listing) throw new Error(`listed ${path}`);
	return listing;
};

describe("listFiles", () => {
	it("returns desktop's shape, honoring nested ignore files", async () => {
		const files = await listFiles(list, "**/*");
		expect(files.map((f) => f.path)).toEqual([
			".gitignore",
			".hidden/h.md",
			"sub/a.md",
			"sub/keep.log",
			"z.md",
		]);
		expect(files[2]).toEqual({
			name: "a.md",
			path: "sub/a.md",
			modified_at: 1,
			size: 2,
		});
	});

	it("lets other work run during a hostile glob over a large folder", async () => {
		const entries = Array.from({ length: 2000 }, (_, i) =>
			file(`${"a".repeat(100)}${i}.md`),
		);
		let ticks = 0;
		const timer = setInterval(() => ticks++, 1);
		await listFiles(
			async () => ({ entries, ignore_files: [] }),
			`${"*a".repeat(100)}b`,
		);
		clearInterval(timer);
		expect(ticks).toBeGreaterThan(3);
	});

	it("filters by glob", async () => {
		const files = await listFiles(list, "sub/*.md");
		expect(files.map((f) => f.path)).toEqual(["sub/a.md"]);
	});
});

import { describe, expect, it } from "vitest";
import { createGlobMatcher } from "./glob";

// `matchesGlob` from apps/desktop/electron/main.ts, which can't be imported
// outside Electron. Split so the exhaustive test compiles each glob only once.
function createDesktopMatcher(glob: string): (relativePath: string) => boolean {
	if (glob === "" || glob === "**" || glob === "**/*") return () => true;
	let source = "";
	for (let index = 0; index < glob.length; index += 1) {
		const char = glob[index];
		const next = glob[index + 1];
		const afterNext = glob[index + 2];
		if (char === "*" && next === "*" && afterNext === "/") {
			source += "(?:.*/)?";
			index += 2;
		} else if (char === "*" && next === "*") {
			source += ".*";
			index += 1;
		} else if (char === "*") {
			source += "[^/]*";
		} else {
			source += (char as string).replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
		}
	}
	const pattern = new RegExp(`^${source}$`);
	return (relativePath) => pattern.test(relativePath);
}

describe("createGlobMatcher", () => {
	it("agrees with desktop on every short pattern and path", () => {
		const words = (alphabet: string[], length: number): string[] =>
			length === 0
				? [""]
				: words(alphabet, length - 1).flatMap((head) => [
						head,
						...alphabet.map((c) => head + c),
					]);
		const globs = new Set(words(["a", "/", "*", "."], 5));
		const paths = new Set(words(["a", "b", "/", "."], 5));
		const differences: string[] = [];
		for (const glob of globs) {
			const matches = createGlobMatcher(glob);
			const desktop = createDesktopMatcher(glob);
			for (const path of paths) {
				if (matches(path) !== desktop(path)) {
					differences.push(`${glob} ${path}`);
				}
			}
		}
		expect(differences).toEqual([]);
	});

	it("handles the usual patterns", () => {
		expect(createGlobMatcher("**/*.md")("a.md")).toBe(true);
		expect(createGlobMatcher("**/*.md")("x/y/a.md")).toBe(true);
		expect(createGlobMatcher("x/*.md")("x/y/a.md")).toBe(false);
		expect(createGlobMatcher("notes (1)/?.md")("notes (1)/?.md")).toBe(true);
	});

	it("does not backtrack on a hostile pattern", () => {
		const started = Date.now();
		createGlobMatcher(`${"*a".repeat(40)}b`)("a".repeat(200));
		expect(Date.now() - started).toBeLessThan(500);
	});
});

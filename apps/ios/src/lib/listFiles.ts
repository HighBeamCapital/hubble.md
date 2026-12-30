import ignore from "ignore";
import { createGlobMatcher } from "./glob";

export type DirectoryListing = {
	entries: {
		name: string;
		is_dir: boolean;
		modified_at: number;
		size: number;
	}[];
	ignore_files: string[];
};

export type ListedFile = {
	name: string;
	path: string;
	modified_at: number;
	size: number;
};

type IgnoreRule = { dir: string; matcher: ReturnType<typeof ignore> };

const IGNORED_DIRS = new Set([".git", "dist", "node_modules"]);
// Matching runs on the UI thread, so it gives up the thread this often.
const SLICE_MS = 8;

// Desktop's isIgnoredByRules, over folder-relative paths.
function isIgnored(path: string, rules: IgnoreRule[]): boolean {
	if (path.split("/").some((part) => IGNORED_DIRS.has(part))) return true;
	let ignored = false;
	for (const { dir, matcher } of rules) {
		const relative = dir ? path.slice(dir.length + 1) : path;
		const result = matcher.test(relative);
		const directoryResult = matcher.test(`${relative}/`);
		if (result.ignored || directoryResult.ignored) ignored = true;
		if (result.unignored || directoryResult.unignored) ignored = false;
	}
	return ignored;
}

/** Desktop's `listHtmlAppFiles`: every file, not only Markdown ones. */
export async function listFiles(
	listDirectory: (path: string) => Promise<DirectoryListing>,
	glob: string,
): Promise<ListedFile[]> {
	const matches = createGlobMatcher(glob);
	const files: ListedFile[] = [];
	let sliceStart = performance.now();
	const walk = async (dir: string, inherited: IgnoreRule[]) => {
		const { entries, ignore_files } = await listDirectory(dir);
		let rules = inherited;
		if (ignore_files.length > 0) {
			const matcher = ignore();
			for (const contents of ignore_files) matcher.add(contents);
			rules = [...inherited, { dir, matcher }];
		}
		for (const { name, is_dir, modified_at, size } of entries) {
			if (performance.now() - sliceStart >= SLICE_MS) {
				await new Promise((resolve) => setTimeout(resolve, 0));
				sliceStart = performance.now();
			}
			const path = dir ? `${dir}/${name}` : name;
			if (path === ".hubble" || isIgnored(path, rules)) continue;
			if (is_dir) await walk(path, rules);
			else if (matches(path)) files.push({ name, path, modified_at, size });
		}
	};
	await walk("", []);
	return files.sort((a, b) => a.path.localeCompare(b.path));
}

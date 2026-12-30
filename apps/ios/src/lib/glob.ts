type Token =
	| { kind: "dirs" | "any" | "segment" }
	| { kind: "literal"; char: string };

function tokenize(glob: string): Token[] {
	const tokens: Token[] = [];
	for (let index = 0; index < glob.length; index += 1) {
		const char = glob[index] as string;
		if (char !== "*") tokens.push({ kind: "literal", char });
		else if (glob[index + 1] !== "*") tokens.push({ kind: "segment" });
		else if (glob[index + 2] === "/") {
			tokens.push({ kind: "dirs" });
			index += 2;
		} else {
			tokens.push({ kind: "any" });
			index += 1;
		}
	}
	return tokens;
}

/**
 * The same patterns as desktop's `matchesGlob`, without its regular expression.
 * An artifact picks the glob, and a backtracking match of `*a*a*a*` here would
 * stall the UI thread. This is linear in pattern length times path length.
 */
export function createGlobMatcher(glob: string): (path: string) => boolean {
	if (glob === "" || glob === "**" || glob === "**/*") return () => true;
	const tokens = tokenize(glob);
	return (path) => {
		// reached[i]: the tokens so far can match the first i characters.
		let reached = new Array<boolean>(path.length + 1).fill(false);
		reached[0] = true;
		for (const token of tokens) {
			const next = new Array<boolean>(path.length + 1).fill(false);
			let any = false;
			let before = false;
			for (let i = 0; i <= path.length; i += 1) {
				const here = reached[i] as boolean;
				if (token.kind === "literal") {
					next[i] = i > 0 && !!reached[i - 1] && path[i - 1] === token.char;
				} else if (token.kind === "segment") {
					next[i] = here || (i > 0 && !!next[i - 1] && path[i - 1] !== "/");
				} else if (token.kind === "any") {
					next[i] = here || !!next[i - 1];
				} else {
					// Nothing, or any run of characters ending in "/".
					next[i] = here || (before && path[i - 1] === "/");
				}
				before ||= here;
				any ||= !!next[i];
			}
			if (!any) return false;
			reached = next;
		}
		return !!reached[path.length];
	};
}

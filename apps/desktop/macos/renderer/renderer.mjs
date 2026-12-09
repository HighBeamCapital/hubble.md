import MarkdownIt from "markdown-it";
import taskLists from "markdown-it-task-lists";

// The Quick Look preview is a read-only rendering surface, so raw HTML in the
// source file is escaped (markdown-it "html: false") instead of executed the
// way it would be inside the Hubble editor. This keeps a downloaded .md file
// from running markup inside Finder's preview host.
const md = new MarkdownIt({
	html: false,
	linkify: true,
	breaks: false,
}).use(taskLists, { label: true });

/**
 * Remove a leading YAML frontmatter block, if present.
 *
 * Frontmatter is metadata for the editor, not reading content, so the preview
 * drops it. A block only counts as frontmatter when the file opens with a
 * "---" line, a later line closes it with "---" or "...", and at least one
 * line in between looks like a "key:" pair. That last check keeps a document
 * that merely starts with a horizontal rule from losing its first section.
 */
export function stripFrontmatter(source) {
	const lines = source.split(/\r?\n/);
	if (lines.length < 3 || lines[0].trim() !== "---") return source;
	let keyCount = 0;
	let singleKeyValue = "";
	for (let i = 1; i < lines.length; i++) {
		const raw = lines[i];
		const line = raw.trim();
		if (line === "---" || line === "...") {
			// A lone key line whose value reads as a sentence ("Note: this
			// paragraph is the document.") is prose between two horizontal
			// rules, not one-key frontmatter, so the block stays.
			const loneSentence =
				keyCount === 1 && /[.!?]$/.test(singleKeyValue.trim());
			return keyCount > 0 && !loneSentence
				? lines.slice(i + 1).join("\n")
				: source;
		}
		if (line === "") continue;
		// Every non-blank line inside the block must look like YAML: a key
		// line, an indented continuation, a list item, or a comment. A prose
		// line means the opening rule was a horizontal rule in a document,
		// not frontmatter, so the whole block stays.
		const keyMatch = line.match(/^[A-Za-z0-9_-]+:\s*(.*)$/);
		if (keyMatch) {
			keyCount += 1;
			singleKeyValue = keyMatch[1];
		} else if (!/^\s/.test(raw) && !line.startsWith("- ") && !line.startsWith("#")) {
			return source;
		}
	}
	return source;
}

/** Render Markdown source to an HTML fragment. */
export function renderMarkdown(source) {
	return md.render(stripFrontmatter(String(source ?? "")));
}

// Reading typography for the preview. One stylesheet serves both the static
// page from buildPage() and the in-page render in the Quick Look extension,
// so the two can never drift apart. Spacing uses logical properties per the
// repo house rules, and colors switch on prefers-color-scheme because the
// extension host follows the system appearance.
export const PAGE_CSS = `
:root {
	color-scheme: light dark;
	--ink: #1c2024;
	--ink-soft: #5a636e;
	--paper: #ffffff;
	--code-bg: #f4f5f6;
	--rule: #d9dde1;
	--accent: #0b5cad;
}
@media (prefers-color-scheme: dark) {
	:root {
		--ink: #e8eaed;
		--ink-soft: #9aa3ad;
		--paper: #1e2124;
		--code-bg: #2a2e33;
		--rule: #3a4046;
		--accent: #6db3f2;
	}
}
* { box-sizing: border-box; }
body {
	margin: 0;
	padding-block: 28px;
	padding-inline: 32px;
	background: var(--paper);
	color: var(--ink);
	font: 16px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
}
.markdown-body {
	max-inline-size: 760px;
	margin-inline: auto;
	overflow-wrap: break-word;
}
.markdown-body > *:first-child { margin-block-start: 0; }
h1, h2, h3, h4, h5, h6 {
	line-height: 1.3;
	margin-block: 1.4em 0.6em;
}
h1 {
	font-size: 1.9em;
	padding-block-end: 0.3em;
	border-block-end: 1px solid var(--rule);
}
h2 {
	font-size: 1.5em;
	padding-block-end: 0.25em;
	border-block-end: 1px solid var(--rule);
}
p, ul, ol, blockquote, table, pre { margin-block: 0.9em; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
blockquote {
	margin-inline: 0;
	padding-inline-start: 1em;
	border-inline-start: 4px solid var(--rule);
	color: var(--ink-soft);
}
code {
	font: 0.88em ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
	background: var(--code-bg);
	padding-block: 0.15em;
	padding-inline: 0.35em;
	border-radius: 5px;
}
pre {
	background: var(--code-bg);
	padding-block: 14px;
	padding-inline: 16px;
	border-radius: 8px;
	overflow-x: auto;
}
pre code {
	background: none;
	padding: 0;
}
table {
	border-collapse: collapse;
	display: block;
	overflow-x: auto;
}
th, td {
	border: 1px solid var(--rule);
	padding-block: 6px;
	padding-inline: 12px;
	text-align: start;
}
th { background: var(--code-bg); }
img { max-inline-size: 100%; }
hr {
	border: none;
	border-block-start: 1px solid var(--rule);
	margin-block: 1.6em;
}
.task-list-item { list-style: none; }
.task-list-item-checkbox {
	margin-inline-end: 0.5em;
}
`;

/** Wrap rendered Markdown in a complete, self-contained HTML page. */
export function buildPage(source) {
	return [
		"<!doctype html>",
		'<html lang="en">',
		"<head>",
		'<meta charset="utf-8">',
		'<meta name="viewport" content="width=device-width, initial-scale=1">',
		`<style>${PAGE_CSS}</style>`,
		"</head>",
		"<body>",
		`<article class="markdown-body">${renderMarkdown(source)}</article>`,
		"</body>",
		"</html>",
	].join("\n");
}

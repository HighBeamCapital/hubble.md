import assert from "node:assert/strict";
import { buildPage, renderMarkdown, stripFrontmatter } from "./renderer.mjs";

let passed = 0;
function test(name, fn) {
	try {
		fn();
		passed += 1;
		console.log(`ok ${passed} - ${name}`);
	} catch (error) {
		console.error(`not ok - ${name}`);
		console.error(error);
		process.exit(1);
	}
}

test("pipe table renders a table element", () => {
	const html = renderMarkdown("| A | B |\n| --- | --- |\n| 1 | 2 |\n");
	assert.ok(html.includes("<table>"), html);
	assert.ok(html.includes("<th>A</th>"), html);
});

test("fenced code block renders pre and code", () => {
	const html = renderMarkdown("```js\nconst x = 1;\n```\n");
	assert.ok(html.includes("<pre><code"), html);
	assert.ok(html.includes("const x = 1;"), html);
});

test("task list renders checkbox inputs", () => {
	const html = renderMarkdown("- [ ] open item\n- [x] done item\n");
	assert.ok(html.includes('type="checkbox"'), html);
	assert.ok(html.includes("checked"), html);
});

test("frontmatter is stripped before rendering", () => {
	const source = "---\ntitle: SecretTitle\nauthor: Someone\n---\n# Hello\n";
	const html = renderMarkdown(source);
	assert.ok(!html.includes("SecretTitle"), html);
	assert.ok(!html.includes("Someone"), html);
	assert.ok(html.includes("<h1"), html);
	assert.equal(stripFrontmatter("# No frontmatter\n"), "# No frontmatter\n");
});

test("a leading horizontal rule is not mistaken for frontmatter", () => {
	const html = renderMarkdown("---\n\n# After a rule\n");
	assert.ok(html.includes("<hr>"), html);
	assert.ok(html.includes("After a rule"), html);
});

test("plain prose after a rule is not stripped as frontmatter", () => {
	const source =
		"---\nThis paragraph is the document, not metadata.\n---\n# Hello\n";
	const html = renderMarkdown(source);
	assert.ok(html.includes("This paragraph is the document"), html);
	assert.ok(html.includes("<h1"), html);
});

test("single-key frontmatter is stripped even when the value is a question", () => {
	const source = "---\ntitle: What is Hubble?\n---\n# Hello\n";
	const html = renderMarkdown(source);
	assert.ok(!html.includes("What is Hubble?"), html);
	assert.ok(html.includes("<h1"), html);
});

test("raw HTML is escaped, not passed through", () => {
	const html = renderMarkdown("Text <script>alert(1)</script> here\n");
	assert.ok(!html.includes("<script>"), html);
	assert.ok(html.includes("&lt;script&gt;"), html);
});

test("inlined data URI images render across image types", () => {
	const svg = renderMarkdown(
		"![icon](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)\n",
	);
	assert.ok(svg.includes('<img src="data:image/svg+xml;base64,'), svg);
	const png = renderMarkdown("![dot](data:image/png;base64,iVBORw0KGgo=)\n");
	assert.ok(png.includes('<img src="data:image/png;base64,'), png);
});

test("host image map substitutes parsed images only", () => {
	const images = { "pic chart.png": "data:image/png;base64,AAAA" };
	const html = renderMarkdown("![chart](pic%20chart.png)\n", images);
	assert.ok(html.includes('<img src="data:image/png;base64,AAAA"'), html);
	// The same reference inside a code fence is text, never an image
	// token, so the map is not consulted and nothing is substituted.
	const fenced = renderMarkdown(
		"```\n![chart](pic%20chart.png)\n```\n",
		images,
	);
	assert.ok(!fenced.includes("base64,AAAA"), fenced);
	// A text link to the same path keeps its real target.
	const linked = renderMarkdown("[see the chart](pic%20chart.png)\n", images);
	assert.ok(!linked.includes("base64,AAAA"), linked);
	// Reference-style images resolve through the same token path.
	const ref = renderMarkdown("![chart][c]\n\n[c]: pic%20chart.png\n", images);
	assert.ok(ref.includes('<img src="data:image/png;base64,AAAA"'), ref);
});

test("dangerous link protocols are still rejected", () => {
	const html = renderMarkdown("[click](javascript:alert(1))\n");
	assert.ok(!html.includes('href="javascript:'), html);
});

test("heading and link render", () => {
	const html = renderMarkdown("# Title\n\n[Hubble](https://example.com)\n");
	assert.ok(html.includes("<h1"), html);
	assert.ok(html.includes('<a href="https://example.com">Hubble</a>'), html);
});

test("buildPage wraps content in a full styled page", () => {
	const page = buildPage("# Wrapped\n");
	assert.ok(page.startsWith("<!doctype html>"), page.slice(0, 60));
	assert.ok(page.includes("<style>"), page.slice(0, 200));
	assert.ok(page.includes("prefers-color-scheme"), "page CSS is scheme aware");
	assert.ok(page.includes('<article class="markdown-body">'), page);
	assert.ok(page.includes("<h1"), page);
});

console.log(`\n${passed} tests passed`);

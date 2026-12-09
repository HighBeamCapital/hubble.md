import { PAGE_CSS, renderMarkdown } from "./renderer.mjs";

// Browser entry for the Quick Look extension page. The Swift host injects
// two globals before this script runs: window.__HUBBLE_MD__ (the
// Markdown) and window.__HUBBLE_IMG__ (a map from decoded relative image
// paths to data URIs, for the local images the host read from disk).
// Rendering happens here, in the page, so the Swift side stays a thin
// shell.
function start() {
	const style = document.createElement("style");
	style.textContent = PAGE_CSS;
	document.head.appendChild(style);

	const source =
		typeof window.__HUBBLE_MD__ === "string" ? window.__HUBBLE_MD__ : "";
	const images =
		typeof window.__HUBBLE_IMG__ === "object" && window.__HUBBLE_IMG__ !== null
			? window.__HUBBLE_IMG__
			: {};
	try {
		const article = document.createElement("article");
		article.className = "markdown-body";
		article.innerHTML = renderMarkdown(source, images);
		document.body.replaceChildren(article);
	} catch {
		// If rendering ever fails, the reader should still see the document:
		// fall back to the raw text, escaped by assigning through textContent.
		const pre = document.createElement("pre");
		pre.textContent = source;
		document.body.replaceChildren(pre);
	}
}

if (document.readyState === "loading") {
	document.addEventListener("DOMContentLoaded", start);
} else {
	start();
}

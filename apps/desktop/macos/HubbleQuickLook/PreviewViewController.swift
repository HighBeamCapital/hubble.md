import Cocoa
import Quartz
import WebKit

/// Quick Look preview controller for Markdown files.
///
/// The Swift side is deliberately a thin shell: it reads the file, inlines
/// local images, assembles a small HTML page that carries the Markdown plus
/// the bundled JS renderer, and hands the page to a WKWebView. All other
/// rendering decisions live in the JS renderer
/// (apps/desktop/macos/renderer), which the Hubble editor team can iterate
/// on without touching native code.
final class PreviewViewController: NSViewController, QLPreviewingController, WKNavigationDelegate {
	private var webView: WKWebView!
	private var pendingHandler: ((Error?) -> Void)?

	override func loadView() {
		webView = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
		webView.navigationDelegate = self
		view = webView
	}

	func preparePreviewOfFile(at url: URL, completionHandler handler: @escaping (Error?) -> Void) {
		// A reused controller completes any earlier pending preview first,
		// so no handler is ever dropped.
		complete(with: nil)

		let markdown: String
		do {
			markdown = try Self.readTextFile(at: url)
		} catch {
			handler(error)
			return
		}

		let folder = url.deletingLastPathComponent()
		let inlined = Self.inlineLocalImages(in: markdown, folder: folder)
		let html = Self.pageHTML(markdown: inlined)
		pendingHandler = handler
		webView.loadHTMLString(html, baseURL: nil)
	}

	// The completion handler fires when the page has actually loaded (or
	// failed), not when the load is merely queued, so Quick Look does not
	// snapshot a blank web view.
	func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
		complete(with: nil)
	}

	func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
		complete(with: error)
	}

	func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
		complete(with: error)
	}

	func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
		complete(with: NSError(domain: "HubbleQuickLook", code: 3, userInfo: [
			NSLocalizedDescriptionKey: "The preview web content process terminated.",
		]))
	}

	/// The preview is a reader, not a browser: in-page navigation is
	/// cancelled. External http and https links open in the default browser;
	/// everything else (including file links to other documents) is ignored
	/// in this MVP.
	func webView(
		_ webView: WKWebView,
		decidePolicyFor navigationAction: WKNavigationAction,
		decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
	) {
		guard navigationAction.navigationType == .linkActivated,
			let target = navigationAction.request.url
		else {
			decisionHandler(.allow)
			return
		}
		decisionHandler(.cancel)
		if target.scheme == "http" || target.scheme == "https" {
			NSWorkspace.shared.open(target)
		}
	}

	private func complete(with error: Error?) {
		guard let handler = pendingHandler else { return }
		pendingHandler = nil
		handler(error)
	}

	/// Read a text file as UTF-8, tolerating a BOM and falling back to
	/// UTF-16 (only when it carries its BOM, so Latin-1 bytes are not
	/// misdecoded as UTF-16) and then Latin-1, so a note saved by another
	/// editor still previews instead of failing outright.
	private static func readTextFile(at url: URL) throws -> String {
		let data = try Data(contentsOf: url)
		if data.starts(with: [0xEF, 0xBB, 0xBF]), let text = String(data: data, encoding: .utf8) {
			return String(text.dropFirst())
		}
		if data.starts(with: [0xFF, 0xFE]) || data.starts(with: [0xFE, 0xFF]),
			let text = String(data: data, encoding: .utf16)
		{
			return text.hasPrefix("\u{FEFF}") ? String(text.dropFirst()) : text
		}
		if let text = String(data: data, encoding: .utf8) {
			return text
		}
		if let text = String(data: data, encoding: .isoLatin1) {
			return text
		}
		throw NSError(domain: "HubbleQuickLook", code: 2, userInfo: [
			NSLocalizedDescriptionKey: "The file could not be decoded as text.",
		])
	}

	/// Embed local images in the Markdown as data URIs.
	///
	/// The WebContent process of a sandboxed Quick Look extension cannot be
	/// granted read access to the Markdown file's folder by any of the page
	/// loading APIs, so relative image paths cannot resolve at render time.
	/// Embedding the image bytes in the page is the established workaround
	/// (QLMarkdown does the same). This process can read the sibling files,
	/// so it resolves each relative image reference against the folder,
	/// reads the file, and swaps the reference for a data URI before the
	/// renderer ever sees the text. Remote and missing images are left
	/// untouched, and anything over the size cap is skipped so a huge asset
	/// cannot balloon the preview page.
	private static func inlineLocalImages(in markdown: String, folder: URL) -> String {
		var result = markdown
		// Inline images: ![alt](src), ![alt](<src>), with an optional title.
		result = replacingImageSources(
			in: result,
			pattern: #"!\[[^\]]*\]\(\s*(<[^>]+>|\S+?)(?:\s+["'][^"']*["'])?\s*\)"#,
			folder: folder
		)
		// Reference-style image definitions: [id]: src
		result = replacingImageSources(
			in: result,
			pattern: #"(?m)^[ \t]{0,3}\[[^\]]+\]:[ \t]*(<[^>]+>|\S+)"#,
			folder: folder
		)
		return result
	}

	/// Replace the source captured in group 1 of every match with a data URI
	/// when it names a readable local image file. Matches are rewritten
	/// from the end of the string backwards so earlier offsets stay valid.
	private static func replacingImageSources(in markdown: String, pattern: String, folder: URL) -> String {
		guard let regex = try? NSRegularExpression(pattern: pattern) else { return markdown }
		let full = NSRange(markdown.startIndex..., in: markdown)
		let matches = regex.matches(in: markdown, range: full)
		var result = markdown
		for match in matches.reversed() {
			guard match.numberOfRanges > 1,
				let range = Range(match.range(at: 1), in: result),
				let uri = dataURI(forImageSource: String(result[range]), folder: folder)
			else { continue }
			result.replaceSubrange(range, with: uri)
		}
		return result
	}

	private static let imageMIMETypes: [String: String] = [
		"png": "image/png",
		"jpg": "image/jpeg",
		"jpeg": "image/jpeg",
		"gif": "image/gif",
		"webp": "image/webp",
		"svg": "image/svg+xml",
		"bmp": "image/bmp",
		"ico": "image/x-icon",
		"avif": "image/avif",
		"tif": "image/tiff",
		"tiff": "image/tiff",
	]

	private static func dataURI(forImageSource source: String, folder: URL) -> String? {
		var path = source
		if path.hasPrefix("<") && path.hasSuffix(">") {
			path = String(path.dropFirst().dropLast())
		}
		// Only relative local paths are inlined. Remote URLs, data URIs,
		// absolute paths, and fragment-only references are left alone.
		guard !path.isEmpty,
			!path.contains("://"),
			!path.hasPrefix("/"),
			!path.hasPrefix("#"),
			!path.hasPrefix("data:")
		else { return nil }
		if let decoded = path.removingPercentEncoding {
			path = decoded
		}
		let fileURL = folder.appendingPathComponent(path).standardizedFileURL
		// The resolved file must stay inside the Markdown file's folder, so
		// a reference like ../secret.png outside the folder is not read.
		guard fileURL.path.hasPrefix(folder.standardizedFileURL.path + "/") else { return nil }
		guard let mime = imageMIMETypes[fileURL.pathExtension.lowercased()] else { return nil }
		guard let data = try? Data(contentsOf: fileURL), data.count <= 10 * 1024 * 1024
		else { return nil }
		return "data:\(mime);base64,\(data.base64EncodedString())"
	}

	/// Build the preview page: a data script carrying the Markdown, then the
	/// bundled renderer script, which renders into the body on load. The
	/// Content Security Policy blocks remote loads outright; the only
	/// scripts and styles are the inlined ones, and images may only be data
	/// URIs (local images are inlined by inlineLocalImages, and the
	/// extension has no network entitlement, so remote images are not
	/// fetched: a deliberate privacy choice for a preview surface).
	private static func pageHTML(markdown: String) -> String {
		let head = """
		<head><meta charset="utf-8">
		<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:;">
		</head>
		"""
		let dataScript = """
		<script>
		window.__HUBBLE_MD__ = \(jsonLiteral(markdown));
		</script>
		"""

		guard let rendererJS = bundledRendererJS() else {
			// The renderer is a build artifact. If it is missing the bundle is
			// broken, but the reader should still get the document as plain
			// text rather than a blank preview.
			return """
			<!doctype html>
			<html>\(head)
			<body>\(dataScript)<pre id="fallback"></pre>
			<script>
			document.getElementById("fallback").textContent = window.__HUBBLE_MD__;
			</script></body></html>
			"""
		}

		return """
		<!doctype html>
		<html>\(head)
		<body>
		\(dataScript)
		<script>
		\(rendererJS)
		</script>
		</body></html>
		"""
	}

	/// The renderer bundle ships as a resource of this extension and is
	/// inlined into the page, which sidesteps WebKit file-access rules for
	/// the script itself.
	private static func bundledRendererJS() -> String? {
		guard
			let url = Bundle.main.url(forResource: "renderer", withExtension: "js"),
			let js = try? String(contentsOf: url, encoding: .utf8)
		else { return nil }
		// A literal closing script tag inside the bundle would end the script
		// element early when inlined, so neutralize any occurrence.
		return js.replacingOccurrences(of: "</script", with: "<\\/script")
	}

	/// Encode a string as a JSON string literal that is safe to embed inside
	/// an HTML script element. Every angle bracket and ampersand is unicode
	/// escaped, not just the "</" sequence: a "<!--" followed by "<script"
	/// in the source would otherwise put the HTML parser into script-data
	/// double-escaped state and swallow the real closing tag, blanking the
	/// preview.
	private static func jsonLiteral(_ value: String) -> String {
		guard let data = try? JSONEncoder().encode(value),
			let json = String(data: data, encoding: .utf8)
		else { return "\"\"" }
		return json
			.replacingOccurrences(of: "<", with: "\\u003c")
			.replacingOccurrences(of: ">", with: "\\u003e")
			.replacingOccurrences(of: "&", with: "\\u0026")
	}
}

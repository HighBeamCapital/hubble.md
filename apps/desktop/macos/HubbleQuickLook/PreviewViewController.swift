import Cocoa
import Quartz
import WebKit

/// Quick Look preview controller for Markdown files.
///
/// The Swift side is deliberately a thin shell: it reads the file, reads
/// any local images the file references, assembles a small HTML page that
/// carries the Markdown, the image data, and the bundled JS renderer, and
/// hands the page to a WKWebView. All rendering decisions, including which
/// references actually are images, live in the JS renderer
/// (apps/desktop/macos/renderer), which the Hubble editor team can
/// iterate on without touching native code.
final class PreviewViewController: NSViewController, QLPreviewingController, WKNavigationDelegate {
	private var webView: WKWebView!
	private var pendingHandler: ((Error?) -> Void)?
	private var currentNavigation: WKNavigation?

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
		let images = Self.collectImageDataURIs(in: markdown, folder: folder)
		let html = Self.pageHTML(markdown: markdown, images: images)
		pendingHandler = handler
		currentNavigation = webView.loadHTMLString(html, baseURL: nil)
		if currentNavigation == nil {
			complete(with: NSError(domain: "HubbleQuickLook", code: 1, userInfo: [
				NSLocalizedDescriptionKey: "WKWebView refused to load the preview page.",
			]))
		}
	}

	// The completion handler fires when the current page has actually
	// loaded (or failed), not when the load is merely queued, so Quick
	// Look does not snapshot a blank web view. Callbacks are matched
	// against the current navigation: starting a new load cancels the old
	// one, and the cancelled load's failure callback must not consume the
	// new preview's handler.
	func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
		if navigation === currentNavigation { complete(with: nil) }
	}

	func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
		if navigation === currentNavigation { complete(with: error) }
	}

	func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
		if navigation === currentNavigation { complete(with: error) }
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
			return text.hasPrefix("\u{FEFF}") ? String(text.dropFirst()) : text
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

	// MARK: - Local image loading

	/// Read the local images a Markdown file references and return them as
	/// a map from decoded relative path to data URI.
	///
	/// The WebContent process of a sandboxed Quick Look extension cannot
	/// be granted read access to the Markdown file's folder by any of the
	/// page loading APIs, so relative image paths cannot resolve at
	/// render time. Embedding the image bytes is the established
	/// workaround (QLMarkdown does the same, and carries the read-only
	/// filesystem exception in its entitlements that lets this process
	/// read the sibling files; see HubbleQuickLook.entitlements).
	///
	/// This scan is deliberately context-free: it collects every image
	/// shaped source in the text, including ones inside code samples,
	/// because deciding which references are really images is the
	/// renderer's job. The renderer substitutes data URIs only on the
	/// image tokens its parser produces, so a reference inside a code
	/// block is collected here and simply never used. Reading a file that
	/// turns out not to be referenced by a rendered image is harmless.
	/// Remote and missing images are skipped, and anything over the size
	/// cap is skipped so a huge asset cannot balloon the preview page.
	private static func collectImageDataURIs(in markdown: String, folder: URL) -> [String: String] {
		var sources = Set<String>()
		// Inline images: ![alt](src), ![alt](<src>), with an optional title.
		collectSources(
			from: markdown,
			pattern: #"!\[[^\]]*\]\(\s*(<[^>]+>|\S+?)(?:\s+["'][^"']*["'])?\s*\)"#,
			into: &sources
		)
		// Reference definitions: [id]: src (the renderer only consults the
		// map for image tokens, so collecting link definitions too is fine).
		collectSources(
			from: markdown,
			pattern: #"(?m)^[ \t]{0,3}\[[^\]]+\]:[ \t]*(<[^>]+>|\S+)"#,
			into: &sources
		)
		var images: [String: String] = [:]
		for source in sources {
			if let (key, uri) = dataURI(forImageSource: source, folder: folder) {
				images[key] = uri
			}
		}
		return images
	}

	private static func collectSources(from markdown: String, pattern: String, into sources: inout Set<String>) {
		guard let regex = try? NSRegularExpression(pattern: pattern) else { return }
		let range = NSRange(markdown.startIndex..., in: markdown)
		for match in regex.matches(in: markdown, range: range) {
			if let sourceRange = Range(match.range(at: 1), in: markdown) {
				sources.insert(String(markdown[sourceRange]))
			}
		}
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

	private static let maxImageBytes = 10 * 1024 * 1024

	/// Load one image file and return its map key (the decoded relative
	/// path, which is what the renderer looks up) and its data URI, or nil
	/// when the source is not a readable local image.
	private static func dataURI(forImageSource source: String, folder: URL) -> (key: String, uri: String)? {
		var path = source
		if path.hasPrefix("<") && path.hasSuffix(">") {
			path = String(path.dropFirst().dropLast())
		}
		// Only relative local paths are loaded. Remote URLs, data URIs,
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
		// The resolved file must stay inside the Markdown file's folder, so
		// a reference like ../secret.png outside the folder is not read.
		// Symlinks are resolved on both sides first, so an in-folder
		// symlink pointing outside cannot smuggle a read past the check.
		let base = folder.standardizedFileURL.resolvingSymlinksInPath()
		let fileURL = base.appendingPathComponent(path).standardizedFileURL.resolvingSymlinksInPath()
		let prefix = base.path.hasSuffix("/") ? base.path : base.path + "/"
		guard fileURL.path.hasPrefix(prefix) else { return nil }
		guard let mime = imageMIMETypes[fileURL.pathExtension.lowercased()] else { return nil }
		// Read at most one byte past the cap, so an oversized file is
		// rejected without ever being fully loaded into memory. The read
		// uses the throwing API: the older readData(ofLength:) raises an
		// Objective-C exception on error (a directory named like an image,
		// a network share dropping mid-read), which Swift cannot catch
		// and which would abort the whole preview instead of skipping
		// one image.
		guard let handle = try? FileHandle(forReadingFrom: fileURL) else { return nil }
		defer { try? handle.close() }
		guard let bytes = try? handle.read(upToCount: maxImageBytes + 1),
			!bytes.isEmpty,
			bytes.count <= maxImageBytes
		else { return nil }
		return (path, "data:\(mime);base64,\(bytes.base64EncodedString())")
	}

	// MARK: - Page assembly

	/// Build the preview page: a data script carrying the Markdown and the
	/// image map, then the bundled renderer script, which renders into the
	/// body on load. The Content Security Policy blocks remote loads
	/// outright; the only scripts and styles are the inlined ones, and
	/// images may only be data URIs (local images arrive through the map,
	/// and remote images are not fetched: the page CSP blocks them, and
	/// the network client entitlement exists only so the sandboxed
	/// WKWebView child processes can run. A deliberate privacy choice
	/// for a preview surface).
	private static func pageHTML(markdown: String, images: [String: String]) -> String {
		let head = """
		<head><meta charset="utf-8">
		<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:;">
		</head>
		"""
		let dataScript = """
		<script>
		window.__HUBBLE_MD__ = \(jsonLiteral(markdown));
		window.__HUBBLE_IMG__ = \(jsonObjectLiteral(images));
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

	/// Encode a string as a JSON string literal that is safe to embed
	/// inside an HTML script element.
	private static func jsonLiteral(_ value: String) -> String {
		guard let data = try? JSONEncoder().encode(value),
			let json = String(data: data, encoding: .utf8)
		else { return "\"\"" }
		return escapeJSONForHTML(json)
	}

	/// Encode a string map as a JSON object literal, with the same HTML
	/// script embedding safety as jsonLiteral.
	private static func jsonObjectLiteral(_ value: [String: String]) -> String {
		guard let data = try? JSONEncoder().encode(value),
			let json = String(data: data, encoding: .utf8)
		else { return "{}" }
		return escapeJSONForHTML(json)
	}

	/// Make JSON text safe to embed inside an HTML script element. Every
	/// angle bracket and ampersand is unicode escaped, not just the "</"
	/// sequence: a "<!--" followed by "<script" in the source would
	/// otherwise put the HTML parser into script-data double-escaped state
	/// and swallow the real closing tag, blanking the preview.
	private static func escapeJSONForHTML(_ json: String) -> String {
		json
			.replacingOccurrences(of: "<", with: "\\u003c")
			.replacingOccurrences(of: ">", with: "\\u003e")
			.replacingOccurrences(of: "&", with: "\\u0026")
	}
}

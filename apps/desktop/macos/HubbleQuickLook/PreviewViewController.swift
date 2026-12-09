import Cocoa
import Quartz
import WebKit

/// Quick Look preview controller for Markdown files.
///
/// The Swift side is deliberately a thin shell: it reads the file, assembles
/// a small HTML page that carries the raw Markdown plus the bundled JS
/// renderer, and hands the page to a WKWebView. All rendering decisions live
/// in the JS renderer (apps/desktop/macos/renderer), which the Hubble editor
/// team can iterate on without touching native code.
final class PreviewViewController: NSViewController, QLPreviewingController, WKNavigationDelegate {
	private var webView: WKWebView!
	private var pendingHandler: ((Error?) -> Void)?
	private var previewTempFile: URL?

	override func loadView() {
		webView = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
		webView.navigationDelegate = self
		view = webView
	}

	func preparePreviewOfFile(at url: URL, completionHandler handler: @escaping (Error?) -> Void) {
		let markdown: String
		do {
			markdown = try Self.readTextFile(at: url)
		} catch {
			handler(error)
			return
		}

		// The page is written to a temp file and loaded with loadFileURL,
		// granting the WebContent process read access to the Markdown file's
		// own folder. A <base> element in the page points at that folder, so
		// relative image paths resolve there and are allowed to load. With
		// loadHTMLString the WebContent process has no such access and
		// relative images silently fail in the sandboxed extension.
		let folder = url.deletingLastPathComponent()
		let html = Self.pageHTML(markdown: markdown, baseHref: folder.absoluteString)
		let tempFile = FileManager.default.temporaryDirectory
			.appendingPathComponent("hubble-preview-\(UUID().uuidString).html")
		do {
			try html.write(to: tempFile, atomically: true, encoding: .utf8)
		} catch {
			handler(error)
			return
		}
		previewTempFile = tempFile
		pendingHandler = handler
		if webView.loadFileURL(tempFile, allowingReadAccessTo: folder) == nil {
			complete(with: NSError(domain: "HubbleQuickLook", code: 1, userInfo: [
				NSLocalizedDescriptionKey: "WKWebView refused to load the preview page.",
			]))
		}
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
	/// UTF-16 and then Latin-1 so a note saved by another editor still
	/// previews instead of failing outright.
	private static func readTextFile(at url: URL) throws -> String {
		let data = try Data(contentsOf: url)
		for encoding in [String.Encoding.utf8, .utf16, .isoLatin1] {
			if let text = String(data: data, encoding: encoding) {
				return text.hasPrefix("\u{FEFF}") ? String(text.dropFirst()) : text
			}
		}
		throw NSError(domain: "HubbleQuickLook", code: 2, userInfo: [
			NSLocalizedDescriptionKey: "The file could not be decoded as text.",
		])
	}

	/// Build the preview page: a data script carrying the Markdown, then the
	/// bundled renderer script, which renders into the body on load. The
	/// Content Security Policy blocks remote loads outright; the only
	/// scripts and styles are the inlined ones, and images may come from
	/// local files or data URIs.
	private static func pageHTML(markdown: String, baseHref: String) -> String {
		let head = """
		<head><meta charset="utf-8">
		<base href="\(baseHref)">
		<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src file: data:; font-src data:;">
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
	/// inlined into the page. Inlining (rather than a script src) sidesteps
	/// WebKit file-access rules: the page is loaded from a temp file, which
	/// is not where the bundle lives.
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

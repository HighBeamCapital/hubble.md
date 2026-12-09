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
final class PreviewViewController: NSViewController, QLPreviewingController {
	private var webView: WKWebView!

	override func loadView() {
		webView = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
		view = webView
	}

	func preparePreviewOfFile(at url: URL, completionHandler handler: @escaping (Error?) -> Void) {
		let markdown: String
		do {
			markdown = try String(contentsOf: url, encoding: .utf8)
		} catch {
			handler(error)
			return
		}

		// The base URL is the file's own folder. WKWebView resolves relative
		// image and link paths against it, so a note that references
		// "images/chart.png" previews the same way it reads in the editor.
		let baseURL = url.deletingLastPathComponent()
		let html = Self.pageHTML(markdown: markdown, basePath: baseURL.path)
		webView.loadHTMLString(html, baseURL: baseURL)
		handler(nil)
	}

	/// Build the preview page: a data script carrying the Markdown, then the
	/// bundled renderer script, which renders into the body on load.
	private static func pageHTML(markdown: String, basePath: String) -> String {
		let dataScript = """
		<script>
		window.__HUBBLE_MD__ = \(jsonLiteral(markdown));
		window.__HUBBLE_BASE__ = \(jsonLiteral(basePath));
		</script>
		"""

		guard let rendererJS = bundledRendererJS() else {
			// The renderer is a build artifact. If it is missing the bundle is
			// broken, but the reader should still get the document as plain
			// text rather than a blank preview.
			return """
			<!doctype html>
			<html><head><meta charset="utf-8"></head>
			<body>\(dataScript)<pre id="fallback"></pre>
			<script>
			document.getElementById("fallback").textContent = window.__HUBBLE_MD__;
			</script></body></html>
			"""
		}

		return """
		<!doctype html>
		<html><head><meta charset="utf-8"></head>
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
	/// WebKit file-access rules: the page's base URL is the Markdown file's
	/// folder, which is not where the bundle lives.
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
	/// an HTML script element. JSONEncoder handles quotes and control
	/// characters; the extra pass keeps a "</" sequence in the source (say, a
	/// closing tag inside a code sample) from terminating the script block.
	private static func jsonLiteral(_ value: String) -> String {
		guard let data = try? JSONEncoder().encode(value),
			let json = String(data: data, encoding: .utf8)
		else { return "\"\"" }
		return json.replacingOccurrences(of: "</", with: "<\\/")
	}
}

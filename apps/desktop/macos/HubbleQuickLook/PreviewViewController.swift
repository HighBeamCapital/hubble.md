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
		let inlined = Self.inlineLocalImages(in: markdown, folder: folder)
		let html = Self.pageHTML(markdown: inlined)
		pendingHandler = handler
		currentNavigation = webView.loadHTMLString(html, baseURL: nil)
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

	// MARK: - Local image inlining

	/// Embed local images in the Markdown as data URIs.
	///
	/// The WebContent process of a sandboxed Quick Look extension cannot be
	/// granted read access to the Markdown file's folder by any of the page
	/// loading APIs, so relative image paths cannot resolve at render time.
	/// Embedding the image bytes in the page is the established workaround
	/// (QLMarkdown does the same, and carries the read-only filesystem
	/// exception in its entitlements that lets this process read the
	/// sibling files; see HubbleQuickLook.entitlements). This process
	/// resolves each relative image reference against the folder, reads the
	/// file, and swaps the reference for a data URI before the renderer
	/// ever sees the text. Remote and missing images are left untouched,
	/// and anything over the size cap is skipped so a huge asset cannot
	/// balloon the preview page.
	///
	/// The pass is line based so image syntax inside fenced code blocks is
	/// left alone (a code sample showing image syntax is documentation,
	/// not an image), and matches inside inline code spans on a line are
	/// skipped for the same reason. Reference-style definitions are only
	/// rewritten when their label is actually used by an image reference,
	/// so a text link's definition keeps its real target.
	private static func inlineLocalImages(in markdown: String, folder: URL) -> String {
		let imageLabels = imageReferenceLabels(in: markdown)
		var openFence: (character: Character, count: Int)?
		var output: [String] = []
		for line in markdown.components(separatedBy: "\n") {
			if let fence = fenceDelimiter(in: line) {
				if let open = openFence {
					if fence.character == open.character && fence.count >= open.count {
						openFence = nil
					}
				} else {
					openFence = fence
				}
				output.append(line)
				continue
			}
			if openFence != nil {
				output.append(line)
				continue
			}
			if let rewritten = rewriteReferenceDefinition(in: line, imageLabels: imageLabels, folder: folder) {
				output.append(rewritten)
				continue
			}
			output.append(rewriteInlineImages(in: line, folder: folder))
		}
		return output.joined(separator: "\n")
	}

	/// The fence delimiter a line opens or closes with, if any: a run of
	/// three or more backticks or tildes at the start of the trimmed line.
	private static func fenceDelimiter(in line: String) -> (character: Character, count: Int)? {
		let trimmed = line.drop(while: { $0 == " " || $0 == "\t" })
		guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
		let count = trimmed.prefix(while: { $0 == first }).count
		return count >= 3 ? (first, count) : nil
	}

	/// Labels used by image references anywhere in the document, in
	/// CommonMark's normalized form (trimmed, whitespace-collapsed,
	/// case-folded). Covers full references ![alt][label], collapsed
	/// references ![label][], and shortcut references ![label].
	private static func imageReferenceLabels(in markdown: String) -> Set<String> {
		var labels = Set<String>()
		let fullPattern = #"!\[([^\]]*)\]\[([^\]]*)\]"#
		if let regex = try? NSRegularExpression(pattern: fullPattern) {
			let range = NSRange(markdown.startIndex..., in: markdown)
			for match in regex.matches(in: markdown, range: range) {
				guard let alt = Range(match.range(at: 1), in: markdown),
					let label = Range(match.range(at: 2), in: markdown)
				else { continue }
				let labelText = String(markdown[label])
				labels.insert(normalizeLabel(labelText.isEmpty ? String(markdown[alt]) : labelText))
			}
		}
		let shortcutPattern = #"!\[([^\]]+)\](?![\[(])"#
		if let regex = try? NSRegularExpression(pattern: shortcutPattern) {
			let range = NSRange(markdown.startIndex..., in: markdown)
			for match in regex.matches(in: markdown, range: range) {
				if let label = Range(match.range(at: 1), in: markdown) {
					labels.insert(normalizeLabel(String(markdown[label])))
				}
			}
		}
		return labels
	}

	private static func normalizeLabel(_ label: String) -> String {
		label
			.components(separatedBy: .whitespacesAndNewlines)
			.filter { !$0.isEmpty }
			.joined(separator: " ")
			.lowercased()
	}

	/// Rewrite a reference definition line's source as a data URI, but
	/// only when the definition's label belongs to an image reference.
	private static func rewriteReferenceDefinition(in line: String, imageLabels: Set<String>, folder: URL) -> String? {
		let pattern = #"^[ \t]{0,3}\[([^\]]+)\]:[ \t]*(<[^>]+>|\S+)"#
		guard let regex = try? NSRegularExpression(pattern: pattern),
			let match = regex.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)),
			let labelRange = Range(match.range(at: 1), in: line),
			let sourceRange = Range(match.range(at: 2), in: line),
			imageLabels.contains(normalizeLabel(String(line[labelRange]))),
			let uri = dataURI(forImageSource: String(line[sourceRange]), folder: folder)
		else { return nil }
		var rewritten = line
		rewritten.replaceSubrange(sourceRange, with: uri)
		return rewritten
	}

	/// Rewrite inline image sources on one line, skipping any match that
	/// overlaps an inline code span.
	private static func rewriteInlineImages(in line: String, folder: URL) -> String {
		let pattern = #"!\[[^\]]*\]\(\s*(<[^>]+>|\S+?)(?:\s+["'][^"']*["'])?\s*\)"#
		guard let regex = try? NSRegularExpression(pattern: pattern) else { return line }
		let codeRanges = inlineCodeRanges(in: line)
		let matches = regex.matches(in: line, range: NSRange(line.startIndex..., in: line))
		var result = line
		for match in matches.reversed() {
			guard let range = Range(match.range(at: 1), in: result) else { continue }
			if codeRanges.contains(where: { range.overlaps($0) }) { continue }
			guard let uri = dataURI(forImageSource: String(result[range]), folder: folder)
			else { continue }
			result.replaceSubrange(range, with: uri)
		}
		return result
	}

	/// Ranges covered by inline code spans: a run of backticks closed by a
	/// later run of the same length, per CommonMark.
	private static func inlineCodeRanges(in line: String) -> [Range<String.Index>] {
		var ranges: [Range<String.Index>] = []
		var index = line.startIndex
		while index < line.endIndex {
			guard line[index] == "`" else {
				index = line.index(after: index)
				continue
			}
			let runEnd = line[index...].prefix(while: { $0 == "`" }).endIndex
			let runLength = line.distance(from: index, to: runEnd)
			var scan = runEnd
			var closed: Range<String.Index>?
			while scan < line.endIndex {
				if line[scan] == "`" {
					let candidateEnd = line[scan...].prefix(while: { $0 == "`" }).endIndex
					if line.distance(from: scan, to: candidateEnd) == runLength {
						closed = index..<candidateEnd
						scan = candidateEnd
						break
					}
					scan = candidateEnd
				} else {
					scan = line.index(after: scan)
				}
			}
			if let closed {
				ranges.append(closed)
				index = closed.upperBound
			} else {
				index = runEnd
			}
		}
		return ranges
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
		// rejected without ever being fully loaded into memory.
		guard let handle = try? FileHandle(forReadingFrom: fileURL) else { return nil }
		defer { try? handle.close() }
		let data = handle.readData(ofLength: maxImageBytes + 1)
		guard !data.isEmpty, data.count <= maxImageBytes else { return nil }
		return "data:\(mime);base64,\(data.base64EncodedString())"
	}

	// MARK: - Page assembly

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

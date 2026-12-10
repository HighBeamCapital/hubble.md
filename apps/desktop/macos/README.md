# Hubble Quick Look for Mac

A native macOS Quick Look preview extension for Markdown files, modeled on
MDViewer's Finder integration. Select a `.md`, `.markdown`, or `.mdown` file
in Finder, press Space (or just look at the preview pane), and get a rendered
reading view: headings, tables, code blocks, task lists, and images, without
launching the full Hubble editor.

This is Phase 1 (MVP). It covers previewing only. Editing still happens in
Hubble itself.

## Architecture

Three pieces, each with one job:

1. **Swift shell** (`HubbleQuickLook/PreviewViewController.swift`). A
   `QLPreviewingController` that hosts a `WKWebView`. It reads the file as
   text (UTF-8, with BOM-tolerant fallbacks), loads the local images the
   file references (see below), then builds a small HTML page: a script
   tag that sets `window.__HUBBLE_MD__` (the Markdown, JSON-encoded with
   every angle bracket unicode-escaped) and `window.__HUBBLE_IMG__` (the
   image map), followed by the bundled renderer script inlined into the
   page. The page loads with `loadHTMLString`. The page carries a strict
   Content Security Policy: no remote loads, scripts and styles only from
   the inlined page content, images only as data URIs. In-page navigation
   is cancelled; http and https links open in the default browser.

   Local images travel as a map from relative path to data URI. The
   WebContent process of a sandboxed Quick Look extension cannot be
   granted read access to the Markdown file's folder through the
   page-loading APIs, so relative image paths cannot resolve at render
   time; embedding the bytes is the established workaround (QLMarkdown
   does the same). Reading the sibling files takes the read-only
   filesystem temporary exception declared in the extension's
   entitlements, the same mechanism QLMarkdown ships. The Swift side
   collects every image-shaped source in the text (relative paths only,
   contained to the file's own folder, up to 10 MB per image); the
   renderer substitutes data URIs only on the image tokens its parser
   actually produces, so image syntax inside code samples is collected
   but never used, and the document text itself is never rewritten.

2. **JS renderer** (`renderer/`). A small markdown-it based module.
   `renderer.mjs` exports `renderMarkdown(md)` and `buildPage(md)`;
   `main.js` is the in-page entry that reads `window.__HUBBLE_MD__`, renders
   it into the body, and falls back to escaped raw text in a `<pre>` if
   rendering ever throws. Raw HTML in the source is escaped
   (`html: false` in markdown-it): a preview surface should not execute
   markup from an arbitrary downloaded file. `build.mjs` bundles the entry
   with esbuild into a single IIFE at
   `HubbleQuickLook/Resources/renderer.js`, which the Xcode target ships as
   a resource. Styling is one stylesheet shared by the page and the static
   `buildPage` output, with light and dark variants via
   `prefers-color-scheme`.

3. **Xcode project** (`HubbleQuickLook.xcodeproj`). One app-extension target
   producing `HubbleQuickLook.appex`, bundle id
   `com.benholmes.hubblemd.desktop.quicklook` (the host app is
   `com.benholmes.hubblemd.desktop`). It builds standalone, with no host app
   target:

   ```sh
   xcodebuild -project HubbleQuickLook.xcodeproj -scheme HubbleQuickLook \
     -configuration Release build
   ```

   The target declares support for the `net.daringfireball.markdown` UTI in
   its `Info.plist`, including a `UTImportedTypeDeclarations` entry mapping
   the `md`, `markdown`, and `mdown` extensions to that UTI. Signing is off
   in the project (`CODE_SIGNING_ALLOWED = NO`); the packaging hook signs
   the extension as it embeds it (see Packaging below). Deployment target is
   macOS 13.0, matching MDViewer's floor.

## Building

From `apps/desktop`:

```sh
./scripts/build-quicklook.sh
```

The script is macOS only and does three things:

1. Installs the renderer dependencies and bundles `renderer.js`
   (`npm ci` when a lockfile is present, otherwise `npm install`, then
   `npm run build` in `macos/renderer`).
2. Builds the extension in Release with `xcodebuild`, using
   `macos/build/DerivedData` as the derived data path.
3. Copies the product to `macos/build/HubbleQuickLook.appex`, which is where
   the packaging hook looks for it.

Renderer tests run from `macos/renderer` with `npm test` (plain Node
assertions against `renderMarkdown` and `buildPage`).

## Packaging

electron-builder cannot build Xcode targets, so the extension is embedded by
an afterPack hook, `apps/desktop/scripts/afterPack.cjs`. On darwin builds it
copies `macos/build/HubbleQuickLook.appex` into
`Hubble.app/Contents/PlugIns/HubbleQuickLook.appex` and signs the embedded
copy (see Signing below). If the `.appex` is
missing it logs a warning and continues, unless the environment variable
`HUBBLE_REQUIRE_QUICKLOOK=1` is set, in which case packaging fails. Release
builds should set that variable.

The hook is wired by this key in the `"build"` object of
`apps/desktop/package.json` (applied in the same change as this folder):

```json
"afterPack": "scripts/afterPack.cjs"
```

The host app also declares the Markdown type itself: the `"mac"` build
config carries an `extendInfo` entry with a `UTImportedTypeDeclarations`
for `net.daringfireball.markdown` (the type belongs to Daring Fireball,
so the app imports rather than exports it), so the type is declared by
the app as well as by the extension.

**Signing.** The hook signs the embedded `.appex` itself, with
`HubbleQuickLook/HubbleQuickLook.entitlements` (app sandbox, user-selected
read-only file access, the read-only filesystem temporary exception
that lets the extension read sibling image files for inlining, and the
network client entitlement that sandboxed WKWebView child processes
need to run). This has to happen in the hook: electron-builder's signing
pass never signs the extension. app-builder-lib excludes everything under
`Contents/PlugIns` from the files it signs, and because the Xcode target
builds with signing off, the staged `.appex` has no bundle signature at
all. Left unsigned, it makes codesign refuse to sign the app itself
("code object is not signed at all", in the `.appex` subcomponent;
verified on a real `bundle:mac` run). Signed by the hook first, the
extension is simply sealed into the app as a resource by the app pass,
which leaves its signature and entitlements untouched.

The hook resolves the signing identity by mirroring electron-builder's
own flow (app-builder-lib's `MacPackager.sign` and
`macCodeSign.findIdentity`), so the extension gets the identity the app
is about to get. Builds electron-builder itself does not sign stay
unsigned here too: a non-macOS host, and pull request builds (unless
`CSC_FOR_PULL_REQUEST` opts in), skip signing entirely, extension
included. The mac config `identity` is the qualifier: an explicit
`"identity": null` opts the whole build out of signing before any
environment variable is consulted, and the hook then leaves the
extension unsigned to match. Otherwise the effective name is the
qualifier or `CSC_NAME`; a name is matched against the keychain in
electron-builder's certificate type order and the match's SHA-1 hash is
what codesign receives. With no name, discovery runs only when
`CSC_IDENTITY_AUTO_DISCOVERY` is not `"false"`. A certificate supplied
through `CSC_LINK` is imported by electron-builder into a temporary
keychain during its signing step; the hook obtains that same keychain
from the packager up front and searches and signs against it. If nothing
resolves, the hook falls back to an ad hoc signature with a warning, as
electron-builder does on the arm64 and universal targets. With a real
identity it applies the timestamp and hardened runtime settings read
from the same mac options the app pass uses.

A notarized public release additionally needs a Developer ID Application
identity in the keychain (the current development Mac has only an Apple
Development identity, so its builds are signed for local use, not
distribution). With a Developer ID identity present, or named through
`CSC_NAME` or the mac config, the hook and electron-builder both pick it
up; notarization itself is a separate electron-builder setting and is
not configured here yet.

## Testing manually on a Mac

1. Build the extension: `./scripts/build-quicklook.sh` from `apps/desktop`.
2. Build or locate a Hubble app bundle, then copy the extension in:

   ```sh
   mkdir -p /path/to/Hubble.app/Contents/PlugIns
   cp -R macos/build/HubbleQuickLook.appex \
     /path/to/Hubble.app/Contents/PlugIns/
   ```

3. For a local unsigned test build, ad hoc sign the extension WITH its
   entitlements first, then re-sign the app. Order and flags matter: an app
   extension is only loaded when its signature carries the app-sandbox
   entitlement, and a `--deep` pass over the app would re-sign the nested
   extension without it, so the app pass must not use `--deep`.

   ```sh
   codesign --force --sign - \
     --entitlements macos/HubbleQuickLook/HubbleQuickLook.entitlements \
     /path/to/Hubble.app/Contents/PlugIns/HubbleQuickLook.appex
   codesign --force --sign - /path/to/Hubble.app
   ```

4. Launch Hubble once so Launch Services registers the extension, then
   reset the Quick Look cache:

   ```sh
   qlmanage -r
   ```

5. Preview a file from the terminal, or select one in Finder and press
   Space:

   ```sh
   qlmanage -p /path/to/somefile.md
   ```

   The Finder preview pane (View, Show Preview) should show the same
   rendered output without pressing Space.

## Dependencies

New dependencies live in `macos/renderer/package.json` as devDependencies,
kept out of the desktop app's own dependency tree:

- `markdown-it` for Markdown parsing and rendering.
- `markdown-it-task-lists` for GitHub style task list checkboxes.
- `esbuild` for bundling the renderer into one file.

The root `package.json` is untouched. The desktop `package.json` changes
only in its build config: the `afterPack` wiring above and the host app
Markdown type declaration, no new dependencies.

## Known MVP limitations

- Remote images (http and https sources) are not fetched in previews.
  The page's content security policy (`default-src 'none'`, `img-src
  data:`, `font-src data:`) blocks every remote fetch: a deliberate
  privacy choice, since a preview should not make network requests just
  because a file was selected in Finder. The extension does carry the
  `com.apple.security.network.client` entitlement, but only because
  sandboxed WKWebView child processes need it to run at all; without it
  the WebContent and GPU processes exit immediately and the preview
  fails with "web content process terminated". With that entitlement in
  place, the CSP is the only barrier against remote loads, so it must
  not be loosened without a privacy review. Local relative images are
  inlined and do render.
- A leading `---` block whose lines are all YAML-shaped (key lines,
  indented continuations, list items, comments) and which contains at
  least one key line is treated as frontmatter, matching standard
  Markdown tooling. A one-line
  "Key: value" paragraph bracketed by two horizontal rules at the very
  start of a document is therefore read as frontmatter too; shape alone
  cannot separate the two.
- Raw HTML inside a Markdown file is escaped and shown as text, unlike
  MDViewer (and unlike the Hubble editor), which render embedded HTML.
- No Mermaid diagrams and no KaTeX math yet. Both are Phase 3 candidates
  and would be added to the shared renderer first.
- YAML frontmatter is stripped, not rendered. A future pass could show it
  as a properties header the way Hubble's editor does.
- Signing and entitlements for the embedded extension in a notarized
  release build are not yet verified (see Packaging).
- Only the preview extension is included. There is no thumbnail extension,
  so Finder icons for Markdown files are unchanged.

//! Path rules and responses for the `hubble-asset:` protocol.
//!
//! Std only, so the security rules can be tested on any host:
//! `rustc --edition 2021 --test src/asset_path.rs`. The rest of this crate
//! links UIKit and builds for iOS alone.

use std::fs;
use std::path::{Path, PathBuf};

/// Sandboxed artifacts run in an opaque origin, so whatever carries no
/// `Access-Control-Allow-Origin` can be loaded by an element but not read by
/// script. Only the types WebKit refuses to load without it get the header:
/// fonts, module scripts, and `<link crossorigin>` stylesheets, which built
/// HTML uses. Other files stay unreadable through this protocol. Notes in the
/// opened folder are still readable through the files API (`files.read`), so
/// this is not what keeps them on the device.
fn needs_cors(mime: &str) -> bool {
    mime.starts_with("font/") || mime.starts_with("text/javascript") || mime.starts_with("text/css")
}

pub fn mime_type(path: &Path) -> &'static str {
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match extension.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        _ => "application/octet-stream",
    }
}

fn percent_decode(input: &str) -> Option<String> {
    let mut bytes = input.bytes();
    let mut out = Vec::with_capacity(input.len());
    while let Some(byte) = bytes.next() {
        if byte != b'%' {
            out.push(byte);
            continue;
        }
        let high = char::from(bytes.next()?).to_digit(16)?;
        let low = char::from(bytes.next()?).to_digit(16)?;
        out.push((high * 16 + low) as u8);
    }
    String::from_utf8(out).ok()
}

/// Turns a URL path such as `/%2Fvar/notes/a.html` into the absolute file path
/// it names, or None if it is not a plain absolute path. Decodes exactly once,
/// and checks after decoding so `%2E%2E` and `%2F` can't hide a traversal.
pub fn decode_request_path(url_path: &str) -> Option<PathBuf> {
    let path = percent_decode(url_path.strip_prefix('/')?)?;
    // A root-relative link in an artifact ("/x.css") decodes to "x.css" and is
    // refused here rather than resolved against some directory.
    if !path.starts_with('/') || path.contains(['\0', '\\']) {
        return None;
    }
    if path.split('/').any(|part| part == "." || part == "..") {
        return None;
    }
    Some(PathBuf::from(path))
}

/// The canonical directory to serve: the opened folder, or else the directory
/// of a file opened on its own.
pub fn asset_root(folder: Option<&str>, file: Option<&str>) -> Option<PathBuf> {
    let root = match (folder, file) {
        (Some(folder), _) => fs::canonicalize(folder).ok().filter(|path| path.is_dir())?,
        // The file is resolved first because access was granted to it, not
        // necessarily to its directory, which may not even allow a stat.
        (None, Some(file)) => fs::canonicalize(file).ok()?.parent()?.to_path_buf(),
        (None, None) => return None,
    };
    // Never serve the whole filesystem.
    root.parent().is_some().then_some(root)
}

fn icloud_stub(path: &Path) -> Option<PathBuf> {
    let name = path.file_name()?.to_str()?;
    Some(path.with_file_name(format!(".{name}.icloud")))
}

/// The canonical path of the file to serve, if it is a regular file that lives
/// under `root` once every symlink is followed.
fn contained_file(
    root: &Path,
    requested: &Path,
    read: &dyn Fn(&Path) -> Option<Vec<u8>>,
) -> Option<PathBuf> {
    let canonical = match fs::canonicalize(requested) {
        Ok(path) => path,
        Err(_) => {
            // Older iCloud Drive leaves only a stub until the file is read.
            // Check containment before asking the provider to download it.
            let parent = fs::canonicalize(requested.parent()?).ok()?;
            let real = parent.join(requested.file_name()?);
            if !parent.starts_with(root) || !icloud_stub(&real)?.exists() {
                return None;
            }
            read(&real)?;
            fs::canonicalize(&real).ok()?
        }
    };
    // `starts_with` compares whole components, so "/notes-private" is not
    // inside "/notes".
    (canonical.starts_with(root) && canonical.is_file()).then_some(canonical)
}

pub struct Reply {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

fn refusal(status: u16, message: &str) -> Reply {
    Reply {
        status,
        headers: vec![
            ("Content-Type", "text/plain; charset=utf-8".into()),
            ("Cache-Control", "no-store".into()),
            ("X-Content-Type-Options", "nosniff".into()),
        ],
        body: message.as_bytes().to_vec(),
    }
}

/// Answers one request. `read` returns a file's bytes.
///
/// Anything that depends on the filesystem answers 404, so a caller can't tell
/// a missing file from one that exists outside the root.
pub fn respond(
    root: Option<&Path>,
    method: &str,
    host: Option<&str>,
    url_path: &str,
    read: &dyn Fn(&Path) -> Option<Vec<u8>>,
) -> Reply {
    if method != "GET" && method != "HEAD" {
        let mut reply = refusal(405, "Method not allowed");
        reply.headers.push(("Allow", "GET, HEAD".into()));
        return reply;
    }
    let requested = decode_request_path(url_path);
    let (Some(root), Some("local"), Some(requested)) = (root, host, requested) else {
        return refusal(403, "Forbidden");
    };
    let Some((path, body)) = contained_file(root, &requested, read)
        .and_then(|path| read(&path).map(|body| (path, body)))
    else {
        return refusal(404, "Not found");
    };

    let mime = mime_type(&path);
    let mut headers = vec![
        ("Content-Type", mime.to_string()),
        ("Content-Length", body.len().to_string()),
        // Files are edited on disk, and a cached copy would outlive its root.
        ("Cache-Control", "no-store".into()),
        ("X-Content-Type-Options", "nosniff".into()),
        // These URLs contain device paths.
        ("Referrer-Policy", "no-referrer".into()),
        // Repeats the iframe's sandbox in case a document is ever loaded
        // outside one.
        (
            "Content-Security-Policy",
            "sandbox allow-scripts allow-forms".into(),
        ),
    ];
    if needs_cors(mime) {
        headers.push(("Access-Control-Allow-Origin", "*".into()));
    }
    Reply {
        status: 200,
        headers,
        body: if method == "HEAD" { Vec::new() } else { body },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct TempDir(PathBuf);

    impl TempDir {
        /// `<tmp>/notes` is the root; its parent holds the files outside it.
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let dir = std::env::temp_dir().join(format!(
                "hubble-asset-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(dir.join("notes/sub")).unwrap();
            fs::create_dir_all(dir.join("notes-private")).unwrap();
            fs::write(dir.join("notes/a.html"), "<p>a</p>").unwrap();
            fs::write(dir.join("notes/sub/s.css"), "p{}").unwrap();
            fs::write(dir.join("notes-private/secret.md"), "secret").unwrap();
            Self(fs::canonicalize(dir).unwrap())
        }

        fn root(&self) -> PathBuf {
            self.0.join("notes")
        }

        fn url(&self, relative: &str) -> String {
            format!("/%2F{}/{relative}", &self.0.to_str().unwrap()[1..])
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn read(path: &Path) -> Option<Vec<u8>> {
        fs::read(path).ok()
    }

    fn get(dir: &TempDir, url: &str) -> Reply {
        respond(Some(&dir.root()), "GET", Some("local"), url, &read)
    }

    fn header<'a>(reply: &'a Reply, name: &str) -> Option<&'a str> {
        reply
            .headers
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| value.as_str())
    }

    // The same vectors as src/lib/assetUrl.test.ts.
    #[test]
    fn decodes_what_the_frontend_encodes() {
        for (url, path) in [
            ("/%2Fvar/notes/a.html", "/var/notes/a.html"),
            (
                "/%2Fn/My%20Notes/a%23b%3Fc%25d.html",
                "/n/My Notes/a#b?c%d.html",
            ),
            ("/%2Fn/caf%C3%A9/%E6%97%A5.html", "/n/café/日.html"),
            ("/%2Fn/%252E%252E/a", "/n/%2E%2E/a"),
        ] {
            assert_eq!(decode_request_path(url), Some(PathBuf::from(path)), "{url}");
        }
    }

    #[test]
    fn rejects_traversal_and_malformed_paths() {
        for url in [
            "",
            "/",
            "%2Fn/a",
            "/x.css",
            "/n/a",
            "/%2Fn/../etc/passwd",
            "/%2Fn/%2e%2e/etc/passwd",
            "/%2Fn%2F..%2Fetc/passwd",
            "/%2Fn/./a",
            "/%2Fn/a%00.html",
            "/%2Fn/..%5Cetc",
            "/%2Fn/a%",
            "/%2Fn/a%2",
            "/%2Fn/a%zz",
            "/%2Fn/a%+1",
            "/%2Fn/%FF",
        ] {
            assert_eq!(decode_request_path(url), None, "{url}");
        }
    }

    #[test]
    fn serves_files_under_the_root() {
        let dir = TempDir::new();
        let reply = get(&dir, &dir.url("notes/a.html"));
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body, b"<p>a</p>");
        assert_eq!(
            header(&reply, "Content-Type"),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(header(&reply, "Content-Length"), Some("8"));

        for (name, cors) in [
            ("a.html", None),
            ("b.md", None),
            ("c.json", None),
            ("sub/s.css", Some("*")),
            ("d.js", Some("*")),
            ("e.woff2", Some("*")),
        ] {
            let file = dir.root().join(name);
            if !file.exists() {
                fs::write(file, "x").unwrap();
            }
            let reply = get(&dir, &dir.url(&format!("notes/{name}")));
            assert_eq!(reply.status, 200, "{name}");
            for (key, value) in [
                ("X-Content-Type-Options", Some("nosniff")),
                (
                    "Content-Security-Policy",
                    Some("sandbox allow-scripts allow-forms"),
                ),
                ("Referrer-Policy", Some("no-referrer")),
                ("Cache-Control", Some("no-store")),
                ("Access-Control-Allow-Origin", cors),
            ] {
                assert_eq!(header(&reply, key), value, "{name} {key}");
            }
        }
    }

    #[test]
    fn refuses_outside_missing_and_directories_alike() {
        let dir = TempDir::new();
        for relative in [
            "notes-private/secret.md",
            "notes-private/nope.md",
            "notes/nope.html",
            "notes",
            "notes/sub",
            "notes/sub/",
        ] {
            let reply = get(&dir, &dir.url(relative));
            assert_eq!(
                (reply.status, reply.body.as_slice()),
                (404, &b"Not found"[..]),
                "{relative}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn follows_symlinks_before_checking_containment() {
        use std::os::unix::fs::symlink;
        let dir = TempDir::new();
        let root = dir.root();
        symlink(
            dir.0.join("notes-private/secret.md"),
            root.join("file-link.md"),
        )
        .unwrap();
        symlink(dir.0.join("notes-private"), root.join("dir-link")).unwrap();
        symlink(root.join("a.html"), root.join("inner-link.html")).unwrap();
        symlink(&root, dir.0.join("root-link")).unwrap();

        assert_eq!(get(&dir, &dir.url("notes/file-link.md")).status, 404);
        assert_eq!(get(&dir, &dir.url("notes/dir-link/secret.md")).status, 404);
        assert_eq!(get(&dir, &dir.url("notes/inner-link.html")).status, 200);
        // A root reached through a symlink, like iOS's /var, still matches.
        let linked = dir.0.join("root-link");
        let root = asset_root(linked.to_str(), None).unwrap();
        assert_eq!(root, dir.root());
        let reply = respond(
            Some(&root),
            "GET",
            Some("local"),
            &dir.url("root-link/a.html"),
            &read,
        );
        assert_eq!(reply.status, 200);
    }

    #[test]
    fn needs_a_root_the_right_host_and_a_read_method() {
        let dir = TempDir::new();
        let url = dir.url("notes/a.html");
        let root = dir.root();
        let status =
            |root: Option<&Path>, method, host| respond(root, method, host, &url, &read).status;
        assert_eq!(status(None, "GET", Some("local")), 403);
        assert_eq!(status(Some(&root), "GET", Some("elsewhere")), 403);
        assert_eq!(status(Some(&root), "GET", None), 403);
        for method in ["POST", "PUT", "DELETE", "OPTIONS"] {
            assert_eq!(status(Some(&root), method, Some("local")), 405);
        }
        let head = respond(Some(&root), "HEAD", Some("local"), &url, &read);
        assert_eq!((head.status, head.body.len()), (200, 0));
        assert_eq!(header(&head, "Content-Length"), Some("8"));
    }

    #[test]
    fn picks_one_root() {
        let dir = TempDir::new();
        let file = dir.0.join("notes/sub/s.css");
        let other = dir.0.join("notes-private");
        assert_eq!(
            asset_root(None, file.to_str()),
            Some(dir.0.join("notes/sub"))
        );
        assert_eq!(
            asset_root(other.to_str(), file.to_str()),
            Some(other.clone())
        );
        assert_eq!(asset_root(None, None), None);
        assert_eq!(asset_root(Some("/"), None), None);
        assert_eq!(asset_root(file.to_str(), None), None);
        assert_eq!(asset_root(dir.0.join("gone").to_str(), None), None);
    }

    #[test]
    fn downloads_an_icloud_stub_only_inside_the_root() {
        let dir = TempDir::new();
        fs::write(dir.0.join("notes/.b.html.icloud"), "").unwrap();
        fs::write(dir.0.join("notes-private/.c.html.icloud"), "").unwrap();
        let reads = RefCell::new(Vec::new());
        let download = |path: &Path| {
            reads.borrow_mut().push(path.to_path_buf());
            fs::write(path, "downloaded").unwrap();
            fs::read(path).ok()
        };
        let request = |relative| {
            respond(
                Some(&dir.root()),
                "GET",
                Some("local"),
                &dir.url(relative),
                &download,
            )
        };
        assert_eq!(request("notes-private/c.html").status, 404);
        assert!(reads.borrow().is_empty());
        assert_eq!(request("notes/b.html").body, b"downloaded");
    }

    #[test]
    fn maps_mime_types_and_limits_cors() {
        for (name, mime, cors) in [
            ("a.HTM", "text/html; charset=utf-8", false),
            ("a.css", "text/css; charset=utf-8", true),
            ("a.js", "text/javascript; charset=utf-8", true),
            ("a.mjs", "text/javascript; charset=utf-8", true),
            ("a.json", "application/json; charset=utf-8", false),
            ("a.txt", "text/plain; charset=utf-8", false),
            ("a.md", "text/markdown; charset=utf-8", false),
            ("a.png", "image/png", false),
            ("a.jpg", "image/jpeg", false),
            ("a.jpeg", "image/jpeg", false),
            ("a.gif", "image/gif", false),
            ("a.svg", "image/svg+xml", false),
            ("a.webp", "image/webp", false),
            ("a.avif", "image/avif", false),
            ("a.ico", "image/x-icon", false),
            ("a.woff", "font/woff", true),
            ("a.woff2", "font/woff2", true),
            ("a.ttf", "font/ttf", true),
            ("a.OTF", "font/otf", true),
            ("a.env", "application/octet-stream", false),
            ("noextension", "application/octet-stream", false),
        ] {
            assert_eq!(mime_type(Path::new(name)), mime, "{name}");
            assert_eq!(needs_cors(mime), cors, "{name}");
        }
    }
}

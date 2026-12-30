//! File rules for the HTML artifact files API (`window.hubble.files`).
//!
//! The paths here come from artifact scripts, so they are checked again on this
//! side of the IPC boundary, in the same call that touches the file.
//!
//! Std only, so the rules can be tested on any host:
//! `rustc --edition 2021 --test src/workspace_files.rs`.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Why a request was refused. The text is the wire value the frontend maps to a
/// message, so it never carries device paths or system errors.
#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    Outside,
    NotMarkdown,
    NotFile,
    NotFound,
    Exists,
    NoFolder,
    Io,
}

impl Refusal {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Outside => "outside",
            Self::NotMarkdown => "not_markdown",
            Self::NotFile => "not_file",
            Self::NotFound => "not_found",
            Self::Exists => "exists",
            Self::NoFolder => "no_folder",
            Self::Io => "io",
        }
    }
}

impl From<io::Error> for Refusal {
    fn from(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::NotFound => Self::NotFound,
            io::ErrorKind::AlreadyExists => Self::Exists,
            _ => Self::Io,
        }
    }
}

/// A checked path inside the folder.
#[derive(Debug)]
pub struct Target {
    /// The directory entry itself: canonical parents plus the final name.
    pub entry: PathBuf,
    /// Where reads and writes land. Differs from `entry` for a symlink.
    pub real: PathBuf,
    pub exists: bool,
}

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| {
            ["md", "markdown", "mdown"]
                .iter()
                .any(|m| e.eq_ignore_ascii_case(m))
        })
}

/// Splits a folder-relative path, refusing anything that could name a location
/// outside it. Nothing is percent-decoded here or later, so `%2E%2E` is only
/// ever a literal file name.
fn segments(relative: &str) -> Result<Vec<&str>, Refusal> {
    // Backslash is an ordinary file name byte on iOS, but desktop treats it as
    // a separator, so a path using one means different things on each.
    if relative.contains(['\\', ':']) {
        return Err(Refusal::Outside);
    }
    disk_segments(relative)
}

/// The containment rules alone, for directory names read from disk. A colon
/// (a slash typed in Finder) or a backslash is an ordinary name byte there.
fn disk_segments(relative: &str) -> Result<Vec<&str>, Refusal> {
    if relative.contains('\0') {
        return Err(Refusal::Outside);
    }
    let parts: Vec<&str> = relative.split('/').collect();
    if parts.iter().any(|p| matches!(*p, "" | "." | "..")) {
        return Err(Refusal::Outside);
    }
    Ok(parts)
}

fn icloud_stub(path: &Path) -> Option<PathBuf> {
    let name = path.file_name()?.to_str()?;
    Some(path.with_file_name(format!(".{name}.icloud")))
}

/// Follows a symlink, refusing one that dangles or leaves `root`. A dangling
/// link would otherwise let a write create its target anywhere.
fn follow(root: &Path, link: &Path) -> Result<PathBuf, Refusal> {
    let real = fs::canonicalize(link).map_err(|_| Refusal::Outside)?;
    if real.starts_with(root) {
        Ok(real)
    } else {
        Err(Refusal::Outside)
    }
}

/// Walks `parts` down from `root`, following only symlinks that stay inside.
/// The second value is false once a directory is missing; the rest of the path
/// is then appended as is.
fn walk_directories(root: &Path, parts: &[&str]) -> Result<(PathBuf, bool), Refusal> {
    let mut current = root.to_path_buf();
    for (index, part) in parts.iter().enumerate() {
        let next = current.join(part);
        match fs::symlink_metadata(&next) {
            Ok(meta) if meta.is_symlink() => current = follow(root, &next)?,
            Ok(_) => current = next,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let mut rest = current;
                rest.extend(&parts[index..]);
                return Ok((rest, false));
            }
            Err(_) => return Err(Refusal::Io),
        }
        if !current.is_dir() {
            return Err(Refusal::NotFile);
        }
    }
    Ok((current, true))
}

/// Checks a folder-relative Markdown path against the canonical `root`. Every
/// existing component, including the parents of a file that doesn't exist yet,
/// has to stay under `root` once symlinks are followed.
pub fn resolve(root: &Path, relative: &str) -> Result<Target, Refusal> {
    let parts = segments(relative)?;
    let (name, parents) = parts.split_last().ok_or(Refusal::Outside)?;
    if !is_markdown(Path::new(name)) {
        return Err(Refusal::NotMarkdown);
    }
    let (parent, parent_exists) = walk_directories(root, parents)?;
    let entry = parent.join(name);
    let missing = |entry: PathBuf, exists: bool| Target {
        real: entry.clone(),
        entry,
        exists,
    };
    if !parent_exists {
        return Ok(missing(entry, false));
    }
    match fs::symlink_metadata(&entry) {
        Ok(meta) => {
            let real = if meta.is_symlink() {
                follow(root, &entry)?
            } else {
                entry.clone()
            };
            if !real.is_file() {
                return Err(Refusal::NotFile);
            }
            // A link must not turn a Markdown write into a script or page.
            if !is_markdown(&real) {
                return Err(Refusal::NotMarkdown);
            }
            Ok(Target {
                entry,
                real,
                exists: true,
            })
        }
        // Older iCloud Drive leaves only a stub for a file not yet downloaded.
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let stub = icloud_stub(&entry).is_some_and(|s| s.exists());
            Ok(missing(entry, stub))
        }
        Err(_) => Err(Refusal::Io),
    }
}

pub fn read(
    root: &Path,
    relative: &str,
    read: &dyn Fn(&Path) -> Option<Vec<u8>>,
) -> Result<String, Refusal> {
    let target = resolve(root, relative)?;
    if !target.exists {
        return Err(Refusal::NotFound);
    }
    let bytes = read(&target.real).ok_or(Refusal::Io)?;
    // Downloading may have replaced a stub with something else, so check again.
    resolve(root, relative)?;
    String::from_utf8(bytes).map_err(|_| Refusal::Io)
}

/// Writes a new file and never replaces one.
pub fn create(root: &Path, relative: &str, content: &str) -> Result<(), Refusal> {
    let target = resolve(root, relative)?;
    if target.exists {
        return Err(Refusal::Exists);
    }
    let parent = target.entry.parent().ok_or(Refusal::Outside)?;
    fs::create_dir_all(parent)?;
    if !fs::canonicalize(parent)?.starts_with(root) {
        return Err(Refusal::Outside);
    }
    // `create_new` also fails on a symlink placed here since the check.
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target.entry)?;
    file.write_all(content.as_bytes())?;
    Ok(())
}

/// Replaces the content of an existing file.
pub fn update(root: &Path, relative: &str, content: &str) -> Result<(), Refusal> {
    let target = resolve(root, relative)?;
    if !target.exists {
        return Err(Refusal::NotFound);
    }
    fs::write(&target.real, content)?;
    Ok(())
}

/// Deletes the named entry. A symlink is unlinked and its target kept.
pub fn remove(root: &Path, relative: &str) -> Result<(), Refusal> {
    let target = resolve(root, relative)?;
    if !target.exists {
        return Err(Refusal::NotFound);
    }
    match fs::remove_file(&target.entry) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let stub = icloud_stub(&target.entry).ok_or(Refusal::NotFound)?;
            fs::remove_file(stub)?;
        }
        result => result?,
    }
    Ok(())
}

#[derive(Debug)]
pub struct Inspection {
    pub exists: bool,
    /// Writing the path would change the other file.
    pub same_file: bool,
    /// Removing the path would remove the other file's directory entry.
    pub same_entry: bool,
}

/// Compares by device and inode, since the app's path for the open note can
/// differ in spelling from the canonical one (`/var` and `/private/var`).
#[cfg(unix)]
fn same_node(a: io::Result<fs::Metadata>, b: io::Result<fs::Metadata>) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (a, b) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => false,
    }
}

/// Says whether a path exists and whether it is `other`, which is only
/// compared and never read.
pub fn inspect(root: &Path, relative: &str, other: Option<&Path>) -> Result<Inspection, Refusal> {
    let target = resolve(root, relative)?;
    Ok(Inspection {
        exists: target.exists,
        same_file: other
            .is_some_and(|o| same_node(fs::metadata(&target.real), fs::metadata(o))),
        same_entry: other.is_some_and(|o| {
            same_node(
                fs::symlink_metadata(&target.entry),
                fs::symlink_metadata(o),
            )
        }),
    })
}

#[derive(Debug)]
pub struct Entry {
    pub name: String,
    pub is_dir: bool,
    pub modified_at: u64,
    pub size: u64,
}

#[derive(Debug)]
pub struct Listing {
    pub entries: Vec<Entry>,
    /// Contents of this directory's `.gitignore` and `.ignore`.
    pub ignore_files: Vec<String>,
}

/// One directory level for `files.list`. The frontend recurses, which keeps each
/// call short. Symlinked directories are listed as entries but can't be listed
/// into, like desktop's walk.
pub fn list(
    root: &Path,
    relative: &str,
    read: &dyn Fn(&Path) -> Option<Vec<u8>>,
) -> Result<Listing, Refusal> {
    let mut dir = root.to_path_buf();
    if !relative.is_empty() {
        for part in disk_segments(relative)? {
            dir.push(part);
            if !fs::symlink_metadata(&dir)?.is_dir() {
                return Err(Refusal::Outside);
            }
        }
    }
    let mut entries: Vec<Entry> = Vec::new();
    let mut ignore_files = Vec::new();
    // `.gitignore` before `.ignore`, the order desktop adds their rules.
    for name in [".gitignore", ".ignore"] {
        let path = dir.join(name);
        if let Ok(real) = fs::canonicalize(&path) {
            if real.starts_with(root) && real.is_file() {
                // An unreadable one (not downloaded while offline) is skipped
                // rather than failing the listing.
                if let Some(bytes) = read(&real) {
                    ignore_files.push(String::from_utf8_lossy(&bytes).into_owned());
                }
            }
        }
    }
    for entry in fs::read_dir(&dir)?.flatten() {
        let raw = entry.file_name().to_string_lossy().into_owned();
        let Ok(mut meta) = entry.metadata() else {
            continue;
        };
        let is_dir = meta.is_dir();
        if meta.is_symlink() {
            // A link out of the folder would leak its target's size and time.
            let Ok(real) = follow(root, &entry.path()) else {
                continue;
            };
            let Ok(target) = fs::metadata(real) else {
                continue;
            };
            meta = target;
        }
        let name = raw
            .strip_prefix('.')
            .and_then(|n| n.strip_suffix(".icloud"))
            .map(str::to_string)
            .unwrap_or(raw);
        let modified_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_secs());
        entries.push(Entry {
            name,
            is_dir,
            modified_at,
            size: meta.len(),
        });
    }
    Ok(Listing {
        entries,
        ignore_files,
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// `<tmp>/notes` is the folder; its parent holds what must stay untouched.
    struct Temp(PathBuf);

    impl Temp {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let dir = std::env::temp_dir().join(format!(
                "hubble-files-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(dir.join("notes/sub")).unwrap();
            fs::create_dir_all(dir.join("outside")).unwrap();
            fs::write(dir.join("notes/a.md"), "a").unwrap();
            fs::write(dir.join("notes/app.js"), "js").unwrap();
            fs::write(dir.join("outside/secret.md"), "secret").unwrap();
            Self(fs::canonicalize(dir).unwrap())
        }

        fn root(&self) -> PathBuf {
            self.0.join("notes")
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn bytes(path: &Path) -> Option<Vec<u8>> {
        fs::read(path).ok()
    }

    fn refused(temp: &Temp, path: &str) -> Refusal {
        resolve(&temp.root(), path).expect_err(path)
    }

    #[test]
    fn refuses_paths_that_name_something_else() {
        let temp = Temp::new();
        for path in [
            "",
            "/etc/x.md",
            "../outside/secret.md",
            "sub/../../outside/secret.md",
            "./a.md",
            "sub//x.md",
            "a.md/",
            "..\\outside\\secret.md",
            "a\0.md",
            "C:/x.md",
        ] {
            assert_eq!(refused(&temp, path), Refusal::Outside, "{path:?}");
        }
        for path in ["app.js", "x.md#y.js", "x.html", "noext", ".md"] {
            assert_eq!(refused(&temp, path), Refusal::NotMarkdown, "{path:?}");
        }
    }

    #[test]
    fn percent_escapes_stay_literal_names() {
        let temp = Temp::new();
        create(&temp.root(), "%2E%2E/x.md", "x").unwrap();
        assert!(temp.root().join("%2E%2E/x.md").is_file());
        assert!(!temp.0.join("x.md").exists());
    }

    #[test]
    fn a_symlinked_directory_cannot_leave_the_folder() {
        let temp = Temp::new();
        symlink(temp.0.join("outside"), temp.root().join("out")).unwrap();
        let root = temp.root();
        for path in ["out/secret.md", "out/new.md", "out/deeper/new.md"] {
            assert_eq!(refused(&temp, path), Refusal::Outside, "{path}");
            assert_eq!(create(&root, path, "x"), Err(Refusal::Outside));
            assert_eq!(update(&root, path, "x"), Err(Refusal::Outside));
            assert_eq!(remove(&root, path), Err(Refusal::Outside));
        }
        assert_eq!(read(&root, "out/secret.md", &bytes), Err(Refusal::Outside));
        assert!(matches!(list(&root, "out", &bytes), Err(Refusal::Outside)));
        assert!(!temp.0.join("outside/new.md").exists());
        assert!(!temp.0.join("outside/deeper").exists());
        assert_eq!(fs::read_to_string(temp.0.join("outside/secret.md")).unwrap(), "secret");
    }

    #[test]
    fn a_symlinked_file_cannot_leave_the_folder_or_markdown() {
        let temp = Temp::new();
        let root = temp.root();
        symlink(temp.0.join("outside/secret.md"), root.join("leak.md")).unwrap();
        symlink(temp.0.join("outside/new.md"), root.join("dangling.md")).unwrap();
        symlink(root.join("app.js"), root.join("script.md")).unwrap();
        assert_eq!(refused(&temp, "leak.md"), Refusal::Outside);
        assert_eq!(create(&root, "dangling.md", "x"), Err(Refusal::Outside));
        assert_eq!(update(&root, "script.md", "x"), Err(Refusal::NotMarkdown));
        assert!(!temp.0.join("outside/new.md").exists());
        assert_eq!(fs::read_to_string(root.join("app.js")).unwrap(), "js");
    }

    #[test]
    fn a_link_inside_the_folder_is_followed_and_only_unlinked() {
        let temp = Temp::new();
        let root = temp.root();
        symlink(root.join("a.md"), root.join("alias.md")).unwrap();
        update(&root, "alias.md", "b").unwrap();
        assert_eq!(read(&root, "a.md", &bytes).unwrap(), "b");
        remove(&root, "alias.md").unwrap();
        assert!(root.join("a.md").is_file());
        assert!(fs::symlink_metadata(root.join("alias.md")).is_err());
    }

    #[test]
    fn creates_reads_updates_and_removes() {
        let temp = Temp::new();
        let root = temp.root();
        create(&root, "new/deep/n.md", "one").unwrap();
        assert_eq!(create(&root, "new/deep/n.md", "two"), Err(Refusal::Exists));
        assert_eq!(read(&root, "new/deep/n.md", &bytes).unwrap(), "one");
        update(&root, "new/deep/n.md", "two").unwrap();
        assert_eq!(read(&root, "new/deep/n.md", &bytes).unwrap(), "two");
        remove(&root, "new/deep/n.md").unwrap();
        assert_eq!(remove(&root, "new/deep/n.md"), Err(Refusal::NotFound));
        assert_eq!(update(&root, "new/deep/n.md", "x"), Err(Refusal::NotFound));
        assert_eq!(read(&root, "gone.md", &bytes), Err(Refusal::NotFound));
    }

    #[test]
    fn directories_are_not_files() {
        let temp = Temp::new();
        fs::create_dir(temp.root().join("dir.md")).unwrap();
        assert_eq!(refused(&temp, "dir.md"), Refusal::NotFile);
        assert_eq!(refused(&temp, "a.md/x.md"), Refusal::NotFile);
    }

    #[test]
    fn an_icloud_stub_counts_as_existing() {
        let temp = Temp::new();
        let root = temp.root();
        fs::write(root.join(".cloud.md.icloud"), "stub").unwrap();
        assert!(resolve(&root, "cloud.md").unwrap().exists);
        assert_eq!(create(&root, "cloud.md", "x"), Err(Refusal::Exists));
        remove(&root, "cloud.md").unwrap();
        assert!(!root.join(".cloud.md.icloud").exists());
    }

    #[test]
    fn inspect_matches_the_open_note_through_another_spelling() {
        let temp = Temp::new();
        let root = temp.root();
        // Stands in for /var against /private/var.
        symlink(&root, temp.0.join("alias")).unwrap();
        symlink(root.join("a.md"), root.join("link.md")).unwrap();
        let open = temp.0.join("alias/a.md");

        let direct = inspect(&root, "a.md", Some(&open)).unwrap();
        assert!(direct.same_file && direct.same_entry);
        let link = inspect(&root, "link.md", Some(&open)).unwrap();
        assert!(link.same_file && !link.same_entry);
        let other = inspect(&root, "b.md", Some(&open)).unwrap();
        assert!(!other.exists && !other.same_file && !other.same_entry);
    }

    #[test]
    fn lists_directories_whose_names_artifacts_may_not_spell() {
        let temp = Temp::new();
        let root = temp.root();
        for dir in ["Q1:Q2", "a\\b"] {
            fs::create_dir_all(root.join(dir).join("in:ner")).unwrap();
            fs::write(root.join(dir).join("in:ner/n.md"), "n").unwrap();
            let listing = list(&root, &format!("{dir}/in:ner"), &bytes).unwrap();
            assert_eq!(listing.entries[0].name, "n.md");
            let path = format!("{dir}/in:ner/n.md");
            assert_eq!(read(&root, &path, &bytes), Err(Refusal::Outside));
            assert_eq!(create(&root, &path, "x"), Err(Refusal::Outside));
            assert_eq!(update(&root, &path, "x"), Err(Refusal::Outside));
            assert_eq!(remove(&root, &path), Err(Refusal::Outside));
        }
        for path in ["/sub", "sub/", "sub/..", ".", "sub\0"] {
            assert!(matches!(list(&root, path, &bytes), Err(Refusal::Outside)), "{path:?}");
        }
    }

    #[test]
    fn an_unreadable_ignore_file_is_skipped() {
        let temp = Temp::new();
        let root = temp.root();
        fs::write(root.join(".gitignore"), "drafts").unwrap();
        fs::write(root.join(".ignore"), "tmp").unwrap();
        let listing = list(&root, "", &|path| {
            if path.ends_with(".gitignore") {
                None
            } else {
                bytes(path)
            }
        })
        .unwrap();
        assert_eq!(listing.ignore_files, ["tmp"]);
        assert!(listing.entries.iter().any(|e| e.name == "a.md"));
    }

    #[test]
    fn lists_one_level_with_ignore_files_and_no_outside_links() {
        let temp = Temp::new();
        let root = temp.root();
        fs::write(root.join(".gitignore"), "drafts").unwrap();
        fs::write(root.join(".ignore"), "tmp").unwrap();
        fs::write(root.join("sub/.cloud.md.icloud"), "stub").unwrap();
        symlink(temp.0.join("outside"), root.join("out")).unwrap();
        symlink(root.join("sub"), root.join("inner")).unwrap();

        let top = list(&root, "", &bytes).unwrap();
        assert_eq!(top.ignore_files, ["drafts", "tmp"]);
        let mut names: Vec<_> = top.entries.iter().map(|e| (e.name.as_str(), e.is_dir)).collect();
        names.sort();
        assert_eq!(
            names,
            [
                (".gitignore", false),
                (".ignore", false),
                ("a.md", false),
                ("app.js", false),
                ("inner", false),
                ("sub", true),
            ]
        );
        assert_eq!(list(&root, "sub", &bytes).unwrap().entries[0].name, "cloud.md");
        assert!(list(&root, "..", &bytes).is_err());
        assert!(list(&root, "inner", &bytes).is_err());
    }
}

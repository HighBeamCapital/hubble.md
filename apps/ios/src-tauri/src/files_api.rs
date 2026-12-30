//! Commands behind `window.hubble.files`. The rules live in `workspace_files`.
//!
//! The folder is the one the native picker or a saved bookmark produced, held
//! here so the webview can't name a different one. A file opened on its own
//! never becomes a folder, whatever the asset protocol is serving.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::workspace;
use crate::workspace_files::{self as files, Refusal};

#[derive(Default)]
pub struct OpenedFolder(Mutex<Option<PathBuf>>);

/// Records the folder the user just granted access to.
pub fn remember_folder(app: &AppHandle, path: &str) {
    let folder = fs::canonicalize(path)
        .ok()
        .filter(|p| p.is_dir() && p.parent().is_some());
    *app.state::<OpenedFolder>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = folder;
}

/// Runs `work` off the main thread against the opened folder. `folder` is what
/// the caller believes is open, so a request can't land in a folder picked
/// after it was made.
async fn in_folder<T: Send + 'static>(
    app: AppHandle,
    folder: String,
    work: impl FnOnce(&Path) -> Result<T, Refusal> + Send + 'static,
) -> Result<T, String> {
    let root = app
        .state::<OpenedFolder>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let root = root.ok_or(Refusal::NoFolder)?;
        if fs::canonicalize(folder).ok().as_ref() != Some(&root) {
            return Err(Refusal::NoFolder);
        }
        work(&root)
    })
    .await
    .map_err(|_| Refusal::Io.code().to_string())?;
    result.map_err(|refusal| refusal.code().to_string())
}

fn coordinated(path: &Path) -> Option<Vec<u8>> {
    workspace::read_coordinated(path.to_str()?).ok()
}

#[derive(Serialize)]
pub struct FileEntry {
    name: String,
    is_dir: bool,
    modified_at: u64,
    size: u64,
}

#[derive(Serialize)]
pub struct DirectoryListing {
    entries: Vec<FileEntry>,
    ignore_files: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inspection {
    exists: bool,
    same_file: bool,
    same_entry: bool,
}

#[tauri::command]
pub async fn files_list(
    app: AppHandle,
    folder: String,
    path: String,
) -> Result<DirectoryListing, String> {
    in_folder(app, folder, move |root| {
        let listing = files::list(root, &path, &coordinated)?;
        Ok(DirectoryListing {
            entries: listing
                .entries
                .into_iter()
                .map(|e| FileEntry {
                    name: e.name,
                    is_dir: e.is_dir,
                    modified_at: e.modified_at,
                    size: e.size,
                })
                .collect(),
            ignore_files: listing.ignore_files,
        })
    })
    .await
}

#[tauri::command]
pub async fn files_inspect(
    app: AppHandle,
    folder: String,
    path: String,
    open_path: Option<String>,
) -> Result<Inspection, String> {
    in_folder(app, folder, move |root| {
        let found = files::inspect(root, &path, open_path.as_deref().map(Path::new))?;
        Ok(Inspection {
            exists: found.exists,
            same_file: found.same_file,
            same_entry: found.same_entry,
        })
    })
    .await
}

#[tauri::command]
pub async fn files_read(app: AppHandle, folder: String, path: String) -> Result<String, String> {
    in_folder(app, folder, move |root| files::read(root, &path, &coordinated)).await
}

#[tauri::command]
pub async fn files_create(
    app: AppHandle,
    folder: String,
    path: String,
    content: String,
) -> Result<(), String> {
    in_folder(app, folder, move |root| files::create(root, &path, &content)).await
}

#[tauri::command]
pub async fn files_update(
    app: AppHandle,
    folder: String,
    path: String,
    content: String,
) -> Result<(), String> {
    in_folder(app, folder, move |root| files::update(root, &path, &content)).await
}

#[tauri::command]
pub async fn files_remove(app: AppHandle, folder: String, path: String) -> Result<(), String> {
    in_folder(app, folder, move |root| files::remove(root, &path)).await
}

//! Serves local files to HTML artifacts over `hubble-asset://local/`, so their
//! relative scripts, styles, images and links resolve. Pages that mention Hubble
//! get its runtime on the way out.
//!
//! Registering a scheme makes Tauri treat its pages as local origins. What
//! keeps artifacts away from app commands is the invoke key, which Tauri only
//! injects into the main frame. Never load these URLs outside a sandboxed
//! iframe.
//!
//! The handler reads with whatever security-scoped access the app already
//! holds for the opened folder or file. It never starts or stops access, so it
//! can't unbalance the frontend's bookkeeping.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::{Manager, Runtime};

use crate::{asset_path, html_runtime, workspace};

const RUNTIME: html_runtime::Runtime = html_runtime::Runtime {
    theme: include_str!("../../../../packages/runtime/html-app-theme.css"),
    hubble: include_str!("../../../../packages/runtime/global.js"),
    // The same builds desktop imports, installed by `pnpm install`.
    tailwind: include_str!("../../node_modules/@tailwindcss/browser/dist/index.global.js"),
    alpine: include_str!("../../node_modules/alpinejs/dist/cdn.min.js"),
};

/// A file's bytes as served: HTML pages get the runtime.
fn read_asset(path: &Path) -> Option<Vec<u8>> {
    let bytes = workspace::read_coordinated(path.to_str()?).ok()?;
    Some(if asset_path::mime_type(path).starts_with("text/html") {
        html_runtime::inject(bytes, &RUNTIME)
    } else {
        bytes
    })
}

pub const SCHEME: &str = "hubble-asset";

/// The one directory being served. None while no file is open.
#[derive(Default)]
pub struct AssetRoot(Mutex<Option<PathBuf>>);

/// Replaces the served directory. Pass the folder when the open file is inside
/// it, the file when it was opened from elsewhere, and neither on close.
#[tauri::command]
pub fn set_asset_root(
    state: tauri::State<'_, AssetRoot>,
    folder: Option<String>,
    file: Option<String>,
) -> Result<(), String> {
    let root = asset_path::asset_root(folder.as_deref(), file.as_deref());
    let failed = root.is_none() && (folder.is_some() || file.is_some());
    // Stored even on failure, so the previous root stops being served.
    *state.0.lock().unwrap_or_else(|e| e.into_inner()) = root;
    if failed {
        return Err("Couldn't open this file's folder to scripts and styles".into());
    }
    Ok(())
}

pub fn register<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder
        .manage(AssetRoot::default())
        .register_asynchronous_uri_scheme_protocol(SCHEME, |context, request, responder| {
            let root = context
                .app_handle()
                .state::<AssetRoot>()
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            // Coordinated reads block while iCloud downloads a file.
            tauri::async_runtime::spawn_blocking(move || {
                let reply = asset_path::respond(
                    root.as_deref(),
                    request.method().as_str(),
                    request.uri().host(),
                    request.uri().path(),
                    &read_asset,
                );
                let mut response = tauri::http::Response::builder().status(reply.status);
                for (name, value) in reply.headers {
                    response = response.header(name, value);
                }
                match response.body(reply.body) {
                    Ok(response) => responder.respond(response),
                    Err(e) => eprintln!("{SCHEME}: {e}"),
                }
            });
        })
}

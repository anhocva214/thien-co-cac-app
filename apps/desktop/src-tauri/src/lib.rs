mod keystore;
mod links;
mod store;

use std::sync::Mutex;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::Serialize;
use tauri::{Emitter, Manager};
use tauri_plugin_opener::OpenerExt;

use store::{Store, StoreError};

/// The open database, or why it could not be opened (the WebView shows that, not a crash).
struct AppStore(Result<Mutex<Store>, String>);

type CmdResult<T> = Result<T, String>;

fn with_store<T>(state: &AppStore, f: impl FnOnce(&mut Store) -> Result<T, StoreError>) -> CmdResult<T> {
    let mutex = state.0.as_ref().map_err(|code| code.clone())?;
    let mut guard = mutex.lock().map_err(|_| "storage_error".to_string())?;
    f(&mut guard).map_err(|e| e.code().to_string())
}

fn decode(b64: &str) -> CmdResult<Vec<u8>> {
    // Length check before decoding, so a huge argument costs nothing.
    if b64.len() > store::MAX_BLOB_BYTES / 3 * 4 + 4 {
        return Err("blob_too_large".into());
    }
    URL_SAFE_NO_PAD.decode(b64).map_err(|_| "invalid_base64".to_string())
}

fn encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

#[tauri::command(async)]
fn local_key(state: tauri::State<'_, AppStore>) -> CmdResult<String> {
    #[cfg(windows)]
    {
        let secrets = keystore::windows::CredentialManager::new().map_err(|_| "key_store_unavailable".to_string())?;
        let mutex = state.0.as_ref().map_err(|code| code.clone())?;
        let mut guard = mutex.lock().map_err(|_| "storage_error".to_string())?;
        keystore::local_key(&mut guard, &secrets).map(|k| encode(&k)).map_err(|e| e.code().to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = state;
        Err("key_store_unavailable".into())
    }
}

/// Sent to every window after each append, the sender included (it already has the update,
/// and Yjs ignores it). Carries the ciphertext only.
const DOC_UPDATED: &str = "doc-updated";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DocUpdated {
    doc_id: String,
    id: i64,
    blob: String,
}

#[tauri::command(async)]
fn store_append(app: tauri::AppHandle, state: tauri::State<'_, AppStore>, doc_id: String, blob: String) -> CmdResult<i64> {
    let bytes = decode(&blob)?;
    with_store(&state, |s| {
        let id = s.append(&doc_id, &bytes)?;
        // Announced while the store is still locked, so windows hear of appends in id order.
        // A window that misses one still has it in the database at its next load.
        let _ = app.emit(DOC_UPDATED, DocUpdated { doc_id: doc_id.clone(), id, blob: encode(&bytes) });
        Ok(id)
    })
}

/// Opens `doc_id` in a new window ("note-N"; capabilities/default.json lets those windows
/// use the store too).
#[tauri::command(async)]
fn open_note_window(app: tauri::AppHandle, doc_id: String) -> CmdResult<()> {
    if !store::valid_doc_id(&doc_id) {
        return Err("invalid_doc_id".into());
    }
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
    let label = format!("note-{}", NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    app_window(&app, &label, &format!("index.html?doc={doc_id}"), (560.0, 600.0), (320.0, 240.0))
        .map(|_| ())
        .map_err(|_| "window_error".to_string())
}

/// Every app window: it may only show the app's own pages (see links.rs).
fn app_window<M: Manager<tauri::Wry>>(
    manager: &M,
    label: &str,
    path: &str,
    (width, height): (f64, f64),
    (min_width, min_height): (f64, f64),
) -> tauri::Result<tauri::WebviewWindow> {
    let dev = tauri::is_dev();
    tauri::WebviewWindowBuilder::new(manager, label, tauri::WebviewUrl::App(path.into()))
        .title("Ghi chú")
        .inner_size(width, height)
        .min_inner_size(min_width, min_height)
        .on_navigation(move |url| links::is_app_page(url, dev))
        .build()
}

/// Opens a link from a note in the browser or mail app; anything else is refused.
#[tauri::command(async)]
fn open_link(app: tauri::AppHandle, url: String) -> CmdResult<()> {
    let url = links::external_link(&url).ok_or_else(|| "link_not_allowed".to_string())?;
    app.opener().open_url(url.as_str(), None::<&str>).map_err(|_| "open_failed".to_string())
}

#[derive(Serialize)]
struct UpdateOut {
    id: i64,
    blob: String,
}

#[derive(Serialize)]
struct LoadOut {
    snapshot: Option<String>,
    updates: Vec<UpdateOut>,
}

#[tauri::command(async)]
fn store_load(state: tauri::State<'_, AppStore>, doc_id: String) -> CmdResult<LoadOut> {
    let doc = with_store(&state, |s| s.load(&doc_id))?;
    Ok(LoadOut {
        snapshot: doc.snapshot.as_deref().map(encode),
        updates: doc.updates.iter().map(|u| UpdateOut { id: u.id, blob: encode(&u.blob) }).collect(),
    })
}

#[tauri::command(async)]
fn store_compact(state: tauri::State<'_, AppStore>, doc_id: String, blob: String, upto_id: i64) -> CmdResult<()> {
    let blob = decode(&blob)?;
    with_store(&state, |s| s.compact(&doc_id, &blob, upto_id))
}

#[tauri::command(async)]
fn store_purge(state: tauri::State<'_, AppStore>, doc_id: String) -> CmdResult<()> {
    with_store(&state, |s| s.purge(&doc_id))
}

#[tauri::command(async)]
fn key_check_get(state: tauri::State<'_, AppStore>) -> CmdResult<Option<String>> {
    with_store(&state, |s| s.key_check()).map(|v| v.as_deref().map(encode))
}

#[tauri::command(async)]
fn key_check_set(state: tauri::State<'_, AppStore>, blob: String) -> CmdResult<()> {
    let blob = decode(&blob)?;
    with_store(&state, |s| s.set_key_check(&blob))
}

fn open_store(app: &tauri::App) -> Result<Store, String> {
    // Local, not Roaming: the key stays on this machine (Credential Manager "Local"), so the
    // database must too, or a roaming profile would carry notes to a machine without the key.
    let dir = app.path().app_local_data_dir().map_err(|_| "storage_error".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|_| "storage_error".to_string())?;
    Store::open(&dir.join("ghichu.db")).map_err(|e| e.code().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Only `open_link` opens anything: no script injected into pages, no JS permission.
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .setup(|app| {
            let opened = open_store(app).map(Mutex::new);
            app.manage(AppStore(opened));
            app_window(app, "main", "index.html", (1100.0, 700.0), (420.0, 320.0))?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            local_key,
            store_append,
            store_load,
            store_compact,
            store_purge,
            key_check_get,
            key_check_set,
            open_note_window,
            open_link
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

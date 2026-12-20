mod keystore;
mod store;

use std::sync::Mutex;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::Serialize;
use tauri::Manager;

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

#[tauri::command(async)]
fn store_append(state: tauri::State<'_, AppStore>, doc_id: String, blob: String) -> CmdResult<i64> {
    let blob = decode(&blob)?;
    with_store(&state, |s| s.append(&doc_id, &blob))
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
        .setup(|app| {
            let opened = open_store(app).map(Mutex::new);
            app.manage(AppStore(opened));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            local_key,
            store_append,
            store_load,
            store_compact,
            key_check_get,
            key_check_set
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

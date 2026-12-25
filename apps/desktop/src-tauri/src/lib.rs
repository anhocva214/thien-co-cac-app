mod export;
mod keystore;
mod links;
#[cfg(desktop)]
mod shell;
mod store;

use std::path::PathBuf;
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
    let secrets = keystore::os::OsSecret::local_key().map_err(|_| "key_store_unavailable".to_string())?;
    let mutex = state.0.as_ref().map_err(|code| code.clone())?;
    let mut guard = mutex.lock().map_err(|_| "storage_error".to_string())?;
    keystore::local_key(&mut guard, &secrets).map(|k| encode(&k)).map_err(|e| e.code().to_string())
}

/// The signed-in session (account keys, device key, token) as the page wrote it. Only the main
/// window signs in and syncs, so only it may ask.
#[tauri::command(async)]
fn session_get(window: tauri::WebviewWindow) -> CmdResult<Option<String>> {
    session(&window, |s| match keystore::SecretStore::get(s)? {
        Some(bytes) => String::from_utf8(bytes).map(Some).map_err(|e| e.to_string()),
        None => Ok(None),
    })
}

#[tauri::command(async)]
fn session_set(window: tauri::WebviewWindow, value: String) -> CmdResult<()> {
    if value.len() > keystore::MAX_SESSION_BYTES {
        return Err("session_too_large".into());
    }
    session(&window, |s| keystore::SecretStore::set(s, value.as_bytes()))
}

#[tauri::command(async)]
fn session_clear(window: tauri::WebviewWindow) -> CmdResult<()> {
    session(&window, |s| s.clear())
}

fn session<T>(window: &tauri::WebviewWindow, f: impl FnOnce(&keystore::os::OsSecret) -> Result<T, String>) -> CmdResult<T> {
    if window.label() != "main" {
        return Err("forbidden".into());
    }
    keystore::os::OsSecret::session().and_then(|s| f(&s)).map_err(|_| "key_store_unavailable".to_string())
}

/// This machine's name, to tell the account's devices apart.
#[tauri::command]
fn device_name() -> Option<String> {
    let (system, name) = if cfg!(windows) {
        ("Windows", std::env::var("COMPUTERNAME").ok()?)
    } else if cfg!(target_os = "android") {
        // The page cannot tell: newer WebViews hide the model from it.
        let out = std::process::Command::new("getprop").arg("ro.product.model").output().ok()?;
        ("Android", String::from_utf8(out.stdout).ok()?)
    } else {
        return None;
    };
    let name = name.trim();
    if name.is_empty() { None } else { Some(format!("{system} ({name})")) }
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
/// use the store too). `floating` ("Ghim nổi"): a small window that stays on top of others.
/// A phone has one window only.
#[cfg(not(desktop))]
#[tauri::command(async)]
fn open_note_window() -> CmdResult<()> {
    Err("unsupported".into())
}

#[cfg(desktop)]
#[tauri::command(async)]
fn open_note_window(app: tauri::AppHandle, doc_id: String, floating: Option<bool>) -> CmdResult<()> {
    if !store::valid_doc_id(&doc_id) {
        return Err("invalid_doc_id".into());
    }
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
    let label = format!("note-{}", NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let built = if floating == Some(true) {
        app_window(&app, &label, &format!("index.html?doc={doc_id}"), (340.0, 380.0), (220.0, 160.0))
            .title("Ghi chú nổi")
            .always_on_top(true)
            .build()
    } else {
        app_window(&app, &label, &format!("index.html?doc={doc_id}"), (560.0, 600.0), (320.0, 240.0)).build()
    };
    built.map(|_| ()).map_err(|_| "window_error".to_string())
}

/// A desktop build for development, however it was started. It is another app to the system:
/// its own notes, key, session and startup entry, so trying things out never touches the notes
/// of the installed app. Android keeps one identity: there the package name decides.
pub(crate) const DEV: bool = cfg!(desktop) && (cfg!(debug_assertions) || tauri::is_dev());

/// Names the data folder and the entries in the key store. The installed app's must never change:
/// it finds its notes and keys by it.
pub(crate) const IDENTIFIER: &str = if DEV { "com.ghichu.desktop.dev" } else { "com.ghichu.desktop" };

/// The main window's title.
pub(crate) const APP_NAME: &str = if DEV { "Thiên Cơ Các (Dev)" } else { "Thiên Cơ Các" };

fn context() -> tauri::Context<tauri::Wry> {
    let mut context = tauri::generate_context!();
    if DEV {
        context.config_mut().identifier = IDENTIFIER.into();
        context.package_info_mut().name = APP_NAME.into();
    }
    context
}

/// Every app window: it may only show the app's own pages (see links.rs).
fn app_window<'a, M: Manager<tauri::Wry>>(
    manager: &'a M,
    label: &str,
    path: &str,
    (width, height): (f64, f64),
    (min_width, min_height): (f64, f64),
) -> tauri::WebviewWindowBuilder<'a, tauri::Wry, M> {
    let dev = tauri::is_dev();
    tauri::WebviewWindowBuilder::new(manager, label, tauri::WebviewUrl::App(path.into()))
        .title("Ghi chú")
        .inner_size(width, height)
        .min_inner_size(min_width, min_height)
        .on_navigation(move |url| links::is_app_page(url, dev))
}

/// Whether Ctrl+Alt+N is the app's (false: another app holds it; the tray still has it).
#[tauri::command]
fn shortcut_status(app: tauri::AppHandle) -> bool {
    #[cfg(desktop)]
    return app.state::<shell::Shell>().shortcut_ok;
    #[cfg(not(desktop))]
    {
        let _ = app;
        false
    }
}

#[tauri::command(async)]
fn autostart_get(app: tauri::AppHandle) -> bool {
    #[cfg(desktop)]
    return shell::autostart_enabled(&app);
    #[cfg(not(desktop))]
    {
        let _ = app;
        false
    }
}

/// Turns starting with Windows on or off; returns what it is now.
#[tauri::command(async)]
fn autostart_set(app: tauri::AppHandle, on: bool) -> bool {
    #[cfg(desktop)]
    return shell::set_autostart(&app, on);
    #[cfg(not(desktop))]
    {
        let _ = (app, on);
        false
    }
}

/// The chosen look: "system", "light" or "dark".
#[tauri::command(async)]
fn theme_get(app: tauri::AppHandle) -> &'static str {
    #[cfg(desktop)]
    return shell::theme(&app);
    #[cfg(not(desktop))]
    {
        let _ = app;
        "system"
    }
}

/// Changes the look of the whole app; returns what it is now.
#[tauri::command(async)]
fn theme_set(app: tauri::AppHandle, theme: String) -> CmdResult<&'static str> {
    #[cfg(desktop)]
    return shell::set_theme(&app, &theme);
    #[cfg(not(desktop))]
    {
        let _ = (app, theme);
        Err("unsupported".into())
    }
}

/// "Thoát": every window writes what it holds and answers with `quit_answer`.
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    #[cfg(desktop)]
    shell::quit(&app);
    #[cfg(not(desktop))]
    let _ = app;
}

/// A window's answer to "Thoát" `round`: `done` (all written, or the user let the edits go),
/// or not (it asks the user first). Returns whether that quit is still going on.
#[tauri::command]
fn quit_answer(window: tauri::WebviewWindow, round: u64, done: bool) -> bool {
    #[cfg(desktop)]
    return shell::quit_answer(window.app_handle(), round, window.label(), done);
    #[cfg(not(desktop))]
    {
        let _ = (window, round, done);
        false
    }
}

/// "Ở lại": the quit is off, every window stays.
#[tauri::command]
fn quit_stay(app: tauri::AppHandle) {
    #[cfg(desktop)]
    shell::quit_stay(&app);
    #[cfg(not(desktop))]
    let _ = app;
}

/// The folder picked for the next export, and the one the last export made.
#[derive(Default)]
struct ExportState {
    picked: Mutex<Option<PathBuf>>,
    written: Mutex<Option<PathBuf>>,
}

/// Asks where to export; false if the user cancelled. The folder stays here: the page never
/// names a path.
#[tauri::command(async)]
fn export_pick_folder(window: tauri::WebviewWindow, state: tauri::State<'_, ExportState>) -> CmdResult<bool> {
    #[cfg(desktop)]
    {
        use tauri_plugin_dialog::DialogExt;
        let picked = window.dialog().file().set_title("Chọn nơi lưu bản xuất ghi chú").set_parent(&window).blocking_pick_folder();
        let path = match picked {
            Some(p) => p.into_path().map_err(|_| "export_failed".to_string())?,
            None => return Ok(false),
        };
        *state.picked.lock().map_err(|_| "export_failed".to_string())? = Some(path);
        Ok(true)
    }
    #[cfg(not(desktop))]
    {
        let _ = (window, state);
        Err("unsupported".into())
    }
}

#[derive(Serialize)]
struct ExportOut {
    dir: String,
    count: usize,
}

/// Writes the notes into a new folder inside the one just picked (once per pick).
#[tauri::command(async)]
fn export_write(state: tauri::State<'_, ExportState>, folder: String, files: Vec<export::ExportFile>) -> CmdResult<ExportOut> {
    let base = state.picked.lock().map_err(|_| "export_failed".to_string())?.take().ok_or_else(|| "no_folder".to_string())?;
    let dir = export::write(&base, &folder, &files).map_err(|e| e.code().to_string())?;
    *state.written.lock().map_err(|_| "export_failed".to_string())? = Some(dir.clone());
    Ok(ExportOut { dir: dir.display().to_string(), count: files.len() })
}

/// Shows the folder the last export made in Explorer.
#[tauri::command(async)]
fn export_reveal(app: tauri::AppHandle, state: tauri::State<'_, ExportState>) -> CmdResult<()> {
    let dir = state.written.lock().map_err(|_| "export_failed".to_string())?.clone().ok_or_else(|| "no_folder".to_string())?;
    app.opener().open_path(dir.display().to_string(), None::<&str>).map_err(|_| "open_failed".to_string())
}

/// Saves the 24 recovery words where the user says; false if the user cancelled.
#[tauri::command(async)]
fn words_save(window: tauri::WebviewWindow, words: String) -> CmdResult<bool> {
    if window.label() != "main" {
        return Err("forbidden".into());
    }
    let text = export::words_file(&words).ok_or_else(|| "bad_words".to_string())?;
    #[cfg(desktop)]
    {
        use tauri_plugin_dialog::DialogExt;
        let picked = window
            .dialog()
            .file()
            .set_title("Lưu 24 từ khôi phục")
            .set_file_name("Thiên Cơ Các - 24 từ khôi phục.txt")
            .add_filter("Tệp văn bản", &["txt"])
            .set_parent(&window)
            .blocking_save_file();
        let Some(path) = picked else { return Ok(false) };
        let path = path.into_path().map_err(|_| "save_failed".to_string())?;
        std::fs::write(path, text).map_err(|_| "save_failed".to_string())?;
        Ok(true)
    }
    #[cfg(not(desktop))]
    {
        let _ = text;
        Err("unsupported".into())
    }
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
    let builder = tauri::Builder::default();
    // Plugins below are used from Rust only: none is granted to the pages.
    #[cfg(desktop)]
    let builder = builder
        // First, so a second copy hands over to this one before doing anything else.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| shell::show_main(app)))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| shell::on_shortcut(app, shortcut, event.state))
                .build(),
        )
        .plugin(tauri_plugin_autostart::Builder::new().arg(shell::HIDDEN_ARG).build())
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Destroyed => shell::window_gone(window.app_handle(), window.label()),
            tauri::WindowEvent::ThemeChanged(_) => shell::refresh_tray_icon(window.app_handle()),
            _ => {}
        });
    builder
        // Only `open_link` opens anything: no script injected into pages, no JS permission.
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .setup(|app| {
            let opened = open_store(app).map(Mutex::new);
            app.manage(AppStore(opened));
            app.manage(ExportState::default());
            #[cfg(desktop)]
            {
                shell::prepare(app);
                let hidden = std::env::args().any(|a| a == shell::HIDDEN_ARG);
                // A hidden window must not take the keyboard from the app the user is in.
                app_window(app, shell::MAIN, "index.html", (1100.0, 700.0), (420.0, 320.0))
                    .title(APP_NAME)
                    .visible(!hidden)
                    .focused(!hidden)
                    .build()?;
                app_window(app, shell::QUICK, "index.html?quick=1", (460.0, 320.0), (320.0, 200.0))
                    .title("Ghi chú nhanh")
                    .visible(false)
                    .focused(false)
                    .skip_taskbar(true)
                    .always_on_top(true)
                    .build()?;
                shell::setup(app)?;
            }
            #[cfg(not(desktop))]
            app_window(app, "main", "index.html", (1100.0, 700.0), (420.0, 320.0)).title(APP_NAME).build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            local_key,
            session_get,
            session_set,
            session_clear,
            device_name,
            store_append,
            store_load,
            store_compact,
            store_purge,
            key_check_get,
            key_check_set,
            open_note_window,
            open_link,
            shortcut_status,
            autostart_get,
            autostart_set,
            theme_get,
            theme_set,
            quit_app,
            quit_answer,
            quit_stay,
            export_pick_folder,
            export_write,
            export_reveal,
            words_save
        ])
        .run(context())
        .expect("error while running tauri application");
}

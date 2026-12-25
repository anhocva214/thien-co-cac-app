//! The app living in the tray (desktop only): the tray icon and its menu, Ctrl+Alt+N for a
//! quick note from any app, one running copy, starting with Windows, and quitting for good.
//!
//! - The quick-note window is made hidden at start and only shown on Ctrl+Alt+N, so the
//!   keyboard is in it at once. Closing it, or Esc, hides it again (App.tsx).
//! - Closing the main window hides it (App.tsx); the app quits only from "Thoát": every
//!   window is told, writes what it holds and answers; the app ends once all are done
//!   (`Quitting`). Edits that cannot be written: that window asks, and "Ở lại" keeps it all.

use std::collections::HashSet;
use std::sync::Mutex;

use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

pub const MAIN: &str = "main";
pub const QUICK: &str = "quick";
const TRAY: &str = "main";
/// Given by Windows' autostart: start in the tray, main window hidden.
pub const HIDDEN_ARG: &str = "--minimized";
/// To the quick-note window as it is shown: `true` for a new note, `false` when it was open.
const QUICK_NOTE: &str = "quick-note";
/// To every window from "Thoát": write what you hold, then go.
const QUIT: &str = "app-quit";
/// Written once autostart was first turned on by the app, so turning it off sticks.
const AUTOSTART_SET: &str = "autostart-default-set";
/// Holds the name of the chosen look (see THEMES).
const THEME: &str = "theme";

/// To every window when one chose "Ở lại": the quit is off, put the question away.
const QUIT_OFF: &str = "app-quit-off";
/// A window that has not answered by then (hung, or still loading) does not hold the quit.
const QUIT_WAIT: std::time::Duration = std::time::Duration::from_secs(8);

/// What the app does next while quitting.
#[derive(Debug, PartialEq, Eq)]
pub enum Next {
    Wait,
    Exit,
    /// A window asked the user, and is done now: every window writes once more (what was
    /// typed meanwhile elsewhere too), in a new round, before the app goes.
    Again,
    /// No such quit going on (the user stayed, or the answer is from an earlier round).
    Off,
}

/// One "Thoát" (a round): the windows not yet done. A window with edits it cannot write asks
/// the user. The app ends once every window is done and none is asking; a window that never
/// answers is let go after QUIT_WAIT; "Ở lại" ends the round, every window kept.
#[derive(Default)]
pub struct Quitting {
    round: u64,
    pending: Option<Round>,
}

struct Round {
    /// Windows that have not said they are done.
    waiting: HashSet<String>,
    /// The windows asking the user.
    asking: HashSet<String>,
    /// Some window asked the user in this round.
    asked: bool,
}

impl Quitting {
    /// Starts a quit (a new round) over the windows open now; returns its number.
    pub fn start(&mut self, windows: impl IntoIterator<Item = String>) -> (u64, Next) {
        self.round += 1;
        let waiting: HashSet<String> = windows.into_iter().collect();
        if waiting.is_empty() {
            self.pending = None;
            return (self.round, Next::Exit);
        }
        self.pending = Some(Round { waiting, asking: HashSet::new(), asked: false });
        (self.round, Next::Wait)
    }

    /// A window's answer in `round`: `done` (nothing left to write, or the user let it go), or
    /// not (it asks the user).
    pub fn answer(&mut self, round: u64, window: &str, done: bool) -> Next {
        if round != self.round {
            return Next::Off;
        }
        let Some(r) = self.pending.as_mut() else { return Next::Off };
        if !done {
            // Even a window opened after the quit began: while it asks, nothing goes.
            r.asking.insert(window.to_string());
            r.asked = true;
            return Next::Wait;
        }
        r.waiting.remove(window);
        r.asking.remove(window);
        self.settle()
    }

    /// A window closed while the app was quitting.
    pub fn gone(&mut self, window: &str) -> Next {
        let Some(r) = self.pending.as_mut() else { return Next::Off };
        r.waiting.remove(window);
        r.asking.remove(window);
        self.settle()
    }

    /// The user chose to stay: no quit any more. Returns whether one was going on.
    pub fn stay(&mut self) -> bool {
        self.pending.take().is_some()
    }

    /// The wait for `round` is over: windows that never answered are let go.
    pub fn timed_out(&mut self, round: u64) -> Next {
        if round != self.round {
            return Next::Wait;
        }
        let Some(r) = self.pending.as_mut() else { return Next::Wait };
        r.waiting.retain(|w| r.asking.contains(w));
        self.settle()
    }

    fn settle(&mut self) -> Next {
        let Some(r) = &self.pending else { return Next::Off };
        if !r.waiting.is_empty() || !r.asking.is_empty() {
            return Next::Wait;
        }
        let asked = r.asked;
        self.pending = None;
        if asked { Next::Again } else { Next::Exit }
    }
}

pub fn quick_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyN)
}

pub struct Shell {
    /// Ctrl+Alt+N was registered (false: another app holds it).
    pub shortcut_ok: bool,
    autostart_item: Mutex<Option<CheckMenuItem<Wry>>>,
    quitting: Mutex<Quitting>,
}

fn reveal(window: &tauri::WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

pub fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(MAIN) {
        reveal(&w);
    }
}

pub fn show_quick(app: &AppHandle) {
    let Some(w) = app.get_webview_window(QUICK) else { return };
    let was_open = w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false);
    if !was_open {
        let _ = w.center();
    }
    reveal(&w);
    let _ = w.emit_to(QUICK, QUICK_NOTE, !was_open);
}

/// Kept short: the lock is let go before the app is told to exit (that closes windows,
/// which come back here through `window_gone`).
fn quitting<R>(app: &AppHandle, f: impl FnOnce(&mut Quitting) -> R) -> Option<R> {
    let shell = app.try_state::<Shell>()?;
    let mut q = shell.inner().quitting.lock().unwrap_or_else(|e| e.into_inner());
    Some(f(&mut q))
}

fn go(app: &AppHandle, next: Next) {
    go_without(app, next, None)
}

/// `closing`: a window on its way out, not to be waited for in a new round.
fn go_without(app: &AppHandle, next: Next, closing: Option<&str>) {
    match next {
        Next::Exit => app.exit(0),
        Next::Again => start_quit(app, closing),
        Next::Wait | Next::Off => {}
    }
}

/// "Thoát": every window writes what it holds and answers (quit_answer) with the round's
/// number; the app ends once all are done (`Quitting`).
pub fn quit(app: &AppHandle) {
    start_quit(app, None)
}

fn start_quit(app: &AppHandle, closing: Option<&str>) {
    let windows = app.webview_windows().into_keys().filter(|l| Some(l.as_str()) != closing);
    let Some((round, next)) = quitting(app, |q| q.start(windows)) else { return };
    if next != Next::Wait {
        return go(app, next);
    }
    let _ = app.emit(QUIT, round);
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(QUIT_WAIT);
        let next = quitting(&app, |q| q.timed_out(round));
        go(&app, next.unwrap_or(Next::Off));
    });
}

/// Returns whether that quit is still going on (false: the user stayed meanwhile).
pub fn quit_answer(app: &AppHandle, round: u64, window: &str, done: bool) -> bool {
    let next = quitting(app, |q| q.answer(round, window, done)).unwrap_or(Next::Off);
    let on = next != Next::Off;
    go(app, next);
    on
}

/// "Ở lại" in one window: the quit is off for all of them.
pub fn quit_stay(app: &AppHandle) {
    if quitting(app, |q| q.stay()) == Some(true) {
        let _ = app.emit(QUIT_OFF, ());
    }
}

pub fn window_gone(app: &AppHandle, window: &str) {
    let next = quitting(app, |q| q.gone(window));
    go_without(app, next.unwrap_or(Next::Off), Some(window));
}

pub fn autostart_enabled(app: &AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

/// Turns starting with Windows on or off; returns what it is now.
pub fn set_autostart(app: &AppHandle, on: bool) -> bool {
    let manager = app.autolaunch();
    let _ = if on { manager.enable() } else { manager.disable() };
    let now = autostart_enabled(app);
    if let Some(item) = app.state::<Shell>().autostart_item.lock().ok().and_then(|g| g.clone()) {
        let _ = item.set_checked(now);
    }
    now
}

/// Starting with Windows is on by default (the user's choice): turned on once, at the first
/// start of an installed copy. A dev build never touches it: it would register its own path.
fn default_autostart(app: &AppHandle) {
    if crate::DEV {
        return;
    }
    let Ok(dir) = app.path().app_local_data_dir() else { return };
    let marker = dir.join(AUTOSTART_SET);
    if marker.exists() {
        return;
    }
    if app.autolaunch().enable().is_ok() {
        let _ = std::fs::write(marker, b"1");
    }
}

/// The looks to choose from in "Cài đặt". The first follows Windows, and is what no choice means.
const THEMES: [(&str, Option<tauri::Theme>); 3] =
    [("system", None), ("light", Some(tauri::Theme::Light)), ("dark", Some(tauri::Theme::Dark))];

fn theme_named(name: &str) -> Option<(&'static str, Option<tauri::Theme>)> {
    THEMES.into_iter().find(|(n, _)| *n == name)
}

fn chosen_theme(app: &AppHandle) -> (&'static str, Option<tauri::Theme>) {
    let kept = app.path().app_local_data_dir().ok().and_then(|dir| std::fs::read_to_string(dir.join(THEME)).ok());
    kept.and_then(|name| theme_named(name.trim())).unwrap_or(THEMES[0])
}

pub fn theme(app: &AppHandle) -> &'static str {
    chosen_theme(app).0
}

/// Keeps the choice and shows it at once in every window, the ones opened later included.
pub fn set_theme(app: &AppHandle, name: &str) -> Result<&'static str, String> {
    let (name, theme) = theme_named(name).ok_or_else(|| "bad_theme".to_string())?;
    let dir = app.path().app_local_data_dir().map_err(|_| "storage_error".to_string())?;
    std::fs::write(dir.join(THEME), name).map_err(|_| "storage_error".to_string())?;
    app.set_theme(theme);
    Ok(name)
}

/// Takes Ctrl+Alt+N and sets up what the commands in this file read. Must run before any window
/// exists: building one window lets the page of another run, and a page that asks for this
/// state before it is there takes the whole app down.
pub fn prepare(app: &tauri::App) {
    // Before the first window, or it would show in the other colours for a moment.
    app.set_theme(chosen_theme(app.handle()).1);
    let shortcut_ok = app.global_shortcut().register(quick_shortcut()).is_ok();
    app.manage(Shell { shortcut_ok, autostart_item: Mutex::new(None), quitting: Mutex::default() });
}

/// The brush, dark for a light taskbar and white for a dark one, as large as the taskbar shows it.
fn tray_icon(light_taskbar: bool, scale: f64) -> Image<'static> {
    let at = |small, middle, large| match scale {
        s if s <= 1.0 => small,
        s if s <= 1.5 => middle,
        _ => large,
    };
    if light_taskbar {
        at(
            tauri::include_image!("icons/tray/tray-light-16.png"),
            tauri::include_image!("icons/tray/tray-light-24.png"),
            tauri::include_image!("icons/tray/tray-light-32.png"),
        )
    } else {
        at(
            tauri::include_image!("icons/tray/tray-dark-16.png"),
            tauri::include_image!("icons/tray/tray-dark-24.png"),
            tauri::include_image!("icons/tray/tray-dark-32.png"),
        )
    }
}

/// The taskbar has a colour setting of its own, apart from the one for apps. Dark unless it says
/// light, as Windows itself takes it.
fn light_taskbar() -> bool {
    #[cfg(windows)]
    {
        windows_registry::CURRENT_USER
            .open(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
            .and_then(|key| key.get_u32("SystemUsesLightTheme"))
            .is_ok_and(|on| on != 0)
    }
    #[cfg(not(windows))]
    false
}

fn current_tray_icon(app: &AppHandle) -> Image<'static> {
    let scale = app.primary_monitor().ok().flatten().map_or(1.0, |m| m.scale_factor());
    tray_icon(light_taskbar(), scale)
}

/// Windows says when the colour of apps changes, not that of the taskbar: this also runs each
/// time the pointer reaches the tray icon.
pub fn refresh_tray_icon(app: &AppHandle) {
    if let Some(tray) = app.tray_by_id(TRAY) {
        let _ = tray.set_icon(Some(current_tray_icon(app)));
    }
}

/// The tray and starting with Windows.
pub fn setup(app: &tauri::App) -> tauri::Result<()> {
    let handle = app.handle().clone();
    let shortcut_ok = app.state::<Shell>().shortcut_ok;
    default_autostart(&handle);

    let quick_label = if shortcut_ok {
        "Ghi chú nhanh (Ctrl+Alt+N)".to_string()
    } else {
        "Ghi chú nhanh (Ctrl+Alt+N đang bị app khác dùng)".to_string()
    };
    let open = MenuItem::with_id(app, "open", "Mở Thiên Cơ Các", true, None::<&str>)?;
    let quick = MenuItem::with_id(app, "quick", quick_label, true, None::<&str>)?;
    let autostart =
        CheckMenuItem::with_id(app, "autostart", "Khởi động cùng Windows", true, autostart_enabled(&handle), None::<&str>)?;
    let exit = MenuItem::with_id(app, "quit", "Thoát", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quick, &autostart, &PredefinedMenuItem::separator(app)?, &exit])?;
    if let Ok(mut slot) = app.state::<Shell>().autostart_item.lock() {
        *slot = Some(autostart.clone());
    }

    let name = crate::APP_NAME;
    let tooltip = if shortcut_ok { name.to_string() } else { format!("{name}: Ctrl+Alt+N đang bị app khác dùng") };
    TrayIconBuilder::with_id(TRAY)
        .icon(current_tray_icon(&handle))
        .tooltip(tooltip)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main(app),
            "quick" => show_quick(app),
            "autostart" => {
                let on = !autostart_enabled(app);
                set_autostart(app, on);
            }
            "quit" => quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } => {
                show_main(tray.app_handle());
            }
            TrayIconEvent::Enter { .. } => refresh_tray_icon(tray.app_handle()),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

/// Ctrl+Alt+N, pressed anywhere.
pub fn on_shortcut(app: &AppHandle, shortcut: &Shortcut, state: ShortcutState) {
    if state == ShortcutState::Pressed && *shortcut == quick_shortcut() {
        show_quick(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn windows(labels: &[&str]) -> Vec<String> {
        labels.iter().map(|l| l.to_string()).collect()
    }

    #[test]
    fn quits_once_every_window_has_written_what_it_holds() {
        let mut q = Quitting::default();
        let (r, next) = q.start(windows(&["main", "quick", "note-1"]));
        assert_eq!(next, Next::Wait);
        assert_eq!(q.answer(r, "quick", true), Next::Wait);
        assert_eq!(q.answer(r, "main", true), Next::Wait);
        assert_eq!(q.answer(r, "note-1", true), Next::Exit);
    }

    #[test]
    fn quits_at_once_with_no_window() {
        assert_eq!(Quitting::default().start(windows(&[])).1, Next::Exit);
    }

    #[test]
    fn after_asking_the_user_every_window_writes_once_more_before_the_app_goes() {
        let mut q = Quitting::default();
        let (r, _) = q.start(windows(&["main", "quick"]));
        assert_eq!(q.answer(r, "quick", true), Next::Wait);
        assert_eq!(q.answer(r, "main", false), Next::Wait);
        assert_eq!(q.timed_out(r), Next::Wait, "never ends while the user is asked");
        assert_eq!(q.answer(r, "main", true), Next::Again);
        let (r2, _) = q.start(windows(&["main", "quick"]));
        assert_eq!(q.answer(r2, "main", true), Next::Wait);
        assert_eq!(q.answer(r2, "quick", true), Next::Exit);
    }

    #[test]
    fn staying_keeps_every_window_and_ends_the_quit() {
        let mut q = Quitting::default();
        let (r, _) = q.start(windows(&["main", "quick"]));
        assert_eq!(q.answer(r, "quick", true), Next::Wait);
        assert_eq!(q.answer(r, "main", false), Next::Wait);
        assert!(q.stay());
        assert!(!q.stay());
        assert_eq!(q.answer(r, "main", false), Next::Off, "a late question knows the quit is off");
        assert_eq!(q.answer(r, "main", true), Next::Off);
        assert_eq!(q.timed_out(r), Next::Wait);
    }

    #[test]
    fn a_window_that_never_answers_does_not_hold_the_quit() {
        let mut q = Quitting::default();
        let (r, _) = q.start(windows(&["main", "quick"]));
        assert_eq!(q.answer(r, "main", true), Next::Wait);
        assert_eq!(q.timed_out(r), Next::Exit);
    }

    #[test]
    fn a_silent_window_does_not_hold_the_quit_after_the_user_was_asked_either() {
        let mut q = Quitting::default();
        let (r, _) = q.start(windows(&["main", "note-1"]));
        assert_eq!(q.answer(r, "main", false), Next::Wait);
        assert_eq!(q.timed_out(r), Next::Wait);
        assert_eq!(q.answer(r, "main", true), Next::Again, "note-1 never answered");
    }

    #[test]
    fn an_earlier_round_neither_ends_nor_answers_a_later_one() {
        let mut q = Quitting::default();
        let (first, _) = q.start(windows(&["main"]));
        q.stay();
        let (second, _) = q.start(windows(&["main", "quick"]));
        assert_ne!(first, second);
        assert_eq!(q.timed_out(first), Next::Wait);
        assert_eq!(q.answer(first, "main", true), Next::Off);
        assert_eq!(q.answer(first, "quick", true), Next::Off);
        assert_eq!(q.timed_out(second), Next::Exit);
    }

    #[test]
    fn a_window_closed_while_quitting_counts_as_done() {
        let mut q = Quitting::default();
        let (r, _) = q.start(windows(&["main", "note-1"]));
        assert_eq!(q.answer(r, "main", true), Next::Wait);
        assert_eq!(q.gone("note-1"), Next::Exit);
        assert_eq!(Quitting::default().gone("main"), Next::Off, "a window closed with no quit going on");
    }

    #[test]
    fn a_window_opened_meanwhile_that_asks_holds_the_quit_too() {
        let mut q = Quitting::default();
        let (r, _) = q.start(windows(&["main"]));
        assert_eq!(q.answer(r, "note-2", false), Next::Wait);
        assert_eq!(q.answer(r, "main", true), Next::Wait);
        assert_eq!(q.timed_out(r), Next::Wait);
        assert_eq!(q.answer(r, "note-2", true), Next::Again);
    }

    #[test]
    fn answers_with_no_quit_going_on_do_nothing() {
        let mut q = Quitting::default();
        assert_eq!(q.answer(0, "main", true), Next::Off);
        assert_eq!(q.timed_out(0), Next::Wait);
    }
}

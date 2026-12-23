/**
 * The main window: the note list on the left, the open note on the right. A window opened
 * with `?doc=<id>` ("Mở ở cửa sổ mới") shows that note only. What happens to notes opened,
 * left and closed, and to their list entries, is the Notebook's (packages/local-store).
 * Ctrl+K searches the notes, whose text the main window reads in the background (in memory).
 * "Xóa" moves a note to the trash at once, with "Hoàn tác"; the main window deletes notes
 * trashed 30 days ago for good.
 * The app lives in the tray (src-tauri/src/shell.rs): closing the main window hides it, and
 * the `?quick` window, hidden until Ctrl+Alt+N, takes a new note each time (Esc puts it
 * away). "Thoát" tells every window to write what it holds and go.
 * Signed in, the main window also runs the sync engine (account/useAccount.ts), hidden or not.
 * On a phone (platform.ts) the same page shows the list or the open note, one at a time.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { LocalDoc, SaveState } from "@ghichu/local-store/doc";
import { Notebook, worstSave, type Save } from "@ghichu/local-store/notebook";
import {
  addNote,
  allTags,
  deriveMeta,
  getNote,
  listNotes,
  listTrash,
  newNoteId,
  noteText,
  setPinned,
  trashDaysLeft,
  trashNote,
} from "@ghichu/local-store/notes";
import { NoteTexts } from "@ghichu/local-store/search";
import { tauriFeed } from "./local/backend";
import { codeOf, getStore } from "./local/store";
import { NoteEditor } from "./editor/NoteEditor";
import { NoteList } from "./notes/NoteList";
import { TrashList } from "./notes/TrashList";
import { Palette, type Command } from "./notes/Palette";
import { exportNotes, type Exported } from "./notes/exportNotes";
import { AccountDialog, RecoveryWords, SyncLine } from "./account/AccountDialog";
import { useAccount } from "./account/useAccount";
import { MOBILE } from "./platform";
import "./App.css";

const PARAMS = new URLSearchParams(window.location.search);
const PARAM_DOC = PARAMS.get("doc");
/** A window showing one note, opened from the main window. */
const NOTE_WINDOW = PARAM_DOC !== null;
/** The Ctrl+Alt+N window. */
const QUICK_WINDOW = PARAMS.has("quick");
/** One note, no list: a note window or the quick-note window. */
const SINGLE = NOTE_WINDOW || QUICK_WINDOW;
const LAST_NOTE = "ghichu.lastNote";
/** Set once the user was told, at the first close, that the app stays in the tray. */
const TRAY_HINT = "ghichu.trayHintShown";
/** How long a window waits for its writes before it hides for good or quits. */
const FLUSH_WAIT_MS = 2000;
const EXPORT_TOAST_MS = 15_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The one note of steps 2 and 3, before there was a list. */
const INBOX = "inbox";

const KEY_STORE = MOBILE ? "kho khóa của điện thoại" : "Windows Credential Manager";
const OPEN_ERRORS: Record<string, string> = {
  key_missing:
    `Không thấy khóa của máy này trong ${KEY_STORE}. Ghi chú trên máy vẫn còn nguyên, nhưng chưa đọc được.`,
  key_invalid: `Khóa trong ${KEY_STORE} không đúng định dạng. Ghi chú trên máy vẫn còn nguyên.`,
  wrong_key: "Khóa hiện có không mở được ghi chú trên máy này. Ghi chú vẫn còn nguyên, app không ghi gì thêm.",
  key_store_unavailable: `Không dùng được ${KEY_STORE}.`,
  corrupt: "Một phần dữ liệu ghi chú bị hỏng nên app không mở, để tránh mất thêm.",
  newer_schema: "Dữ liệu được tạo bởi bản app mới hơn. Hãy cập nhật app.",
};

const SAVED: Save = { state: "saved" };
/** How long "Hoàn tác" stays after a delete. */
const UNDO_MS = 8000;
/** The main window deletes expired trash this long after it starts, then this often. */
const PURGE_FIRST_MS = 10_000;
const PURGE_EVERY_MS = 6 * 3600 * 1000;
const SAVE_TEXT: Record<SaveState, string> = { saved: "Đã lưu", pending: "Đang lưu…", error: "Chưa lưu được" };

/** Changes each time the index changes (at most once a frame). */
function useIndexVersion(nb: Notebook | null) {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!nb) return;
    let frame = 0;
    const onUpdate = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        setVersion((v) => v + 1);
      });
    };
    nb.index.doc.on("update", onUpdate);
    return () => {
      nb.index.doc.off("update", onUpdate);
      cancelAnimationFrame(frame);
    };
  }, [nb]);
  return version;
}

/** A fresh editor each time a note is shown. */
let nextEditorKey = 1;

const focusEditor = () => document.querySelector<HTMLElement>(".ProseMirror")?.focus();
const isLatinLetter = (k: string) => /^[a-z]$/i.test(k);
/** Ctrl+<letter>, or Ctrl and that key when the layout does not type Latin letters. */
const isCtrlKey = (e: KeyboardEvent, letter: "n" | "k") =>
  (e.ctrlKey || e.metaKey) &&
  !e.altKey &&
  !e.shiftKey &&
  (e.key.toLowerCase() === letter || (!isLatinLetter(e.key) && e.code === `Key${letter.toUpperCase()}`));

export default function App() {
  const [nb, setNb] = useState<Notebook | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(PARAM_DOC);
  const [note, setNote] = useState<{ doc: LocalDoc; key: number } | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [noteSave, setNoteSave] = useState<Save>(SAVED);
  const [indexSave, setIndexSave] = useState<Save>(SAVED);
  const [leftSave, setLeftSave] = useState<Save>(SAVED);
  const [askClose, setAskClose] = useState(false);
  const [tag, setTag] = useState<string | null>(null);
  const [texts, setTexts] = useState<NoteTexts | null>(null);
  const [palette, setPalette] = useState(false);
  const [view, setView] = useState<"notes" | "trash">("notes");
  const [undo, setUndo] = useState<{ id: string; title: string } | null>(null);
  const [trayHint, setTrayHint] = useState(false);
  const [shortcutOk, setShortcutOk] = useState(true);
  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [onTop, setOnTop] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState<(Exported & { error?: undefined }) | { error: string } | null>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const account = useAccount(SINGLE ? null : nb);
  const version = useIndexVersion(nb);
  // `version` stands for a change inside the index doc, which React cannot see.
  const entries = useMemo(() => (nb ? listNotes(nb.index.doc) : []), [nb, version]);
  const trash = useMemo(() => (nb ? listTrash(nb.index.doc) : []), [nb, version]);
  /** The selected note's entry, in the trash or not. */
  const selectedEntry = useMemo(() => (nb && selected ? getNote(nb.index.doc, selected) : null), [nb, selected, version]);
  // Deleted for good while shown here (a note window): treated as in the trash, read-only.
  const purged = useMemo(() => !!(nb && selected && nb.isPurged(selected)), [nb, selected, version]);
  const inTrash = selectedEntry?.deletedAt !== undefined || purged;
  // A note switched away from that could not be saved yet still shows here.
  const save = worstSave(worstSave(noteSave, indexSave), leftSave);

  /** The open note, for handlers registered once. */
  const noteRef = useRef<LocalDoc | null>(null);
  /** The notebook, for handlers registered once. */
  const nbRef = useRef<Notebook | null>(null);
  nbRef.current = nb;
  /** Ctrl+Alt+N pressed before the notebook was open. */
  const quickPending = useRef(false);
  /** Counts quick notes asked for, so an Esc still writing does not hide a newer one. */
  const quickSeq = useRef(0);
  const inTrashRef = useRef(false);
  /** The "Thoát" round this window holds while it asks about edits it cannot write. */
  const quitting = useRef<number | null>(null);
  /** The user let this window's edits go on "Thoát": it does not ask again as the app ends. */
  const letGo = useRef(false);
  /** Where the keyboard was before Ctrl+K, to go back to when the search closes. */
  const beforePalette = useRef<HTMLElement | null>(null);

  // The store and the list.
  useEffect(() => {
    let cancelled = false;
    let opened: Notebook | null = null;
    (async () => {
      const store = await getStore();
      const n = await Notebook.open(store, tauriFeed, { onIndexState: setIndexSave, onLeftState: setLeftSave });
      if (!SINGLE) await n.adoptLegacy(INBOX);
      if (cancelled) return void n.close();
      opened = n;
      // A phone starts at the list.
      if (!SINGLE && !MOBILE) {
        const list = listNotes(n.index.doc);
        const last = localStorage.getItem(LAST_NOTE);
        setSelected(list.some((e) => e.id === last) ? last : (list[0]?.id ?? null));
      }
      setNb(n);
    })().catch((e: unknown) => {
      if (!cancelled) setOpenError(codeOf(e));
    });
    return () => {
      cancelled = true;
      if (opened) void opened.close();
    };
  }, []);

  // Note texts for Ctrl+K, read once in the background and again after edits.
  useEffect(() => {
    if (!nb || SINGLE) return;
    let t: NoteTexts | null = null;
    let cancelled = false;
    void getStore().then((store) => {
      if (cancelled) return;
      t = new NoteTexts(store, tauriFeed);
      setTexts(t);
    });
    return () => {
      cancelled = true;
      t?.stop();
      setTexts(null);
    };
  }, [nb]);
  useEffect(() => {
    if (texts) void texts.ensure(entries.map((e) => e.id));
  }, [texts, entries]);

  // The main window deletes notes in the trash for 30 days, soon after start and then regularly.
  useEffect(() => {
    if (!nb || SINGLE) return;
    const purge = () => void nb.purgeTrash().catch(() => {});
    const first = setTimeout(purge, PURGE_FIRST_MS);
    const every = setInterval(purge, PURGE_EVERY_MS);
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }, [nb]);

  // A note window whose note went to the trash closes, once what it holds is written (if a
  // write is still failing it waits, read-only, and closes when the retry gets through).
  useEffect(() => {
    if (NOTE_WINDOW && inTrash && nb && save.state === "saved" && !nb.hasUnsaved()) void getCurrentWindow().close();
  }, [inTrash, nb, save.state]);

  // "Hoàn tác" goes away after a while.
  useEffect(() => {
    if (!undo) return;
    const t = setTimeout(() => setUndo(null), UNDO_MS);
    return () => clearTimeout(t);
  }, [undo]);

  // The selected note.
  useEffect(() => {
    if (!nb || !selected) return;
    let cancelled = false;
    let opened: LocalDoc | null = null;
    setNoteError(null);
    setNoteSave(SAVED);
    nb.openNote(selected, (s) => {
      if (!cancelled) setNoteSave(s);
    }).then(
      (d) => {
        if (cancelled) return nb.leave(d);
        opened = d;
        noteRef.current = d;
        setNote({ doc: d, key: nextEditorKey++ });
        if (!SINGLE) localStorage.setItem(LAST_NOTE, d.docId);
      },
      (e: unknown) => {
        if (!cancelled) setNoteError(codeOf(e));
      },
    );
    return () => {
      cancelled = true;
      noteRef.current = null;
      setNote(null);
      if (opened) nb.leave(opened);
    };
  }, [nb, selected]);

  // Write at once when the window loses focus or goes away; ask before closing with unsaved edits.
  useEffect(() => {
    if (!nb) return;
    const flush = (closing: boolean) => {
      nb.syncAll(closing);
      return nb.flushAll();
    };
    const onBlur = () => void flush(false);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") void flush(false);
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("pagehide", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    // Closing a note window (X, Alt+F4) neither blurs the page nor waits for it, so the window
    // is destroyed only after the write. If edits are still not stored after 2 s, ask first.
    // (The main and quick-note windows only hide: see below.)
    let stopClose: (() => void) | null = null;
    let gone = false;
    if (NOTE_WINDOW) {
      void getCurrentWindow()
        .onCloseRequested(async (event) => {
          await Promise.race([flush(true), sleep(FLUSH_WAIT_MS)]);
          if (nb.hasUnsaved()) {
            event.preventDefault();
            setAskClose(true);
          }
        })
        .then((stop) => (gone ? stop() : (stopClose = stop)));
    }
    return () => {
      gone = true;
      stopClose?.();
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pagehide", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [nb]);

  // The retry got through while the question was open: nothing would be lost any more
  // (and if it was asked on "Thoát", the quit goes on).
  useEffect(() => {
    if (save.state === "saved" && nb && !nb.hasUnsaved()) {
      setAskClose(false);
      const round = quitting.current;
      if (round !== null) {
        quitting.current = null;
        void invoke("quit_answer", { round, done: true });
      }
    }
  }, [save.state, nb]);
  useEffect(() => {
    inTrashRef.current = inTrash;
  }, [inTrash]);

  /** Esc or close in the quick-note window: the note goes to the list (or away, if empty). */
  const dismissQuick = useCallback(async () => {
    const seq = quickSeq.current;
    const n = nbRef.current;
    if (n) {
      n.syncAll(true);
      await Promise.race([n.flushAll(), sleep(FLUSH_WAIT_MS)]);
    }
    // Ctrl+Alt+N again while writing: the user is back in it, keep it. "Thoát" asking here
    // meanwhile: the question stays in sight.
    if (seq !== quickSeq.current || quitting.current !== null) return;
    setSelected(null);
    await getCurrentWindow().hide();
  }, []);

  // The main and quick-note windows hide when closed: the app stays in the tray for
  // Ctrl+Alt+N. Registered at once, so a close while loading hides too.
  useEffect(() => {
    if (NOTE_WINDOW || MOBILE) return;
    let stop: (() => void) | null = null;
    let gone = false;
    void getCurrentWindow()
      .onCloseRequested((event) => {
        event.preventDefault();
        // Asking about edits on "Thoát": the question stays in sight until answered.
        if (quitting.current !== null) return;
        if (QUICK_WINDOW) return void dismissQuick();
        // Hidden, the page writes what it holds (visibilitychange above).
        if (localStorage.getItem(TRAY_HINT) === null) setTrayHint(true);
        else void getCurrentWindow().hide();
      })
      .then((s) => (gone ? s() : (stop = s)));
    return () => {
      gone = true;
      stop?.();
    };
  }, [dismissQuick]);

  // Ctrl+Alt+N (shell.rs shows this window first): a new note, or back to the one open.
  const quickNote = useCallback((fresh: boolean) => {
    quickSeq.current++;
    const n = nbRef.current;
    if (!n) {
      quickPending.current = true;
      return;
    }
    // Back to the open note, unless it went to the trash meanwhile (it shows read-only).
    if (!fresh && noteRef.current && !inTrashRef.current) return focusEditor();
    const id = newNoteId();
    addNote(n.index.doc, id, Date.now());
    setSelected(id);
  }, []);
  useEffect(() => {
    if (!QUICK_WINDOW) return;
    let stop: (() => void) | null = null;
    let gone = false;
    void listen<boolean>("quick-note", (e) => quickNote(e.payload)).then((s) => (gone ? s() : (stop = s)));
    return () => {
      gone = true;
      stop?.();
    };
  }, [quickNote]);
  useEffect(() => {
    if (!QUICK_WINDOW || !nb) return;
    if (quickPending.current) {
      quickPending.current = false;
      quickNote(true);
      return;
    }
    // Ctrl+Alt+N before this page listened: shown, but the note was never asked for.
    void getCurrentWindow()
      .isVisible()
      .then((shown) => {
        if (shown && !noteRef.current) quickNote(true);
      }, () => {});
  }, [nb, quickNote]);

  // "Thoát": write everything and say so; the app ends once every window has (shell.rs).
  // Edits that cannot be written yet: show and ask, holding the quit for all windows.
  useEffect(() => {
    const stops: (() => void)[] = [];
    let gone = false;
    const keep = (s: () => void) => (gone ? s() : stops.push(s));
    void listen<number>("app-quit", async (e) => {
      const round = e.payload;
      const n = nbRef.current;
      if (n) {
        n.syncAll(true);
        await Promise.race([n.flushAll(), sleep(FLUSH_WAIT_MS)]);
      }
      if (!n?.hasUnsaved() || letGo.current) return void invoke("quit_answer", { round, done: true });
      quitting.current = round;
      const on = await invoke<boolean>("quit_answer", { round, done: false }).catch(() => false);
      // Asked only while that quit is still on, and not written meanwhile (the retry answers).
      if (!on && quitting.current === round) quitting.current = null;
      if (quitting.current !== round) return;
      const w = getCurrentWindow();
      await w.show();
      await w.unminimize();
      await w.setFocus();
      if (quitting.current === round) setAskClose(true);
    }).then(keep);
    // Another window chose "Ở lại": put the question away here too.
    void listen("app-quit-off", () => {
      letGo.current = false;
      if (quitting.current === null) return;
      quitting.current = null;
      setAskClose(false);
    }).then(keep);
    return () => {
      gone = true;
      stops.forEach((s) => s());
    };
  }, []);

  const stayOpen = useCallback(() => {
    setAskClose(false);
    if (quitting.current !== null) {
      quitting.current = null;
      void invoke("quit_stay");
    }
  }, []);
  const closeAnyway = useCallback(() => {
    setAskClose(false);
    const round = quitting.current;
    // On "Thoát": the user lets these edits go; the app ends once the other windows are done.
    if (round !== null) {
      quitting.current = null;
      letGo.current = true;
      return void invoke("quit_answer", { round, done: true });
    }
    // Closing a note window. The main and quick-note windows only ever hide.
    if (NOTE_WINDOW) void getCurrentWindow().destroy();
  }, []);

  // What the tray knows: whether Ctrl+Alt+N is ours, whether the app starts with Windows.
  useEffect(() => {
    if (SINGLE || MOBILE) return;
    void invoke<boolean>("shortcut_status").then(setShortcutOk, () => {});
  }, []);
  useEffect(() => {
    // Read again each time the search opens: the tray menu may have changed it.
    if (!SINGLE && !MOBILE && palette) void invoke<boolean>("autostart_get").then(setAutostart, () => {});
  }, [palette]);

  // A note window: whether it stays on top ("Ghim nổi" opens it that way).
  useEffect(() => {
    if (NOTE_WINDOW) void getCurrentWindow().isAlwaysOnTop().then(setOnTop, () => {});
  }, []);
  const toggleOnTop = useCallback(() => {
    const next = !onTop;
    void getCurrentWindow()
      .setAlwaysOnTop(next)
      .then(() => setOnTop(next), () => {});
  }, [onTop]);

  const runExport = useCallback(async () => {
    if (!nb || exporting) return;
    setExporting(true);
    try {
      const out = await exportNotes(nb);
      if (out) setExported(out);
    } catch (e) {
      setExported({ error: typeof e === "string" ? e : codeOf(e) });
    } finally {
      setExporting(false);
    }
  }, [nb, exporting]);
  useEffect(() => {
    if (!exported) return;
    const t = setTimeout(() => setExported(null), EXPORT_TOAST_MS);
    return () => clearTimeout(t);
  }, [exported]);

  const createNote = useCallback(() => {
    if (!nb) return;
    const current = noteRef.current;
    // Already on an empty note: write there rather than stacking empty notes.
    if (current && deriveMeta(noteText(current.doc)).title === "") return focusEditor();
    const id = newNoteId();
    addNote(nb.index.doc, id, Date.now());
    setTag(null);
    setView("notes");
    setSelected(id);
  }, [nb]);

  // Signed in: the dialog has done its work (the 24 words, if any, come next).
  useEffect(() => {
    if (account.phase === "in") setAccountOpen(false);
  }, [account.phase]);
  /** An account dialog has the window: the shortcuts behind it wait. */
  const inDialog = accountOpen || account.words !== null;

  // A phone's Back button closes what is open, the topmost first; at the list it leaves the
  // app. The page keeps one history entry for as long as there is something to close.
  useEffect(() => {
    if (!MOBILE) return;
    const something = palette || accountOpen || selected !== null || view === "trash";
    const held = history.state === "open";
    if (something && !held) history.pushState("open", "");
    else if (!something && held) history.back();
    const onBack = () => {
      if (history.state === "open") return;
      if (palette) setPalette(false);
      else if (accountOpen) setAccountOpen(false);
      else if (selected !== null) setSelected(null);
      else setView("notes");
    };
    window.addEventListener("popstate", onBack);
    return () => window.removeEventListener("popstate", onBack);
  }, [palette, accountOpen, selected, view]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (inDialog && (isCtrlKey(e, "n") || isCtrlKey(e, "k"))) return e.preventDefault();
      if (isCtrlKey(e, "n")) {
        e.preventDefault();
        if (SINGLE) return;
        setPalette(false);
        createNote();
      } else if (isCtrlKey(e, "k")) {
        e.preventDefault();
        if (SINGLE || !nb) return;
        // The search box takes the keyboard as it opens; remember where it was before.
        const a = document.activeElement;
        if (a instanceof HTMLElement && !a.closest(".palette")) beforePalette.current = a;
        setPalette((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [createNote, nb, inDialog]);

  // Esc puts the quick note away, before the editor sees it (it takes Esc for itself), except
  // in a box of its own (the link box closes on Esc) or during an IME composition.
  useEffect(() => {
    if (!QUICK_WINDOW) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || quitting.current !== null) return;
      const t = e.target;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return;
      e.preventDefault();
      e.stopPropagation();
      void dismissQuick();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [dismissQuick]);

  const tags = useMemo(() => allTags(entries), [entries]);
  const activeTag = tag !== null && tags.some((t) => t.tag === tag) ? tag : null;
  const shown = useMemo(
    () => (activeTag === null ? entries : entries.filter((n) => n.tags.includes(activeTag))),
    [entries, activeTag],
  );
  const current = entries.find((n) => n.id === selected);

  /** Moves the shown note to the trash and shows the next one. */
  const trashCurrent = useCallback(() => {
    if (!nb || !current) return;
    const at = shown.findIndex((n) => n.id === current.id);
    const next = shown[at + 1] ?? shown[at - 1] ?? null;
    // What the note says now: its entry may lag the last 300 ms of typing.
    const open = noteRef.current?.docId === current.id ? noteRef.current : null;
    const title = open ? deriveMeta(noteText(open.doc)).title : current.title;
    trashNote(nb.index.doc, current.id, Date.now());
    // An empty note leaves the list anyway once left: nothing to undo.
    setUndo(title ? { id: current.id, title } : null);
    setSelected(MOBILE ? null : (next?.id ?? null));
  }, [nb, current, shown]);

  const restore = useCallback(
    (id: string) => {
      if (!nb?.restore(id)) return;
      setUndo(null);
      setView("notes");
      setTag(null);
      setSelected(id);
    },
    [nb],
  );

  const showNotes = useCallback(() => {
    setView("notes");
    if (inTrash) setSelected(MOBILE ? null : (entries[0]?.id ?? null));
  }, [inTrash, entries]);

  const openNote = useCallback(
    (id: string) => {
      const entry = entries.find((n) => n.id === id);
      // Keep the opened note in view in the list.
      if (activeTag !== null && entry && !entry.tags.includes(activeTag)) setTag(null);
      setView("notes");
      if (id === selected) focusEditor();
      else setSelected(id);
    },
    [entries, activeTag, selected],
  );

  const commands = useMemo<Command[]>(() => {
    if (!nb) return [];
    const list: Command[] = [{ id: "new", label: "Ghi chú mới", hint: MOBILE ? undefined : "Ctrl+N", run: createNote }];
    if (current) {
      list.push({ id: "trash", label: "Xóa ghi chú này", run: trashCurrent });
      list.push({
        id: "pin",
        label: current.pinned ? "Bỏ ghim ghi chú này" : "Ghim ghi chú này",
        run: () => setPinned(nb.index.doc, current.id, !current.pinned),
      });
    }
    if (selected && inTrash) {
      const id = selected;
      list.push({ id: "restore", label: "Khôi phục ghi chú này", run: () => restore(id) });
    }
    list.push(
      view === "trash"
        ? { id: "notes", label: "Quay lại danh sách ghi chú", run: showNotes }
        : { id: "open-trash", label: `Mở thùng rác (${trash.length})`, run: () => setView("trash") },
    );
    if (note && !inTrash && !MOBILE) {
      const docId = note.doc.docId;
      list.push({ id: "window", label: "Mở ghi chú này ở cửa sổ mới", run: () => void invoke("open_note_window", { docId }) });
      list.push({
        id: "float",
        label: "Ghim nổi ghi chú này (cửa sổ nhỏ luôn trên cùng)",
        onlyWhenTyped: true,
        run: () => void invoke("open_note_window", { docId, floating: true }),
      });
    }
    if (activeTag !== null) list.push({ id: "untag", label: `Bỏ lọc #${activeTag}`, run: () => setTag(null) });
    for (const t of tags) {
      if (t.tag !== activeTag) {
        list.push({ id: `tag:${t.tag}`, label: `Lọc theo #${t.tag}`, onlyWhenTyped: true, run: () => setTag(t.tag) });
      }
    }
    list.push({
      id: "account",
      label: account.phase === "in" ? "Tài khoản và thiết bị" : "Đăng nhập để đồng bộ",
      onlyWhenTyped: true,
      run: () => setAccountOpen(true),
    });
    if (MOBILE) return list;
    list.push({ id: "export", label: "Xuất tất cả ghi chú ra file .md…", onlyWhenTyped: true, run: () => void runExport() });
    if (autostart !== null) {
      const on = !autostart;
      list.push({
        id: "autostart",
        label: on ? "Bật khởi động cùng Windows" : "Tắt khởi động cùng Windows",
        onlyWhenTyped: true,
        run: () => void invoke<boolean>("autostart_set", { on }).then(setAutostart, () => {}),
      });
    }
    list.push({ id: "quit", label: "Thoát hẳn Ghi chú (tắt cả Ctrl+Alt+N)", onlyWhenTyped: true, run: () => void invoke("quit_app") });
    return list;
  }, [
    nb,
    current,
    note,
    activeTag,
    tags,
    createNote,
    trashCurrent,
    selected,
    inTrash,
    restore,
    view,
    showNotes,
    trash.length,
    runExport,
    autostart,
    account.phase,
  ]);

  // The search closed: give the keyboard back to where it was, unless something took it.
  useEffect(() => {
    if (palette) return;
    const back = beforePalette.current;
    beforePalette.current = null;
    if (back?.isConnected && (document.activeElement === document.body || document.activeElement === null)) back.focus();
  }, [palette]);

  // The first close of the main window: say where the app went.
  const trayDialog = trayHint ? (
    <div className="overlay">
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="tray-title">
        <p id="tray-title">Ghi chú vẫn chạy ở khay hệ thống, để Ctrl+Alt+N mở ghi chú nhanh từ bất kỳ đâu.</p>
        <p className="muted">Muốn tắt hẳn: bấm chuột phải vào biểu tượng Ghi chú ở khay rồi chọn “Thoát”.</p>
        <div className="actions">
          <button
            type="button"
            autoFocus
            onClick={() => {
              localStorage.setItem(TRAY_HINT, "1");
              setTrayHint(false);
              if (quitting.current === null) void getCurrentWindow().hide();
            }}
          >
            Đã hiểu
          </button>
        </div>
      </div>
    </div>
  ) : null;

  if (openError) {
    return (
      <main className="center">
        <p>{OPEN_ERRORS[openError] ?? "Không mở được kho ghi chú trên máy."}</p>
        <p className="muted">
          Mã lỗi: <code>{openError}</code>
        </p>
        {trayDialog}
      </main>
    );
  }
  if (!nb) {
    return (
      <main className="center muted">
        Đang mở ghi chú…{trayDialog}
      </main>
    );
  }

  return (
    <main className={SINGLE ? "app single" : MOBILE ? `app single mobile${selected === null ? "" : " reading"}` : "app"}>
      {SINGLE ? null : view === "trash" ? (
        <TrashList
          notes={trash}
          now={Date.now()}
          selected={selected}
          onSelect={setSelected}
          onRestore={restore}
          onBack={showNotes}
        />
      ) : (
        <NoteList
          notes={shown}
          tags={tags}
          tag={activeTag}
          selected={selected}
          trashCount={trash.length}
          onTag={setTag}
          onSelect={setSelected}
          onNew={createNote}
          onPin={(id, pinned) => setPinned(nb.index.doc, id, pinned)}
          onTrash={() => setView("trash")}
          onSearch={MOBILE ? () => setPalette(true) : undefined}
          footer={<SyncLine account={account} onOpen={() => setAccountOpen(true)} />}
        />
      )}
      <section className="pane">
        <header className="bar">
          {MOBILE ? (
            <button type="button" aria-label="Quay lại danh sách" onClick={() => setSelected(null)}>
              ←
            </button>
          ) : null}
          <span className={`save ${save.state}`} role={save.state === "error" ? "alert" : undefined}>
            {SAVE_TEXT[save.state]}
            {save.state === "error" && save.code ? ` (${save.code})` : ""}
          </span>
          {QUICK_WINDOW ? <span className="muted">Esc để cất vào danh sách</span> : null}
          <span className="spacer" />
          {current ? (
            <button
              type="button"
              className={current.pinned ? "on" : undefined}
              aria-pressed={current.pinned}
              onClick={() => setPinned(nb.index.doc, current.id, !current.pinned)}
            >
              {current.pinned ? "Bỏ ghim" : "Ghim"}
            </button>
          ) : null}
          {!SINGLE && !MOBILE && note && !inTrash ? (
            <>
              <button type="button" onClick={() => void invoke("open_note_window", { docId: note.doc.docId })}>
                Mở ở cửa sổ mới
              </button>
              <button
                type="button"
                title="Mở thành cửa sổ nhỏ luôn nằm trên các cửa sổ khác"
                onClick={() => void invoke("open_note_window", { docId: note.doc.docId, floating: true })}
              >
                Ghim nổi
              </button>
            </>
          ) : null}
          {NOTE_WINDOW ? (
            <button
              type="button"
              className={onTop ? "on" : undefined}
              aria-pressed={onTop}
              title="Giữ cửa sổ này trên các cửa sổ khác"
              onClick={toggleOnTop}
            >
              Nổi trên cùng
            </button>
          ) : null}
          {!SINGLE && current ? (
            <button type="button" title="Chuyển vào thùng rác (khôi phục được trong 30 ngày)" onClick={trashCurrent}>
              Xóa
            </button>
          ) : null}
          {inTrash && selected && !purged ? (
            <button type="button" onClick={() => restore(selected)}>
              Khôi phục
            </button>
          ) : null}
        </header>
        {inTrash && selectedEntry ? (
          <p className="banner muted">
            Ghi chú này đang ở thùng rác nên không sửa được.{" "}
            {(trashDaysLeft(selectedEntry, Date.now()) ?? 0) > 0
              ? `Tự xóa hẳn sau ${trashDaysLeft(selectedEntry, Date.now())} ngày.`
              : "Sắp bị xóa hẳn."}
          </p>
        ) : null}
        {!shortcutOk && !SINGLE ? (
          <p className="banner muted">
            Ctrl+Alt+N đang bị app khác dùng nên chưa ghi nhanh được bằng phím tắt. Vẫn ghi nhanh được: bấm chuột phải
            vào biểu tượng Ghi chú ở khay rồi chọn “Ghi chú nhanh”.
          </p>
        ) : null}
        {noteError ? (
          <div className="center">
            <p>{OPEN_ERRORS[noteError] ?? "Không mở được ghi chú này."}</p>
            <p className="muted">
              Mã lỗi: <code>{noteError}</code>
            </p>
          </div>
        ) : note ? (
          <NoteEditor key={note.key} note={note.doc} readOnly={inTrash} />
        ) : selected === null && !QUICK_WINDOW ? (
          <div className="center muted">
            {view === "trash" ? "Chọn một ghi chú để xem hoặc khôi phục." : "Chưa có ghi chú nào. Bấm Ctrl+N để viết."}
          </div>
        ) : null}
      </section>
      {palette && !SINGLE ? (
        <Palette
          notes={entries}
          texts={texts}
          commands={commands}
          onOpen={openNote}
          onClose={() => setPalette(false)}
        />
      ) : null}
      {account.words !== null ? (
        <RecoveryWords words={account.words} onConfirm={account.confirmWords} />
      ) : accountOpen ? (
        <AccountDialog
          account={account}
          titleOf={(id) => getNote(nb.index.doc, id)?.title || "Danh sách ghi chú"}
          onClose={() => setAccountOpen(false)}
        />
      ) : null}
      {undo ? (
        <div className="toast" role="status">
          <span>Đã chuyển “{undo.title}” vào thùng rác.</span>
          <button type="button" onClick={() => restore(undo.id)}>
            Hoàn tác
          </button>
        </div>
      ) : null}
      {exporting || exported ? (
        <div className={`toast${undo ? " second" : ""}`} role="status">
          {exporting ? (
            <span>Đang xuất ghi chú…</span>
          ) : exported?.error !== undefined ? (
            <span>Chưa xuất được ({exported.error}).</span>
          ) : exported ? (
            <>
              <span>
                Đã xuất {exported.count} ghi chú vào {exported.dir}
                {exported.failed ? ` (${exported.failed} ghi chú không đọc được nên chưa xuất)` : ""}.
              </span>
              <button type="button" onClick={() => void invoke("export_reveal").catch(() => {})}>
                Mở thư mục
              </button>
            </>
          ) : null}
        </div>
      ) : null}
      {askClose ? (
        <div className="overlay">
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="close-title">
            <p id="close-title">
              Còn chữ chưa lưu được{save.code ? ` (${save.code})` : ""}. Đóng cửa sổ bây giờ sẽ mất phần đó.
            </p>
            <p className="muted">App vẫn đang thử lưu lại. Ở lại để chép phần vừa gõ ra chỗ khác nếu cần.</p>
            <div className="actions">
              <button type="button" autoFocus onClick={stayOpen}>
                Ở lại
              </button>
              <button type="button" className="danger" onClick={closeAnyway}>
                Vẫn đóng
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {trayDialog}
    </main>
  );
}

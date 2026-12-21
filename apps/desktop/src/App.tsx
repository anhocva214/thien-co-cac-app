/**
 * The main window: the note list on the left, the open note on the right. A window opened
 * with `?doc=<id>` ("Mở ở cửa sổ mới") shows that note only. What happens to notes opened,
 * left and closed, and to their list entries, is the Notebook's (packages/local-store).
 * Ctrl+K searches the notes, whose text the main window reads in the background (in memory).
 * "Xóa" moves a note to the trash at once, with "Hoàn tác"; the main window deletes notes
 * trashed 30 days ago for good.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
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
import "./App.css";

const PARAM_DOC = new URLSearchParams(window.location.search).get("doc");
/** A window showing one note, opened from the main window. */
const NOTE_WINDOW = PARAM_DOC !== null;
const LAST_NOTE = "ghichu.lastNote";
/** The one note of steps 2 and 3, before there was a list. */
const INBOX = "inbox";

const OPEN_ERRORS: Record<string, string> = {
  key_missing:
    "Không thấy khóa của máy này trong Windows Credential Manager. Ghi chú trên máy vẫn còn nguyên, nhưng chưa đọc được.",
  key_invalid: "Khóa trong Windows Credential Manager không đúng định dạng. Ghi chú trên máy vẫn còn nguyên.",
  wrong_key: "Khóa hiện có không mở được ghi chú trên máy này. Ghi chú vẫn còn nguyên, app không ghi gì thêm.",
  key_store_unavailable: "Không dùng được Windows Credential Manager.",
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
  /** Where the keyboard was before Ctrl+K, to go back to when the search closes. */
  const beforePalette = useRef<HTMLElement | null>(null);

  // The store and the list.
  useEffect(() => {
    let cancelled = false;
    let opened: Notebook | null = null;
    (async () => {
      const store = await getStore();
      const n = await Notebook.open(store, tauriFeed, { onIndexState: setIndexSave, onLeftState: setLeftSave });
      if (!NOTE_WINDOW) await n.adoptLegacy(INBOX);
      if (cancelled) return void n.close();
      opened = n;
      if (!NOTE_WINDOW) {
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
    if (!nb || NOTE_WINDOW) return;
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
    if (!nb || NOTE_WINDOW) return;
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
        if (!NOTE_WINDOW) localStorage.setItem(LAST_NOTE, d.docId);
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
    // Closing the window (X, Alt+F4) neither blurs the page nor waits for it, so the window
    // is destroyed only after the write. If edits are still not stored after 2 s, ask first.
    let stopClose: (() => void) | null = null;
    let gone = false;
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        await Promise.race([flush(true), new Promise((r) => setTimeout(r, 2000))]);
        if (nb.hasUnsaved()) {
          event.preventDefault();
          setAskClose(true);
        }
      })
      .then((stop) => (gone ? stop() : (stopClose = stop)));
    return () => {
      gone = true;
      stopClose?.();
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pagehide", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [nb]);

  // The retry got through while the question was open: nothing would be lost any more.
  useEffect(() => {
    if (save.state === "saved" && nb && !nb.hasUnsaved()) setAskClose(false);
  }, [save.state, nb]);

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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isCtrlKey(e, "n")) {
        e.preventDefault();
        if (NOTE_WINDOW) return;
        setPalette(false);
        createNote();
      } else if (isCtrlKey(e, "k")) {
        e.preventDefault();
        if (NOTE_WINDOW || !nb) return;
        // The search box takes the keyboard as it opens; remember where it was before.
        const a = document.activeElement;
        if (a instanceof HTMLElement && !a.closest(".palette")) beforePalette.current = a;
        setPalette((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [createNote, nb]);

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
    setSelected(next?.id ?? null);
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
    if (inTrash) setSelected(entries[0]?.id ?? null);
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
    const list: Command[] = [{ id: "new", label: "Ghi chú mới", hint: "Ctrl+N", run: createNote }];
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
    if (note && !inTrash) {
      const docId = note.doc.docId;
      list.push({ id: "window", label: "Mở ghi chú này ở cửa sổ mới", run: () => void invoke("open_note_window", { docId }) });
    }
    if (activeTag !== null) list.push({ id: "untag", label: `Bỏ lọc #${activeTag}`, run: () => setTag(null) });
    for (const t of tags) {
      if (t.tag !== activeTag) {
        list.push({ id: `tag:${t.tag}`, label: `Lọc theo #${t.tag}`, onlyWhenTyped: true, run: () => setTag(t.tag) });
      }
    }
    return list;
  }, [nb, current, note, activeTag, tags, createNote, trashCurrent, selected, inTrash, restore, view, showNotes, trash.length]);

  // The search closed: give the keyboard back to where it was, unless something took it.
  useEffect(() => {
    if (palette) return;
    const back = beforePalette.current;
    beforePalette.current = null;
    if (back?.isConnected && (document.activeElement === document.body || document.activeElement === null)) back.focus();
  }, [palette]);

  if (openError) {
    return (
      <main className="center">
        <p>{OPEN_ERRORS[openError] ?? "Không mở được kho ghi chú trên máy."}</p>
        <p className="muted">
          Mã lỗi: <code>{openError}</code>
        </p>
      </main>
    );
  }
  if (!nb) return <main className="center muted">Đang mở ghi chú…</main>;

  return (
    <main className={NOTE_WINDOW ? "app single" : "app"}>
      {NOTE_WINDOW ? null : view === "trash" ? (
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
        />
      )}
      <section className="pane">
        <header className="bar">
          <span className={`save ${save.state}`} role={save.state === "error" ? "alert" : undefined}>
            {SAVE_TEXT[save.state]}
            {save.state === "error" && save.code ? ` (${save.code})` : ""}
          </span>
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
          {!NOTE_WINDOW && note && !inTrash ? (
            <button type="button" onClick={() => void invoke("open_note_window", { docId: note.doc.docId })}>
              Mở ở cửa sổ mới
            </button>
          ) : null}
          {!NOTE_WINDOW && current ? (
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
        {noteError ? (
          <div className="center">
            <p>{OPEN_ERRORS[noteError] ?? "Không mở được ghi chú này."}</p>
            <p className="muted">
              Mã lỗi: <code>{noteError}</code>
            </p>
          </div>
        ) : note ? (
          <NoteEditor key={note.key} note={note.doc} readOnly={inTrash} />
        ) : selected === null ? (
          <div className="center muted">
            {view === "trash" ? "Chọn một ghi chú để xem hoặc khôi phục." : "Chưa có ghi chú nào. Bấm Ctrl+N để viết."}
          </div>
        ) : null}
      </section>
      {palette && !NOTE_WINDOW ? (
        <Palette
          notes={entries}
          texts={texts}
          commands={commands}
          onOpen={openNote}
          onClose={() => setPalette(false)}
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
      {askClose ? (
        <div className="overlay">
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="close-title">
            <p id="close-title">
              Còn chữ chưa lưu được{save.code ? ` (${save.code})` : ""}. Đóng cửa sổ bây giờ sẽ mất phần đó.
            </p>
            <p className="muted">App vẫn đang thử lưu lại. Ở lại để chép phần vừa gõ ra chỗ khác nếu cần.</p>
            <div className="actions">
              <button type="button" autoFocus onClick={() => setAskClose(false)}>
                Ở lại
              </button>
              <button type="button" className="danger" onClick={() => void getCurrentWindow().destroy()}>
                Vẫn đóng
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </main>
  );
}

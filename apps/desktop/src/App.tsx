/**
 * The main window: the note list on the left, the open note on the right. A window opened
 * with `?doc=<id>` ("Mở ở cửa sổ mới") shows that note only. What happens to notes opened,
 * left and closed, and to their list entries, is the Notebook's (packages/local-store).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { LocalDoc, SaveState } from "@ghichu/local-store/doc";
import { Notebook, worstSave, type Save } from "@ghichu/local-store/notebook";
import { addNote, allTags, deriveMeta, listNotes, newNoteId, noteText, setPinned } from "@ghichu/local-store/notes";
import { tauriFeed } from "./local/backend";
import { codeOf, getStore } from "./local/store";
import { NoteEditor } from "./editor/NoteEditor";
import { NoteList } from "./notes/NoteList";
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
const SAVE_TEXT: Record<SaveState, string> = { saved: "Đã lưu", pending: "Đang lưu…", error: "Chưa lưu được" };

/** The list entries, read again after each change to the index (at most once a frame). */
function useEntries(nb: Notebook | null) {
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
  // `version` stands for a change inside the doc, which React cannot see.
  return useMemo(() => (nb ? listNotes(nb.index.doc) : []), [nb, version]);
}

/** A fresh editor each time a note is shown. */
let nextEditorKey = 1;

const focusEditor = () => document.querySelector<HTMLElement>(".ProseMirror")?.focus();
const isLatinLetter = (k: string) => /^[a-z]$/i.test(k);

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
  const entries = useEntries(nb);
  // A note switched away from that could not be saved yet still shows here.
  const save = worstSave(worstSave(noteSave, indexSave), leftSave);

  /** The open note, for handlers registered once. */
  const noteRef = useRef<LocalDoc | null>(null);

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
    setSelected(id);
  }, [nb]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The letter N, or the N key when the layout does not type Latin letters.
      const n = e.key.toLowerCase() === "n" || (!isLatinLetter(e.key) && e.code === "KeyN");
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && n) {
        e.preventDefault();
        if (!NOTE_WINDOW) createNote();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [createNote]);

  const tags = useMemo(() => allTags(entries), [entries]);
  const activeTag = tag !== null && tags.some((t) => t.tag === tag) ? tag : null;
  const shown = useMemo(
    () => (activeTag === null ? entries : entries.filter((n) => n.tags.includes(activeTag))),
    [entries, activeTag],
  );
  const current = entries.find((n) => n.id === selected);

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
      {NOTE_WINDOW ? null : (
        <NoteList
          notes={shown}
          tags={tags}
          tag={activeTag}
          selected={selected}
          onTag={setTag}
          onSelect={setSelected}
          onNew={createNote}
          onPin={(id, pinned) => setPinned(nb.index.doc, id, pinned)}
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
          {!NOTE_WINDOW && note ? (
            <button type="button" onClick={() => void invoke("open_note_window", { docId: note.doc.docId })}>
              Mở ở cửa sổ mới
            </button>
          ) : null}
        </header>
        {noteError ? (
          <div className="center">
            <p>{OPEN_ERRORS[noteError] ?? "Không mở được ghi chú này."}</p>
            <p className="muted">
              Mã lỗi: <code>{noteError}</code>
            </p>
          </div>
        ) : note ? (
          <NoteEditor key={note.key} note={note.doc} />
        ) : selected === null ? (
          <div className="center muted">Chưa có ghi chú nào. Bấm Ctrl+N để viết.</div>
        ) : null}
      </section>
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

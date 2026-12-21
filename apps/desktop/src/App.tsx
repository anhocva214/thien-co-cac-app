/**
 * Step 2 screen: one note, kept encrypted on this machine, in step with every window that
 * has it open. The note list (step 4) replaces the fixed note id.
 */
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Collaboration from "@tiptap/extension-collaboration";
import { LocalStore, LocalStoreError } from "@ghichu/local-store";
import { LocalDoc, type SaveState } from "@ghichu/local-store/doc";
import { tauriBackend, tauriFeed } from "./local/backend";
import "./App.css";

const DOC_ID = new URLSearchParams(window.location.search).get("doc") ?? "inbox";

const OPEN_ERRORS: Record<string, string> = {
  key_missing:
    "Không thấy khóa của máy này trong Windows Credential Manager. Ghi chú trên máy vẫn còn nguyên, nhưng chưa đọc được.",
  key_invalid: "Khóa trong Windows Credential Manager không đúng định dạng. Ghi chú trên máy vẫn còn nguyên.",
  wrong_key: "Khóa hiện có không mở được ghi chú trên máy này. Ghi chú vẫn còn nguyên, app không ghi gì thêm.",
  key_store_unavailable: "Không dùng được Windows Credential Manager.",
  corrupt: "Một phần dữ liệu ghi chú bị hỏng nên app không mở, để tránh mất thêm.",
  newer_schema: "Dữ liệu được tạo bởi bản app mới hơn. Hãy cập nhật app.",
};

const SAVE_TEXT: Record<SaveState, string> = { saved: "Đã lưu", pending: "Đang lưu…", error: "Chưa lưu được" };

const codeOf = (e: unknown) => (e instanceof LocalStoreError ? e.code : "storage_error");

let storePromise: Promise<LocalStore> | null = null;

/** One store per window (React StrictMode runs effects twice in dev). */
function getStore(): Promise<LocalStore> {
  storePromise ??= LocalStore.open(tauriBackend).catch((e: unknown) => {
    storePromise = null;
    throw e;
  });
  return storePromise;
}

function NoteEditor({ note }: { note: LocalDoc }) {
  const editor = useEditor({
    extensions: [
      // Undo/redo must come from Yjs, not ProseMirror, when the content is a Y.Doc.
      StarterKit.configure({ undoRedo: false }),
      Collaboration.configure({ document: note.doc }),
    ],
    autofocus: "end",
  });
  return <EditorContent editor={editor} className="editor" />;
}

export default function App() {
  const [note, setNote] = useState<LocalDoc | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [save, setSave] = useState<{ state: SaveState; code?: string }>({ state: "saved" });

  useEffect(() => {
    let cancelled = false;
    let opened: LocalDoc | null = null;
    getStore()
      .then((store) =>
        LocalDoc.open(store, tauriFeed, DOC_ID, { onState: (state, e) => setSave({ state, code: e?.code }) }),
      )
      .then(
        (d) => {
          // A failed close keeps the note retrying on its own; nothing more to do here.
          if (cancelled) return void d.close().catch(() => {});
          opened = d;
          setNote(d);
        },
        (e: unknown) => {
          if (!cancelled) setOpenError(codeOf(e));
        },
      );
    return () => {
      cancelled = true;
      if (opened) void opened.close().catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!note) return;
    // Write at once when the window loses focus or goes away, not 300 ms later.
    const flush = () => void note.flush();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("blur", flush);
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    // Closing the window (X, Alt+F4) neither blurs the page nor waits for it, so the window
    // is destroyed only after the write; at most 2 s, so a stuck write cannot trap it.
    let stopClose: (() => void) | null = null;
    let gone = false;
    void getCurrentWindow()
      .onCloseRequested(() => Promise.race([note.flush(), new Promise((r) => setTimeout(r, 2000))]).then(() => {}))
      .then((stop) => (gone ? stop() : (stopClose = stop)));
    return () => {
      gone = true;
      stopClose?.();
      window.removeEventListener("blur", flush);
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [note]);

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
  if (!note) return <main className="center muted">Đang mở ghi chú…</main>;

  return (
    <main className="app">
      <header className="bar">
        <span className={`save ${save.state}`} role={save.state === "error" ? "alert" : undefined}>
          {SAVE_TEXT[save.state]}
          {save.state === "error" && save.code ? ` (${save.code})` : ""}
        </span>
        <button type="button" onClick={() => void invoke("open_note_window", { docId: DOC_ID })}>
          Mở ở cửa sổ mới
        </button>
      </header>
      <NoteEditor note={note} />
    </main>
  );
}

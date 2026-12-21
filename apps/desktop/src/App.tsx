/**
 * Step 2 screen: one note, kept encrypted on this machine, in step with every window that
 * has it open. The note list (step 4) replaces the fixed note id.
 */
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { LocalStore, LocalStoreError } from "@ghichu/local-store";
import { LocalDoc, type SaveState } from "@ghichu/local-store/doc";
import { tauriBackend, tauriFeed } from "./local/backend";
import { NoteEditor } from "./editor/NoteEditor";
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

export default function App() {
  const [note, setNote] = useState<LocalDoc | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [save, setSave] = useState<{ state: SaveState; code?: string }>({ state: "saved" });
  const [askClose, setAskClose] = useState(false);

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
    // is destroyed only after the write. If edits are still not stored after 2 s, ask first.
    let stopClose: (() => void) | null = null;
    let gone = false;
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        await Promise.race([note.flush(), new Promise((r) => setTimeout(r, 2000))]);
        if (note.hasUnsaved) {
          event.preventDefault();
          setAskClose(true);
        }
      })
      .then((stop) => (gone ? stop() : (stopClose = stop)));
    return () => {
      gone = true;
      stopClose?.();
      window.removeEventListener("blur", flush);
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [note]);

  // The retry got through while the question was open: nothing would be lost any more.
  useEffect(() => {
    if (save.state === "saved") setAskClose(false);
  }, [save.state]);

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

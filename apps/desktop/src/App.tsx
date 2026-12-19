import { useEffect, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Collaboration from "@tiptap/extension-collaboration";
import { getSpikeSession, RELAY_URL, type DeviceSession, type SpikeSession } from "./session";
import "./App.css";

const REJECTION_TEXT: Record<string, string> = {
  too_large: "thay đổi quá lớn để gửi",
  forbidden: "không có quyền sửa",
};

function DevicePane({ device }: { device: DeviceSession }) {
  const [online, setOnline] = useState(device.client.online);
  const [pending, setPending] = useState(0);
  const [rejected, setRejected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const editor = useEditor({
    extensions: [
      // Undo/redo must come from Yjs, not ProseMirror, in collaborative mode.
      StarterKit.configure({ undoRedo: false }),
      Collaboration.configure({ document: device.doc }),
    ],
  });

  useEffect(() => device.client.onStatus(setOnline), [device]);
  useEffect(() => {
    const timer = setInterval(() => {
      setPending(device.sync.pendingCount);
      // Clear the warning once everything went through.
      if (device.sync.pendingCount === 0) device.rejected = null;
      setRejected(device.rejected);
    }, 300);
    return () => clearInterval(timer);
  }, [device]);

  async function toggle() {
    setBusy(true);
    try {
      if (device.client.online) device.client.disconnect();
      else await device.client.connect();
    } catch {
      // The status dot already shows offline; the user can retry.
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="pane">
      <header className="pane-header">
        <span className={`dot ${online ? "on" : "off"}`} aria-hidden />
        <strong>{device.name}</strong>
        <span className="muted">
          {online ? "đang kết nối" : "ngoại tuyến"}
          {pending > 0 ? ` · ${pending} thay đổi chờ gửi` : ""}
          {device.integrityErrors > 0 ? ` · ${device.integrityErrors} bản tin bị từ chối` : ""}
        </span>
        {rejected ? (
          <span className="warn" role="alert">
            Không gửi được: {REJECTION_TEXT[rejected] ?? rejected}
          </span>
        ) : null}
        <button type="button" onClick={toggle} disabled={busy}>
          {online ? "Ngắt mạng" : "Kết nối lại"}
        </button>
      </header>
      <EditorContent editor={editor} className="editor" />
    </section>
  );
}

export default function App() {
  const [session, setSession] = useState<SpikeSession | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getSpikeSession().then(setSession, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  if (error) {
    return (
      <main className="center">
        <p>
          Không kết nối được máy chủ <code>{RELAY_URL}</code>.
        </p>
        <p className="muted">
          Chạy <code>npm run relay</code> ở thư mục gốc rồi mở lại app.
        </p>
      </main>
    );
  }
  if (!session) return <main className="center muted">Đang tạo khóa và kết nối…</main>;

  return (
    <main className="app">
      <p className="banner muted">
        Thử nghiệm: 2 máy cùng sửa 1 ghi chú. Máy chủ chỉ nhận bản mã · ghi chú <code>{session.noteId}</code>
      </p>
      <div className="panes">
        {session.devices.map((d) => (
          <DevicePane key={d.name} device={d} />
        ))}
      </div>
    </main>
  );
}

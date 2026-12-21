/** The main window's left column while the trash is shown: notes deleted, and how long they stay. */
import { TRASH_DAYS, trashDaysLeft, type NoteEntry } from "@ghichu/local-store/notes";

interface Props {
  notes: NoteEntry[];
  now: number;
  selected: string | null;
  onSelect: (id: string) => void;
  onRestore: (id: string) => void;
  onBack: () => void;
}

const left = (days: number | null) => (days === null || days <= 0 ? "Sắp xóa hẳn" : `Còn ${days} ngày`);

export function TrashList({ notes, now, selected, onSelect, onRestore, onBack }: Props) {
  return (
    <nav className="list" aria-label="Thùng rác">
      <button type="button" className="new" onClick={onBack}>
        ← Ghi chú
      </button>
      <p className="muted hint">Thùng rác: ghi chú tự xóa hẳn sau {TRASH_DAYS} ngày.</p>
      <ul>
        {notes.map((n) => (
          <li key={n.id} className={n.id === selected ? "on" : undefined}>
            <button
              type="button"
              className="open"
              aria-current={n.id === selected ? "true" : undefined}
              onClick={() => onSelect(n.id)}
            >
              <span className={n.title ? "title" : "title empty"}>{n.title || "Ghi chú trống"}</span>
              <span className="preview">{left(trashDaysLeft(n, now))}</span>
            </button>
            <button type="button" className="pin" title="Khôi phục" onClick={() => onRestore(n.id)}>
              ↩
            </button>
          </li>
        ))}
      </ul>
      {notes.length === 0 ? <p className="muted none">Thùng rác trống.</p> : null}
    </nav>
  );
}

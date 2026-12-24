/** The main window's left column while the trash is shown: notes deleted, and how long they stay. */
import { TRASH_DAYS, trashDaysLeft, type NoteEntry } from "@ghichu/local-store/notes";
import { Brand } from "./Brand";
import { NoteRow } from "./NoteRow";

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
      <Brand />
      <button type="button" className="back" onClick={onBack}>
        ← Tất cả ghi chú
      </button>
      <p className="muted hint">Ghi chú sẽ tự xóa hẳn sau {TRASH_DAYS} ngày.</p>
      <div className="notes">
        <ul>
          {notes.map((n) => (
            <NoteRow
              key={n.id}
              note={n}
              selected={n.id === selected}
              when={left(trashDaysLeft(n, now))}
              onSelect={() => onSelect(n.id)}
              action={{ icon: "restore", label: "Khôi phục", run: () => onRestore(n.id) }}
            />
          ))}
        </ul>
        {notes.length === 0 ? <p className="muted none">Thùng rác trống.</p> : null}
      </div>
    </nav>
  );
}

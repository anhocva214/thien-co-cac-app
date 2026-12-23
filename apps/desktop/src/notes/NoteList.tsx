/** The main window's left column: new note, tags to filter by, the notes, and the trash. */
import type { ReactNode } from "react";
import type { NoteEntry } from "@ghichu/local-store/notes";

interface Props {
  notes: NoteEntry[];
  tags: { tag: string; count: number }[];
  tag: string | null;
  selected: string | null;
  trashCount: number;
  onTag: (tag: string | null) => void;
  onSelect: (id: string) => void;
  onNew: () => void;
  onPin: (id: string, pinned: boolean) => void;
  onTrash: () => void;
  /** A phone, which has no Ctrl+K: a button for it. */
  onSearch?: () => void;
  /** Under the list: how syncing goes. */
  footer: ReactNode;
}

export function NoteList({ notes, tags, tag, selected, trashCount, onTag, onSelect, onNew, onPin, onTrash, onSearch, footer }: Props) {
  return (
    <nav className="list" aria-label="Ghi chú">
      <button type="button" className="new" onClick={onNew} title="Ghi chú mới (Ctrl+N)">
        + Ghi chú mới {onSearch ? null : <kbd>Ctrl+N</kbd>}
      </button>
      {onSearch ? (
        <button type="button" className="new" onClick={onSearch}>
          Tìm ghi chú hoặc lệnh…
        </button>
      ) : null}
      {tags.length > 0 ? (
        <div className="tags" role="group" aria-label="Lọc theo tag">
          {tags.map((t) => (
            <button
              type="button"
              key={t.tag}
              className={t.tag === tag ? "tag on" : "tag"}
              aria-pressed={t.tag === tag}
              onClick={() => onTag(t.tag === tag ? null : t.tag)}
            >
              #{t.tag} <span className="count">{t.count}</span>
            </button>
          ))}
        </div>
      ) : null}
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
              {n.preview ? <span className="preview">{n.preview}</span> : null}
            </button>
            <button
              type="button"
              className={n.pinned ? "pin on" : "pin"}
              aria-pressed={n.pinned}
              title={n.pinned ? "Bỏ ghim" : "Ghim lên đầu"}
              onClick={() => onPin(n.id, !n.pinned)}
            >
              📌
            </button>
          </li>
        ))}
      </ul>
      {notes.length === 0 ? (
        <p className="muted none">{tag ? `Không còn ghi chú nào có #${tag}.` : "Chưa có ghi chú nào."}</p>
      ) : null}
      {trashCount > 0 ? (
        <button type="button" className="trash-link" onClick={onTrash}>
          Thùng rác ({trashCount})
        </button>
      ) : null}
      {footer}
    </nav>
  );
}

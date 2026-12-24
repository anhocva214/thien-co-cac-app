/**
 * The main window's left column: new note, search, tags to filter by, the notes (pinned ones
 * apart), and at the foot the trash, the account and the settings.
 */
import { useId, type ReactNode } from "react";
import { editedLabel, type NoteEntry } from "@ghichu/local-store/notes";
import { Icon, IconButton } from "../icons/Icon";
import { Status } from "../Status";
import { Brand } from "./Brand";
import { NoteRow } from "./NoteRow";

interface Props {
  notes: NoteEntry[];
  now: number;
  tags: { tag: string; count: number }[];
  tag: string | null;
  selected: string | null;
  trashCount: number;
  onTag: (tag: string | null) => void;
  onSelect: (id: string) => void;
  onNew: () => void;
  onPin: (id: string, pinned: boolean) => void;
  onTrash: () => void;
  onSearch: () => void;
  /** Null on a phone, which has none. */
  onSettings: (() => void) | null;
  /** A phone has no Ctrl key: no shortcuts beside the buttons. */
  shortcuts: boolean;
  /** The list has the window to itself: it also says how to start when there are no notes. */
  alone: boolean;
  /** A small window: "Ghi chú mới" and the settings go beside the name. */
  narrow: boolean;
  /** Under the list. */
  account: ReactNode;
}

export function NoteList(props: Props) {
  const { notes, now, tags, tag, selected, trashCount, onTag, onSelect, onNew, onPin, onTrash, onSearch } = props;
  const { onSettings, shortcuts, alone, narrow, account } = props;
  const id = useId();
  const groups = [
    { key: "pinned", name: "Đã ghim", notes: notes.filter((n) => n.pinned) },
    { key: "recent", name: "Gần đây", notes: notes.filter((n) => !n.pinned) },
  ].filter((g) => g.notes.length > 0);
  const settings = onSettings ? <IconButton icon="settings" label="Cài đặt" className="settings-link" onClick={onSettings} /> : null;
  return (
    <nav className="list" aria-label="Ghi chú">
      <Brand>
        {narrow ? (
          <>
            <IconButton icon="plus" label="Ghi chú mới" title="Ghi chú mới (Ctrl+N)" className="add" onClick={onNew} />
            {settings}
          </>
        ) : null}
      </Brand>
      {narrow ? null : (
        <button type="button" className="new" onClick={onNew}>
          <Icon name="plus" size={20} />
          <span className="label">Ghi chú mới</span>
          {shortcuts ? <kbd>Ctrl N</kbd> : null}
        </button>
      )}
      <button type="button" className="find" onClick={onSearch}>
        <Icon name="search" size={18} />
        <span className="label">Tìm ghi chú hoặc lệnh…</span>
        {shortcuts ? <kbd>Ctrl K</kbd> : null}
      </button>
      {tags.length > 0 ? (
        <div className={tag === null ? "tags" : "tags filtered"} role="group" aria-label="Lọc theo tag">
          <button type="button" className={tag === null ? "tag on" : "tag"} aria-pressed={tag === null} onClick={() => onTag(null)}>
            Tất cả
          </button>
          {tags.map((t) => (
            <button
              type="button"
              key={t.tag}
              className={t.tag === tag ? "tag on" : "tag"}
              aria-pressed={t.tag === tag}
              onClick={() => onTag(t.tag === tag ? null : t.tag)}
            >
              #{t.tag} {t.count}
            </button>
          ))}
        </div>
      ) : null}
      <div className="notes">
        {groups.map((g) => (
          <section key={g.key} aria-labelledby={`${id}-${g.key}`}>
            <h2 id={`${id}-${g.key}`}>{g.name}</h2>
            <ul>
              {g.notes.map((n) => (
                <NoteRow
                  key={n.id}
                  note={n}
                  selected={n.id === selected}
                  when={editedLabel(n.updatedAt, now)}
                  onSelect={() => onSelect(n.id)}
                  action={{
                    icon: "pin",
                    label: "Ghim",
                    title: n.pinned ? "Bỏ ghim" : "Ghim lên đầu",
                    pressed: n.pinned,
                    run: () => onPin(n.id, !n.pinned),
                  }}
                />
              ))}
            </ul>
          </section>
        ))}
        {notes.length === 0 ? (
          tag === null && alone ? (
            <Status icon="note" title="Chưa có ghi chú nào">
              <p className="muted">Bấm Ghi chú mới để viết.</p>
            </Status>
          ) : (
            <p className="muted none">{tag ? `Không còn ghi chú nào có #${tag}.` : "Chưa có ghi chú nào."}</p>
          )
        ) : null}
      </div>
      <button type="button" className="trash-link" onClick={onTrash}>
        <Icon name="trash" size={17} />
        <span className="label">Thùng rác{trashCount > 0 ? ` (${trashCount})` : ""}</span>
      </button>
      <div className="foot">
        {account}
        {narrow ? null : settings}
      </div>
    </nav>
  );
}

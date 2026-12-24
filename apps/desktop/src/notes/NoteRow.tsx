/** One note in the left column: its title, preview and a date, and one action at the end. */
import type { NoteEntry } from "@ghichu/local-store/notes";
import { Icon, IconButton, type IconName } from "../icons/Icon";

interface Props {
  note: NoteEntry;
  selected: boolean;
  /** When it was edited, or how long it stays in the trash. */
  when: string;
  onSelect: () => void;
  action: { icon: IconName; label: string; title?: string; pressed?: boolean; run: () => void };
}

export function NoteRow({ note, selected, when, onSelect, action }: Props) {
  return (
    <li className={selected ? "on" : undefined}>
      <button type="button" className="open" aria-current={selected ? "true" : undefined} onClick={onSelect}>
        <Icon name="note" size={17} />
        <span className="text">
          <span className={note.title ? "title" : "title empty"}>{note.title || "Ghi chú trống"}</span>
          {note.preview ? <span className="preview">{note.preview}</span> : null}
          <span className="when">{when}</span>
        </span>
      </button>
      <IconButton
        icon={action.icon}
        size={15}
        label={action.label}
        title={action.title}
        className={action.pressed === false ? "pin" : "pin on"}
        aria-pressed={action.pressed}
        onClick={action.run}
      />
    </li>
  );
}

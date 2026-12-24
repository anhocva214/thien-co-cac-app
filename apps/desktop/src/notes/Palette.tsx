/**
 * Ctrl+K: find a note by any words of its title or text, typed with or without marks, or run
 * a command. ↑/↓ choose, Enter opens, Esc closes. With nothing typed: commands, then recent
 * notes. With a query: matching notes first, so Enter opens the best note; then commands.
 */
import { Fragment, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { NoteEntry } from "@ghichu/local-store/notes";
import { Icon, IconButton, type IconName } from "../icons/Icon";
import { fold, searchNotes, type NoteTexts } from "@ghichu/local-store/search";

export interface Command {
  id: string;
  label: string;
  icon: IconName;
  /** Shown only when something is typed (the many "Lọc theo #tag"). */
  onlyWhenTyped?: boolean;
  hint?: string;
  run: () => void;
}

interface Props {
  notes: NoteEntry[];
  texts: NoteTexts | null;
  commands: Command[];
  onOpen: (id: string) => void;
  onClose: () => void;
  /** Which keys do what, under the results (a phone has none). */
  keyHelp: boolean;
}

type Item =
  | { kind: "command"; key: string; command: Command }
  | { kind: "note"; key: string; id: string; title: string; snippet: string };

const MAX_COMMANDS = 5;

/** Every query word starts a word of the folded label ("#nha" or "nha" for "#nhà"). */
const startsWords = (label: string, words: string[]) => {
  const own = label.split(/\s+/).flatMap((w) => (w.startsWith("#") ? [w, w.slice(1)] : [w]));
  return words.every((w) => own.some((o) => o.startsWith(w)));
};
const RECENT = 8;
/** While texts are being read, results are worked out again at most this often. */
const TEXTS_REFRESH_MS = 250;

/** Re-renders when more note texts have been read, at most every TEXTS_REFRESH_MS. */
function useTextsVersion(texts: NoteTexts | null) {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!texts) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = texts.onChange(() => {
      timer ??= setTimeout(() => {
        timer = undefined;
        setVersion((v) => v + 1);
      }, TEXTS_REFRESH_MS);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [texts]);
  return version;
}

export function Palette({ notes, texts, commands, onOpen, onClose, keyHelp }: Props) {
  const [query, setQuery] = useState("");
  /** The chosen item, kept by key: results can change under it as more texts are read. */
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const listId = useId();
  const list = useRef<HTMLUListElement>(null);
  const textsVersion = useTextsVersion(texts);

  const items = useMemo<Item[]>(() => {
    const words = fold(query).split(/\s+/).filter(Boolean);
    const cmds = commands
      .filter((c) => (words.length === 0 ? !c.onlyWhenTyped : startsWords(fold(c.label), words)))
      .slice(0, MAX_COMMANDS)
      .map((c): Item => ({ kind: "command", key: `c:${c.id}`, command: c }));
    const found =
      words.length === 0
        ? notes.slice(0, RECENT).map((n) => ({ id: n.id, title: n.title, snippet: n.preview }))
        : searchNotes(query, notes, texts?.all ?? new Map());
    const hits = found.map((h): Item => ({ kind: "note", key: `n:${h.id}`, ...h }));
    return words.length === 0 ? [...cmds, ...hits] : [...hits, ...cmds];
    // `textsVersion` stands for texts read since, which React cannot see.
  }, [query, notes, texts, commands, textsVersion]);

  const at = items.length === 0 ? -1 : Math.max(0, items.findIndex((i) => i.key === activeKey));
  useEffect(() => setActiveKey(null), [query]);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [at]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    onClose();
    if (item.kind === "command") item.command.run();
    else onOpen(item.id);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return; // an input method is still composing the word
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length === 0) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActiveKey(items[(at + step + items.length) % items.length]!.key);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(items[at]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  const optionId = (i: number) => `${listId}-${i}`;
  const typed = query.trim() !== "";
  const heading = (kind: Item["kind"]) =>
    kind === "command" ? (typed ? "Lệnh" : "Lệnh nhanh") : typed ? "Kết quả ghi chú" : "Gần đây";

  return (
    <div className="overlay top" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Tìm ghi chú và lệnh">
        <div className="query">
          <Icon name="search" size={22} />
          <input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={at >= 0 ? optionId(at) : undefined}
            aria-autocomplete="list"
            aria-label="Tìm ghi chú, #tag hoặc lệnh"
            placeholder="Tìm ghi chú, #tag hoặc lệnh…"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <IconButton icon="close" label="Đóng" onClick={onClose} />
        </div>
        <ul id={listId} role="listbox" ref={list} aria-label="Kết quả">
          {items.map((item, i) => (
            <Fragment key={item.key}>
              {i === 0 || items[i - 1]!.kind !== item.kind ? (
                <li role="presentation" className="group">
                  {heading(item.kind)}
                </li>
              ) : null}
              <li
                id={optionId(i)}
                role="option"
                aria-selected={i === at}
                className={i === at ? "item on" : "item"}
                onMouseMove={() => i !== at && setActiveKey(item.key)}
                onMouseDown={(e) => e.preventDefault()} // keep typing in the box
                onClick={() => choose(item)}
              >
                <Icon name={item.kind === "command" ? item.command.icon : "note"} size={18} />
                {item.kind === "command" ? (
                  <>
                    <span className="title">{item.command.label}</span>
                    {item.command.hint ? <span className="preview">{item.command.hint}</span> : null}
                  </>
                ) : (
                  <>
                    <span className={item.title ? "title" : "title empty"}>{item.title || "Ghi chú trống"}</span>
                    {item.snippet ? <span className="preview">{item.snippet}</span> : null}
                  </>
                )}
              </li>
            </Fragment>
          ))}
        </ul>
        {items.length === 0 ? <p className="muted none">Không thấy ghi chú hay lệnh nào khớp.</p> : null}
        {keyHelp ? (
          <p className="keys" aria-hidden="true">
            <span>↑ ↓ Di chuyển</span>
            <span>Enter Mở</span>
            <span>Esc Đóng</span>
          </p>
        ) : (
          <p className="keys">Nhập để tìm ghi chú</p>
        )}
      </div>
    </div>
  );
}

/**
 * Ctrl+K search, in memory only: nothing about note text is written anywhere. "bo dau" finds
 * "bộ dấu": both sides are folded (lower case, Vietnamese marks and đ dropped). Every word of
 * the query must appear, in the title or the text; "#tag" words filter by tag.
 *
 * Note texts are read in the background (`NoteTexts`); until a note's text is read, its
 * title and preview from the list are searched.
 */
import * as Y from "yjs";
import type { LocalStore, UpdateFeed } from "./index.ts";
import { NOTES_INDEX_DOC, noteText, type NoteEntry } from "./notes.ts";

/** Each character's folded form, worked out once: notes use few distinct characters. */
const folds = new Map<string, string>();

function foldChar(c: string): string {
  let f = folds.get(c);
  if (f === undefined) {
    const base = c.toLocaleLowerCase("vi").normalize("NFD").replace(/\p{M}/gu, "");
    f = base === "đ" ? "d" : base;
    if (folds.size >= 4096) folds.clear(); // text in many scripts: keep the memo small
    folds.set(c, f);
  }
  return f;
}

/** "Bộ Dấu ĐẸP" → "bo dau dep". */
export function fold(s: string): string {
  let out = "";
  for (const c of s.normalize("NFC")) out += foldChar(c);
  return out;
}

const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** A note's text, with its folded form and where each folded character came from. */
export class FoldedText {
  readonly folded: string;
  /** For each folded UTF-16 unit, its index in `text`. */
  private readonly from: Uint32Array;
  readonly text: string;

  constructor(raw: string) {
    this.text = raw.normalize("NFC");
    let folded = "";
    const from: number[] = [];
    let i = 0;
    for (const c of this.text) {
      const f = foldChar(c);
      folded += f;
      for (let k = 0; k < f.length; k++) from.push(i);
      i += c.length;
    }
    this.folded = folded;
    this.from = Uint32Array.from(from);
  }

  /** About `around` characters of the text either side of folded position `at`, one line. */
  excerpt(at: number, around = 40): string {
    const pos = this.from[at] ?? 0;
    let start = Math.max(0, pos - around);
    let end = Math.min(this.text.length, pos + around);
    // Not in the middle of a character made of two UTF-16 units (emoji, rare CJK).
    if (isLowSurrogate(this.text.charCodeAt(start))) start += 1;
    if (end < this.text.length && isLowSurrogate(this.text.charCodeAt(end))) end -= 1;
    const body = this.text.slice(start, end).replace(/\s+/g, " ").trim();
    return `${start > 0 ? "…" : ""}${body}${end < this.text.length ? "…" : ""}`;
  }
}

export interface SearchHit {
  id: string;
  title: string;
  snippet: string;
}

const isWordChar = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** Where `word` starts in `hay` at the start of a word, else anywhere, else -1. */
function find(hay: string, word: string): { at: number; wordStart: boolean } | null {
  let at = hay.indexOf(word);
  const first = at;
  while (at >= 0) {
    if (!isWordChar(hay[at - 1])) return { at, wordStart: true };
    at = hay.indexOf(word, at + 1);
  }
  return first >= 0 ? { at: first, wordStart: false } : null;
}

/**
 * Notes that have every word of `query`, best first: words in the title (at its start, then
 * at a word start, then anywhere) above words only in the text; then pinned, then recent.
 */
export function searchNotes(
  query: string,
  notes: readonly NoteEntry[],
  texts: ReadonlyMap<string, FoldedText>,
  limit = 50,
): SearchHit[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const tags = words.filter((w) => w.startsWith("#") && w.length > 1).map((w) => w.slice(1));
  const plain = words.filter((w) => !w.startsWith("#"));
  if (tags.length === 0 && plain.length === 0) return [];

  const scored: { n: NoteEntry; inTitle: boolean; score: number; snippet: string }[] = [];
  for (const n of notes) {
    if (tags.length > 0) {
      const own = n.tags.map(fold);
      if (!tags.every((t) => own.some((o) => o.startsWith(t)))) continue;
    }
    const title = fold(n.title);
    const text = texts.get(n.id);
    // Not read yet: its title and preview, and the preview as the snippet.
    const hay = text ? text.folded : fold(`${n.title}\n${n.preview}`);
    let score = 0;
    let anyInTitle = false;
    let snippetAt = -1;
    let ok = true;
    for (const w of plain) {
      const inTitle = find(title, w);
      if (inTitle) {
        score += inTitle.at === 0 ? 30 : inTitle.wordStart ? 20 : 10;
        anyInTitle = true;
        continue;
      }
      const inText = find(hay, w);
      if (!inText) {
        ok = false;
        break;
      }
      score += inText.wordStart ? 3 : 1;
      if (snippetAt < 0) snippetAt = inText.at;
    }
    if (!ok) continue;
    scored.push({ n, inTitle: anyInTitle, score, snippet: text && snippetAt >= 0 ? text.excerpt(snippetAt) : n.preview });
  }
  scored.sort(
    (a, b) =>
      Number(b.inTitle) - Number(a.inTitle) ||
      b.score - a.score ||
      Number(b.n.pinned) - Number(a.n.pinned) || b.n.updatedAt - a.n.updatedAt,
  );
  return scored.slice(0, limit).map(({ n, snippet }) => ({ id: n.id, title: n.title, snippet }));
}

export interface NoteTextsOptions {
  /** Wait after the last stored edit of a note before reading it again. */
  reloadDelayMs?: number;
}

/**
 * The text of notes, read from the store and decrypted in memory, and read again a moment
 * after any window stores an edit to one of them. Reads run one at a time, in the order asked
 * for, so a later read of a note always lands after an earlier one.
 */
export class NoteTexts {
  private readonly texts = new Map<string, FoldedText>();
  private readonly wanted = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Set<() => void>();
  private unsubscribe: Promise<() => void> | null = null;
  /** The last read asked for; each read starts when the one before it is done. */
  private tail: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly reloadDelayMs: number;

  constructor(
    private readonly store: LocalStore,
    private readonly feed: UpdateFeed,
    opts: NoteTextsOptions = {},
  ) {
    this.reloadDelayMs = opts.reloadDelayMs ?? 1000;
  }

  get(id: string): FoldedText | undefined {
    return this.texts.get(id);
  }

  /** Every text read so far, for `searchNotes`. */
  get all(): ReadonlyMap<string, FoldedText> {
    return this.texts;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Reads the notes not read yet and from then on follows their edits; done when they are read. */
  async ensure(ids: readonly string[]): Promise<void> {
    if (this.stopped) return;
    this.unsubscribe ??= this.feed.subscribe((e) => {
      if (e.docId !== NOTES_INDEX_DOC && this.wanted.has(e.docId)) this.scheduleRead(e.docId);
    });
    await this.unsubscribe;
    for (const id of ids) {
      if (this.stopped) return;
      if (this.wanted.has(id)) continue;
      this.wanted.add(id);
      this.enqueue(id);
    }
    await this.tail;
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    void this.unsubscribe?.then((u) => u());
  }

  private enqueue(id: string): void {
    this.tail = this.tail.then(() => this.read(id)).catch(() => {});
  }

  private scheduleRead(id: string): void {
    if (this.stopped) return; // an edit heard while the feed is being left
    clearTimeout(this.timers.get(id));
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        this.enqueue(id);
      }, this.reloadDelayMs),
    );
  }

  private async read(id: string): Promise<void> {
    if (this.stopped) return;
    let text: string;
    try {
      const loaded = await this.store.loadDoc(id);
      const doc = new Y.Doc();
      doc.transact(() => {
        for (const u of [...(loaded.snapshot ? [loaded.snapshot] : []), ...loaded.updates]) Y.applyUpdate(doc, u);
      });
      text = noteText(doc);
      doc.destroy();
    } catch {
      return; // does not decrypt or cannot be read now: its title is still searchable
    }
    if (this.stopped) return;
    this.texts.set(id, new FoldedText(text));
    for (const l of this.listeners) l();
  }
}

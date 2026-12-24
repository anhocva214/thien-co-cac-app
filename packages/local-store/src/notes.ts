/**
 * The note list. Each note is its own Y.Doc; the list is one more Y.Doc (the "index") with
 * one Y.Map per note: title, preview, tags, pinned, createdAt, updatedAt, and deletedAt while
 * it is in the trash. The index is stored and encrypted like any note, so titles and tags
 * never reach the disk in plain text.
 *
 * The window editing a note keeps its entry up to date (`deriveMeta` of `noteText`); every
 * other window receives the change like any other update. One Y.Map per note means a pin in
 * one window and a new title from another both survive.
 */
import * as Y from "yjs";

/** Doc id of the index in the local store. */
export const NOTES_INDEX_DOC = "notes-index";
export const MAX_TITLE = 100;
export const MAX_PREVIEW = 140;
const MAX_TAGS = 20;
const MAX_TAG_LEN = 50;
const DAY_MS = 24 * 3600 * 1000;
/** How long a note stays in the trash before it is deleted for good. */
export const TRASH_DAYS = 30;
export const TRASH_MS = TRASH_DAYS * DAY_MS;

export interface NoteMeta {
  title: string;
  preview: string;
  /** Lower case, each once, in order of first use. */
  tags: string[];
}

export interface NoteEntry extends NoteMeta {
  id: string;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  /** When it went to the trash; absent while it is not there. */
  deletedAt?: number;
}

/** 15 random bytes, base64url: 20 characters the store accepts as a doc id. */
export function newNoteId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(15));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_");
}

/** Elements that sit inside a line of text rather than making a block of their own. */
const INLINE = new Set(["hardBreak"]);

function isTextBlock(e: Y.XmlElement): boolean {
  const children = e.toArray();
  return children.length === 0 || children.some((c) => c instanceof Y.XmlText || INLINE.has((c as Y.XmlElement).nodeName));
}

/** The characters only, without formatting (bold, links… are attributes in the delta). */
function textOf(t: Y.XmlText): string {
  let out = "";
  for (const op of t.toDelta() as { insert?: unknown }[]) if (typeof op.insert === "string") out += op.insert;
  return out;
}

function lineOf(e: Y.XmlElement): string {
  let out = "";
  for (const c of e.toArray()) {
    if (c instanceof Y.XmlText) out += textOf(c);
    else if (c instanceof Y.XmlElement && c.nodeName === "hardBreak") out += "\n";
  }
  return out;
}

function collect(nodes: readonly (Y.XmlElement | Y.XmlText | Y.XmlHook)[], lines: string[]): void {
  for (const n of nodes) {
    if (n instanceof Y.XmlText) lines.push(textOf(n));
    else if (n instanceof Y.XmlElement) {
      if (isTextBlock(n)) lines.push(lineOf(n));
      else collect(n.toArray(), lines);
    }
  }
}

/** The note's text as the editor stores it (fragment "default"), one block per line. */
export function noteText(doc: Y.Doc): string {
  const lines: string[] = [];
  collect(doc.getXmlFragment("default").toArray(), lines);
  return lines.join("\n");
}

function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  let head = s.slice(0, max - 1);
  // Do not leave half of a surrogate pair (emoji, rare CJK) at the end.
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  return `${head}…`;
}

/** "#tag" at the start of a line or after a space or bracket, with at least one letter. */
const TAG = /(?<![^\s([])#([\p{L}\p{M}\p{N}_-]+)/gu;

/** Every #tag in a text: where it starts, how long it is there, and the name it is filed under. */
export function* findTags(text: string): Generator<{ at: number; length: number; tag: string }> {
  for (const m of text.matchAll(TAG)) {
    const tag = m[1]!.normalize("NFC").toLocaleLowerCase("vi");
    if (/\p{L}/u.test(tag) && tag.length <= MAX_TAG_LEN) yield { at: m.index, length: m[0].length, tag };
  }
}

/** Title = first line with text; preview = the lines after it; tags = every #tag. */
export function deriveMeta(text: string): NoteMeta {
  const lines = text.split("\n").map((l) => l.replace(/\s+/g, " ").trim());
  const first = lines.findIndex((l) => l !== "");
  if (first < 0) return { title: "", preview: "", tags: [] };
  let preview = "";
  for (const l of lines.slice(first + 1)) {
    if (!l) continue;
    preview = preview ? `${preview} ${l}` : l;
    if (preview.length > MAX_PREVIEW) break;
  }
  const tags: string[] = [];
  for (const { tag } of findTags(text.normalize("NFC"))) {
    if (tags.includes(tag)) continue;
    tags.push(tag);
    if (tags.length === MAX_TAGS) break;
  }
  return { title: cut(lines[first]!, MAX_TITLE), preview: cut(preview, MAX_PREVIEW), tags };
}

function notesMap(index: Y.Doc): Y.Map<unknown> {
  return index.getMap<unknown>("notes");
}

function entryOf(index: Y.Doc, id: string, now: number): Y.Map<unknown> {
  const notes = notesMap(index);
  const found = notes.get(id);
  if (found instanceof Y.Map) return found;
  const entry = new Y.Map<unknown>();
  notes.set(id, entry);
  entry.set("title", "");
  entry.set("preview", "");
  entry.set("tags", []);
  entry.set("pinned", false);
  entry.set("createdAt", now);
  entry.set("updatedAt", now);
  return entry;
}

/** A new, empty note at the top of the unpinned ones. */
export function addNote(index: Y.Doc, id: string, now: number): void {
  index.transact(() => entryOf(index, id, now));
}

/**
 * Stores what the note now says. Writes nothing, and keeps its place in the list, when
 * title, preview and tags are unchanged; returns whether anything was written. A note with
 * no entry yet (edited in another window first, or from before the list) gets one.
 */
export function updateMeta(index: Y.Doc, id: string, meta: NoteMeta, now: number): boolean {
  const existing = notesMap(index).get(id);
  if (
    existing instanceof Y.Map &&
    existing.get("title") === meta.title &&
    existing.get("preview") === meta.preview &&
    JSON.stringify(existing.get("tags")) === JSON.stringify(meta.tags)
  ) {
    return false;
  }
  index.transact(() => {
    const entry = entryOf(index, id, now);
    if (entry.get("title") !== meta.title) entry.set("title", meta.title);
    if (entry.get("preview") !== meta.preview) entry.set("preview", meta.preview);
    if (JSON.stringify(entry.get("tags")) !== JSON.stringify(meta.tags)) entry.set("tags", meta.tags);
    entry.set("updatedAt", now);
  });
  return true;
}

export function setPinned(index: Y.Doc, id: string, pinned: boolean): void {
  const entry = notesMap(index).get(id);
  if (entry instanceof Y.Map && entry.get("pinned") !== pinned) entry.set("pinned", pinned);
}

/** Moves a note to the trash (no-op if it is not listed or already there). */
export function trashNote(index: Y.Doc, id: string, now: number): void {
  const entry = notesMap(index).get(id);
  if (entry instanceof Y.Map && deletedAtOf(entry) === undefined) entry.set("deletedAt", now);
}

/** Takes a note out of the trash, back where it was; returns whether it was in the trash. */
export function restoreNote(index: Y.Doc, id: string): boolean {
  const entry = notesMap(index).get(id);
  if (!(entry instanceof Y.Map) || !entry.has("deletedAt")) return false;
  entry.delete("deletedAt");
  return true;
}

export function removeNote(index: Y.Doc, id: string): void {
  notesMap(index).delete(id);
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * Takes a note this window sees as empty off the list, unless the list already has text for
 * it (another window typed into it and that arrived first). Returns whether it was removed.
 */
export function removeIfEmpty(index: Y.Doc, id: string): boolean {
  const entry = notesMap(index).get(id);
  if (!(entry instanceof Y.Map) || str(entry.get("title")) !== "" || str(entry.get("preview")) !== "") return false;
  notesMap(index).delete(id);
  return true;
}

/**
 * Calls `onRemoved` each time the entry of `id` goes away, here or in an update from another
 * window. A removal wins over edits made at the same time inside the entry, so the window
 * that holds the note's text must put it back.
 */
export function watchRemoval(index: Y.Doc, id: string, onRemoved: () => void): () => void {
  const notes = notesMap(index);
  const observer = (event: Y.YMapEvent<unknown>) => {
    if (event.keysChanged.has(id) && !notes.has(id)) onRemoved();
  };
  notes.observe(observer);
  return () => notes.unobserve(observer);
}
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** A trash time that is not a real time counts as not in the trash: never purged by mistake. */
function deletedAtOf(v: Y.Map<unknown>): number | undefined {
  const d = v.get("deletedAt");
  return typeof d === "number" && Number.isFinite(d) && d > 0 ? d : undefined;
}

function toEntry(id: string, v: Y.Map<unknown>): NoteEntry {
  const tags = v.get("tags");
  const entry: NoteEntry = {
    id,
    title: str(v.get("title")),
    preview: str(v.get("preview")),
    tags: Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [],
    pinned: v.get("pinned") === true,
    createdAt: num(v.get("createdAt")),
    updatedAt: num(v.get("updatedAt")),
  };
  const deletedAt = deletedAtOf(v);
  if (deletedAt !== undefined) entry.deletedAt = deletedAt;
  return entry;
}

/** The entry of `id`, in the trash or not; null if not listed. */
export function getNote(index: Y.Doc, id: string): NoteEntry | null {
  const v = notesMap(index).get(id);
  return v instanceof Y.Map ? toEntry(id, v) : null;
}

function entries(index: Y.Doc): NoteEntry[] {
  const out: NoteEntry[] = [];
  notesMap(index).forEach((v, id) => {
    if (v instanceof Y.Map) out.push(toEntry(id, v));
  });
  return out;
}

/** Notes in the trash, the most recently trashed first. */
export function listTrash(index: Y.Doc): NoteEntry[] {
  return entries(index)
    .filter((n) => n.deletedAt !== undefined)
    .sort((a, b) => b.deletedAt! - a.deletedAt! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Notes trashed at or before `before`. */
export function expiredTrash(index: Y.Doc, before: number): string[] {
  return entries(index)
    .filter((n) => n.deletedAt !== undefined && n.deletedAt <= before)
    .map((n) => n.id);
}

/** Whole days before a note in the trash is deleted for good (0: due now); null if not trashed. */
export function trashDaysLeft(n: NoteEntry, now: number): number | null {
  if (n.deletedAt === undefined) return null;
  return Math.max(0, Math.ceil((n.deletedAt + TRASH_MS - now) / DAY_MS));
}

/** Notes not in the trash: pinned first, then the most recently changed. With `tag`, only notes that have it. */
export function listNotes(index: Y.Doc, tag?: string): NoteEntry[] {
  const out = entries(index).filter((n) => n.deletedAt === undefined && (tag === undefined || n.tags.includes(tag)));
  return out.sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** When a note was last changed, as lists show it, in this machine's time: "Hôm nay, 09:15", "Hôm qua", "23 thg 12". */
export function editedLabel(at: number, now: number): string {
  const d = new Date(at);
  const today = new Date(now);
  const same = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const two = (n: number) => String(n).padStart(2, "0");
  if (same(d, today)) return `Hôm nay, ${two(d.getHours())}:${two(d.getMinutes())}`;
  if (same(d, new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1))) return "Hôm qua";
  const day = `${d.getDate()} thg ${d.getMonth() + 1}`;
  return d.getFullYear() === today.getFullYear() ? day : `${day}, ${d.getFullYear()}`;
}

/** Every tag in `notes`, most used first. */
export function allTags(notes: NoteEntry[]): { tag: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const n of notes) for (const t of n.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "vi"));
}

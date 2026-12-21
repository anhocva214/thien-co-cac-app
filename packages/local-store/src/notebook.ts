/**
 * One window's notes: the list (index) and the notes open in it.
 *
 * - One LocalDoc per note in a window, shared by whoever asks for it; closed after the last
 *   `leave`, and only once nothing in it waits to be written. Going back to a note that is
 *   still open (its last edits not stored yet) gives that same copy back: a fresh copy from
 *   the store would lack those edits.
 * - While a note is open here, edits typed here keep its list entry up to date; leaving it
 *   writes the entry at once, or takes the note off the list if it has no text.
 * - Notes left but not closed yet still report how saving goes (`onLeftState`), and count in
 *   `hasUnsaved`, so a window never closes over edits it could not write.
 * - Notes in the trash for 30 days are deleted for good (`purgeTrash`), unless open here; one
 *   being deleted cannot be restored or opened meanwhile.
 */
import { LocalDoc, STORED_ORIGIN, type LocalDocOptions, type SaveState } from "./doc.ts";
import { LocalStoreError, type LocalStore, type UpdateFeed } from "./index.ts";
import {
  NOTES_INDEX_DOC,
  TRASH_MS,
  deriveMeta,
  expiredTrash,
  getNote,
  noteText,
  removeIfEmpty,
  removeNote,
  restoreNote,
  updateMeta,
  watchRemoval,
} from "./notes.ts";

export interface Save {
  state: SaveState;
  code?: string;
}

const SAVED: Save = { state: "saved" };
const RANK: Record<SaveState, number> = { saved: 0, pending: 1, error: 2 };

/** The one that needs the user's attention most: error, then pending, then saved. */
export function worstSave(a: Save, b: Save): Save {
  return RANK[b.state] > RANK[a.state] ? b : a;
}

export interface NotebookOptions {
  /** How saving the list goes. */
  onIndexState?: (s: Save) => void;
  /** How saving goes for notes left but not closed yet (the worst of them). */
  onLeftState?: (s: Save) => void;
  /** Wait after the last edit typed here before the list entry is written. */
  metaDelayMs?: number;
  now?: () => number;
  /** For every LocalDoc opened (tests use short delays). */
  doc?: Omit<LocalDocOptions, "onState">;
}

interface Open {
  id: string;
  doc: LocalDoc | null;
  opening: Promise<LocalDoc> | null;
  /** How many have it open here; 0 once left. */
  refs: number;
  onState: ((s: Save) => void) | null;
  save: Save;
  /** Edited here since its list entry was last written. */
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Stops watching it, while it is open here. */
  unwatch: (() => void) | null;
  /** Deleted for good from the trash (by any window): its entry is never written again. */
  purged: boolean;
  /** A close under way: true once closed for good. */
  closing: Promise<boolean> | null;
}

export class Notebook {
  private readonly open = new Map<string, Open>();
  /** Notes whose data is being deleted now. */
  private readonly purging = new Set<string>();
  private readonly metaDelayMs: number;
  private readonly now: () => number;

  private constructor(
    private readonly store: LocalStore,
    private readonly feed: UpdateFeed,
    readonly index: LocalDoc,
    private readonly opts: NotebookOptions,
  ) {
    this.metaDelayMs = opts.metaDelayMs ?? 300;
    this.now = opts.now ?? Date.now;
  }

  static async open(store: LocalStore, feed: UpdateFeed, opts: NotebookOptions = {}): Promise<Notebook> {
    const index = await LocalDoc.open(store, feed, NOTES_INDEX_DOC, {
      ...opts.doc,
      onState: (state, e) => opts.onIndexState?.({ state, code: e?.code }),
    });
    return new Notebook(store, feed, index, opts);
  }

  /** Notes this window still holds, left ones not closed yet included. */
  get openCount(): number {
    return this.open.size;
  }

  /**
   * The note to edit here. `onState` hears how saving it goes until it is left. Each call
   * needs one `leave`.
   */
  async openNote(id: string, onState: (s: Save) => void): Promise<LocalDoc> {
    if (this.purging.has(id)) throw new LocalStoreError("not_found");
    for (;;) {
      const o = this.open.get(id);
      if (!o) break;
      if (o.closing) {
        await o.closing; // closed: open it again from the store; not closed: take it back
        continue;
      }
      o.refs += 1;
      o.onState = onState;
      if (o.refs === 1) this.reportLeft();
      const doc = o.doc ?? (await o.opening!);
      this.watch(o);
      onState(o.save);
      return doc;
    }
    const o: Open = {
      id,
      doc: null,
      opening: null,
      refs: 1,
      onState,
      save: SAVED,
      dirty: false,
      timer: undefined,
      unwatch: null,
      purged: false,
      closing: null,
    };
    this.open.set(id, o);
    o.opening = LocalDoc.open(this.store, this.feed, id, {
      ...this.opts.doc,
      onState: (state, e) => this.onDocState(o, { state, code: e?.code }),
    });
    try {
      o.doc = await o.opening;
    } catch (e) {
      this.open.delete(id);
      throw e;
    }
    o.opening = null;
    this.watch(o);
    return o.doc;
  }

  /** Done with a note `openNote` gave: writes its entry and edits, closes it once stored. */
  leave(doc: LocalDoc): void {
    const o = this.open.get(doc.docId);
    if (!o || o.doc !== doc || o.refs === 0) return;
    o.refs -= 1;
    if (o.refs > 0) return;
    this.syncMeta(o, true);
    o.unwatch?.();
    o.unwatch = null;
    o.onState = null;
    this.reportLeft();
    if (doc.hasUnsaved) void doc.flush().then(() => this.tryClose(o));
    else this.tryClose(o);
  }

  /**
   * Writes the list entries of the notes open here now. `leaving`: as if they were left
   * (the window is closing), so an empty one comes off the list.
   */
  syncAll(leaving: boolean): void {
    for (const o of this.open.values()) if (o.refs > 0 && o.doc) this.syncMeta(o, leaving);
  }

  /** Writes everything gathered, in every note this window holds and in the list. */
  async flushAll(): Promise<void> {
    await Promise.all([this.index, ...[...this.open.values()].map((o) => o.doc)].map((d) => d?.flush()));
  }

  /** True while anything in this window is not known to be stored. */
  hasUnsaved(): boolean {
    return this.index.hasUnsaved || [...this.open.values()].some((o) => o.doc?.hasUnsaved);
  }

  /** Lists `id`, the one note from before there was a list, once, if it has text. */
  async adoptLegacy(id: string): Promise<void> {
    const flags = this.index.doc.getMap<unknown>("app");
    if (flags.get("legacyAdopted") === true) return;
    const legacy = await LocalDoc.open(this.store, this.feed, id, this.opts.doc).catch(() => null);
    if (!legacy) return;
    const meta = deriveMeta(noteText(legacy.doc));
    this.index.doc.transact(() => {
      if (meta.title) updateMeta(this.index.doc, id, meta, this.now());
      flags.set("legacyAdopted", true);
    });
    await legacy.close().catch(() => {});
  }

  /** True once a note open here was deleted for good from the trash (here or in another window). */
  isPurged(id: string): boolean {
    return this.open.get(id)?.purged === true;
  }

  /** Takes a note out of the trash; false if it is not there or is being deleted. */
  restore(id: string): boolean {
    if (this.purging.has(id)) return false;
    return restoreNote(this.index.doc, id);
  }

  /**
   * Deletes for good the notes in the trash for 30 days or more, except those open here:
   * first their data, then their entry, so a failure leaves them in the trash for next time.
   * Returns the ids deleted.
   */
  async purgeTrash(): Promise<string[]> {
    const due = expiredTrash(this.index.doc, this.now() - TRASH_MS).filter(
      (id) => id !== NOTES_INDEX_DOC && !this.open.has(id) && !this.purging.has(id),
    );
    const done: string[] = [];
    for (const id of due) this.purging.add(id);
    for (const id of due) {
      try {
        await this.store.purgeDoc(id);
        removeNote(this.index.doc, id);
        done.push(id);
      } catch {
        // stays in the trash: tried again next time
      } finally {
        this.purging.delete(id);
      }
    }
    return done;
  }

  /** Stops saving the list (the window is going away). */
  close(): Promise<void> {
    return this.index.close().catch(() => {});
  }

  private watch(o: Open): void {
    const doc = o.doc;
    if (o.unwatch || !doc) return;
    const onUpdate = (_u: Uint8Array, origin: unknown) => {
      // Edits from other windows arrive as stored updates: that window writes their entry.
      if (origin === STORED_ORIGIN) return;
      o.dirty = true;
      clearTimeout(o.timer);
      o.timer = setTimeout(() => this.syncMeta(o, false), this.metaDelayMs);
    };
    doc.doc.on("update", onUpdate);
    // Whether the entry was in the trash when last seen: once removed it cannot be read.
    let trashed = getNote(this.index.doc, o.id)?.deletedAt !== undefined;
    const onIndex = () => {
      const entry = getNote(this.index.doc, o.id);
      if (entry) trashed = entry.deletedAt !== undefined;
    };
    this.index.doc.on("update", onIndex);
    const stopWatch = watchRemoval(this.index.doc, o.id, () => {
      // Taken off from the trash: deleted for good, its data is gone. Leave it gone.
      if (trashed) {
        o.purged = true;
        return;
      }
      // Another window took it off the list as empty while this one has text in it.
      const meta = deriveMeta(noteText(doc.doc));
      if (o.refs > 0 && meta.title !== "") updateMeta(this.index.doc, o.id, meta, this.now());
    });
    o.unwatch = () => {
      clearTimeout(o.timer);
      doc.doc.off("update", onUpdate);
      this.index.doc.off("update", onIndex);
      stopWatch();
    };
  }

  private syncMeta(o: Open, leaving: boolean): void {
    if (!o.doc || o.purged) return;
    clearTimeout(o.timer);
    const meta = deriveMeta(noteText(o.doc.doc));
    if (leaving && meta.title === "") {
      // Emptied here: say so first, so the entry is not kept for its old text. Never typed
      // into here: remove it only if the list has no text for it from another window either.
      if (o.dirty) updateMeta(this.index.doc, o.id, meta, this.now());
      removeIfEmpty(this.index.doc, o.id);
    } else {
      updateMeta(this.index.doc, o.id, meta, this.now());
    }
    o.dirty = false;
  }

  private onDocState(o: Open, s: Save): void {
    o.save = s;
    if (o.refs > 0) return o.onState?.(s);
    this.reportLeft();
    this.tryClose(o);
  }

  private tryClose(o: Open): void {
    const doc = o.doc;
    if (o.refs > 0 || o.closing || !doc || doc.hasUnsaved) return;
    o.closing = doc.close().then(
      () => {
        this.open.delete(o.id);
        this.reportLeft();
        return true;
      },
      () => {
        // Still unsaved: it keeps retrying, and its next "saved" tries again.
        o.closing = null;
        return false;
      },
    );
  }

  private reportLeft(): void {
    let s = SAVED;
    for (const o of this.open.values()) if (o.refs === 0) s = worstSave(s, o.save);
    this.opts.onLeftState?.(s);
  }
}

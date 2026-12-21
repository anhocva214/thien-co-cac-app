/**
 * One note's Y.Doc kept in the local store, and in step with every other window that has the
 * same note open.
 *
 * - Edits are gathered for `flushMs`, merged, and appended as one encrypted update.
 * - Every append, from any window, is announced on the feed; each window applies the ones it
 *   does not have yet (Yjs ignores what it already has, so its own come back harmlessly).
 * - Once `compactAfter` updates were written, the log is folded into a snapshot. The snapshot
 *   is always rebuilt from a fresh `loadDoc`, never from this window's live doc, so updates
 *   another window wrote meanwhile are either in it or kept after it.
 */
import * as Y from "yjs";
import { LocalStoreError, type Bytes, type LocalStore, type UpdateFeed } from "./index.ts";

/** Origin of updates that came from storage (this or another window): never written back. */
export const STORED_ORIGIN: unique symbol = Symbol("ghichu/local-store/stored");

export type SaveState = "saved" | "pending" | "error";

export interface LocalDocOptions {
  /** How long edits are gathered before one write. */
  flushMs?: number;
  /** Fold the log into a snapshot once at least this many updates are stored. */
  compactAfter?: number;
  /** Wait before writing again after a failed write. */
  retryMs?: number;
  /** `error` comes with the reason; unsaved edits are kept and retried. */
  onState?: (state: SaveState, error?: LocalStoreError) => void;
}

const DEFAULTS = { flushMs: 300, compactAfter: 200, retryMs: 2000 };

function toStoreError(e: unknown): LocalStoreError {
  return e instanceof LocalStoreError ? e : new LocalStoreError("storage_error");
}

function applyAll(doc: Y.Doc, updates: Bytes[]): void {
  doc.transact(() => {
    for (const u of updates) Y.applyUpdate(doc, u, STORED_ORIGIN);
  }, STORED_ORIGIN);
}

export class LocalDoc {
  readonly doc = new Y.Doc();
  private readonly opts: typeof DEFAULTS & Pick<LocalDocOptions, "onState">;
  private pending: Bytes[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Writes and compactions run one at a time, in order. */
  private chain: Promise<void> = Promise.resolve();
  private written = 0;
  private state: SaveState = "saved";
  private lastError: LocalStoreError | null = null;
  private lastWriteFailed = false;
  private writing = false;
  /** Another window's update did not decrypt: this window is missing an edit until reopened. */
  private broken: LocalStoreError | null = null;
  private closed = false;
  private unwatch: () => void = () => {};

  private constructor(
    private readonly store: LocalStore,
    readonly docId: string,
    opts: LocalDocOptions,
  ) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  /**
   * Starts listening before loading, so an update another window appends while this one
   * loads is applied too. Fails like `loadDoc` (for example `corrupt`), and then nothing
   * keeps listening.
   */
  static async open(store: LocalStore, feed: UpdateFeed, docId: string, opts: LocalDocOptions = {}): Promise<LocalDoc> {
    const d = new LocalDoc(store, docId, opts);
    let early: Bytes[] | null = [];
    d.unwatch = await store.watchDoc(
      feed,
      docId,
      (u) => (early ? early.push(u) : applyAll(d.doc, [u])),
      (e) => {
        d.broken = e;
        d.setState("error", e);
      },
    );
    let stored: number;
    try {
      const loaded = await store.loadDoc(docId);
      applyAll(d.doc, [...(loaded.snapshot ? [loaded.snapshot] : []), ...loaded.updates, ...early]);
      stored = loaded.updates.length;
    } catch (e) {
      d.unwatch();
      throw e;
    }
    early = null;
    d.doc.on("update", d.onLocalUpdate);
    if (stored >= d.opts.compactAfter) d.enqueue(() => d.compactNow());
    return d;
  }

  get saveState(): SaveState {
    return this.state;
  }

  /** True while any edit is not known to be stored: waiting, or in a write not yet done. */
  get hasUnsaved(): boolean {
    return this.pending.length > 0 || this.writing;
  }

  /** Writes what is gathered now instead of after `flushMs` (window hidden, closing). */
  flush(): Promise<void> {
    this.clearTimer();
    return this.enqueue(() => this.writePending());
  }

  /**
   * Writes what is left, then stops saving and listening. Rejects, and stays open and
   * retrying, if edits are still unsaved: the caller must not drop the note then.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    // Edits typed while a write runs land in `pending` again, so write until none are left.
    for (let i = 0; i < 3 && (this.pending.length > 0 || i === 0); i++) await this.flush();
    if (this.pending.length > 0) {
      // Either the last write failed, or typing went on through every write.
      throw (this.lastWriteFailed && this.lastError) || new LocalStoreError("unsaved_edits");
    }
    this.closed = true;
    this.clearTimer();
    this.doc.off("update", this.onLocalUpdate);
    this.unwatch();
  }

  private readonly onLocalUpdate = (update: Bytes, origin: unknown): void => {
    if (origin === STORED_ORIGIN || this.closed) return;
    this.pending.push(update);
    if (this.state !== "error") this.setState("pending");
    this.schedule(this.opts.flushMs);
  };

  private schedule(ms: number): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, ms);
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(job, job);
    return this.chain;
  }

  private async writePending(): Promise<void> {
    if (this.pending.length === 0) return;
    const batch = this.pending;
    this.pending = [];
    const merged = batch.length === 1 ? batch[0]! : Y.mergeUpdates(batch);
    this.writing = true;
    try {
      await this.store.appendUpdate(this.docId, merged);
    } catch (e) {
      // Keep the edits, in order, ahead of anything typed meanwhile, and try again later.
      this.pending.unshift(merged);
      this.writing = false;
      this.lastWriteFailed = true;
      this.setState("error", toStoreError(e));
      this.schedule(this.opts.retryMs);
      return;
    }
    this.writing = false;
    this.lastWriteFailed = false;
    this.written += 1;
    if (this.pending.length === 0) this.setState("saved");
    if (this.written >= this.opts.compactAfter) await this.compactNow();
  }

  private async compactNow(): Promise<void> {
    this.written = 0;
    try {
      const fresh = await this.store.loadDoc(this.docId);
      if (fresh.lastId === 0) return;
      const scratch = new Y.Doc();
      applyAll(scratch, [...(fresh.snapshot ? [fresh.snapshot] : []), ...fresh.updates]);
      const snapshot = Y.encodeStateAsUpdate(scratch);
      scratch.destroy();
      await this.store.compact(this.docId, snapshot, fresh.lastId);
    } catch (e) {
      // Another window compacted first: nothing is lost, the log is already short.
      const code = toStoreError(e).code;
      if (code === "stale_compaction" || code === "unknown_update") return;
      this.setState("error", toStoreError(e));
    }
  }

  private setState(state: SaveState, error?: LocalStoreError): void {
    if (error) this.lastError = error;
    // A later successful write must not hide that this window missed an edit.
    if (state === "saved" && this.broken) {
      state = "error";
      error = this.broken;
    }
    if (state === this.state && !error) return;
    this.state = state;
    this.opts.onState?.(state, error);
  }
}

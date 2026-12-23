/**
 * Keeps every note on this device in step with the account's other devices.
 *
 * It sits beside the windows, not between them and their notes: it opens its own copy of each
 * document from the local store, sends what any window writes there, and writes what other
 * devices send, which every window then receives like an edit from another window. Without it
 * (signed out, offline) the app works the same. One engine runs per app, in the main window.
 *
 * For each document it remembers, encrypted in the local store, how far it has read from the
 * server and what the server is known to have. A start then fetches only what is newer and
 * sends only what was written meanwhile. Losing or distrusting that record costs a full
 * exchange, never a note: Yjs ignores what it already has.
 *
 * Ids and keys on the server derive from the account's master key (deriveNoteSecrets), so a
 * device learns of a note from the note list alone, itself a document synced like the others.
 *
 * Only an account's own devices have these keys, so an update that decrypts came from one of
 * them. Checking which device signed it matters once notes are shared between accounts.
 */
import * as Y from "yjs";
import { deriveNoteSecrets, initCrypto, toBase64, wrapDocKey, type AccountKeys, type KeyPair } from "@ghichu/crypto";
import { LocalStoreError, isValidDocId, type Bytes, type LocalStore, type UpdateFeed } from "@ghichu/local-store";
import { LocalDoc } from "@ghichu/local-store/doc";
import { NOTES_INDEX_DOC, deriveMeta, getNote, listNotes, listTrash, noteText, updateMeta } from "@ghichu/local-store/notes";
import { NoteSync, RelayClient, RelayError } from "@ghichu/sync-client";

export type EndReason = "signed_out" | "revoked" | "outdated";

export interface SyncStatus {
  /** `offline` retries by itself; `ended` does not: the user has to sign in or update the app. */
  state: "connecting" | "syncing" | "synced" | "offline" | "ended";
  ended?: EndReason;
  /** Documents not known to be the same here and on the server. */
  waiting: number;
  /** Notes that cannot sync, by local id. The others go on. */
  problems: { id: string; code: string }[];
}

export interface EngineIdentity {
  sessionToken: string;
  device: KeyPair;
  keys: AccountKeys;
}

export interface EngineOptions {
  store: LocalStore;
  feed: UpdateFeed;
  /** The server's WebSocket address. */
  url: string;
  identity: EngineIdentity;
  onStatus?: (s: SyncStatus) => void;
  /** Delays, shortened in tests. */
  timing?: Partial<Timing>;
}

interface Timing {
  /** First wait before connecting again; doubles up to `retryMaxMs`. */
  retryMs: number;
  retryMaxMs: number;
  /** How often a quiet connection is checked, and how long the answer may take. */
  heartbeatMs: number;
  heartbeatTimeoutMs: number;
  /** Wait after a change before the position is saved. */
  persistMs: number;
  /** Wait after a note left the list before deciding what that means for its text. */
  removalMs: number;
  /** Wait after another device's edit before this one corrects the list entry. */
  metaMs: number;
}

const TIMING: Timing = {
  retryMs: 1000,
  retryMaxMs: 30_000,
  heartbeatMs: 25_000,
  heartbeatTimeoutMs: 10_000,
  persistMs: 1000,
  removalMs: 3000,
  metaMs: 5000,
};

/** One generation of content per note for now; a compacted history would start another. */
const SNAPSHOT_ID = "snapshot-0";
/** Documents opened from the local store at once. */
const OPENING_AT_ONCE = 8;
const RECORD_VERSION = 1;
const RECORD_PREFIX = "sync-";
const OWNER_RECORD = `${RECORD_PREFIX}owner`;
/** Notes that left the list and wait for `removed` to decide, as JSON [id, was in the trash][]. */
const LEFT_RECORD = `${RECORD_PREFIX}left`;
/** A slow link's heartbeat may take up to this many times longer before it counts as dead. */
const MAX_PATIENCE = 8;

/** Note ids have 20 characters; the 37 of a position record and the other records are not notes. */
function isNoteId(id: string): boolean {
  return isValidDocId(id) && id !== NOTES_INDEX_DOC && id !== OWNER_RECORD && id !== LEFT_RECORD && !/^sync-[A-Za-z0-9_-]{32}$/.test(id);
}

interface Position {
  seq: number;
  /** What the server is known to have. */
  known: Y.Snapshot;
}

function encodePosition(seq: number, known: Y.Snapshot): Bytes {
  const snap = Y.encodeSnapshot(known);
  const out = new Uint8Array(9 + snap.length);
  out[0] = RECORD_VERSION;
  new DataView(out.buffer).setBigUint64(1, BigInt(seq));
  out.set(snap, 9);
  return out;
}

function decodePosition(raw: Bytes | null): Position | null {
  if (!raw || raw.length < 10 || raw[0] !== RECORD_VERSION) return null;
  try {
    const seq = Number(new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(1));
    return Number.isSafeInteger(seq) ? { seq, known: Y.decodeSnapshot(raw.slice(9)) } : null;
  } catch {
    return null;
  }
}

function decodeLeft(raw: Bytes | null): Map<string, boolean> {
  try {
    const list = JSON.parse(new TextDecoder().decode(raw ?? new Uint8Array())) as unknown;
    return new Map((Array.isArray(list) ? (list as [string, unknown][]) : []).filter(([id]) => isNoteId(id)).map(([id, t]) => [id, t === true]));
  } catch {
    return new Map();
  }
}

/** Whether `doc` still holds everything the position says was synced (false once purged). */
function holds(doc: Y.Snapshot, known: Y.Snapshot): boolean {
  for (const [client, clock] of known.sv) if ((doc.sv.get(client) ?? 0) < clock) return false;
  return true;
}

interface Synced {
  id: string;
  record: string;
  local: LocalDoc;
  sync: NoteSync;
  persistTimer?: ReturnType<typeof setTimeout>;
  metaTimer?: ReturnType<typeof setTimeout>;
  /** The position last saved, to write only real changes. */
  saved: Bytes | null;
  problem: string | null;
}

export class SyncEngine {
  private readonly client: RelayClient;
  private readonly timing: Timing;
  private readonly synced = new Map<string, Synced>();
  private readonly opening = new Set<string>();
  private toOpen: string[] = [];
  /** Notes that could not be opened from the local store: not tried again until the next start. */
  private readonly broken = new Map<string, string>();
  private readonly removals = new Map<string, ReturnType<typeof setTimeout>>();
  /** Whether each listed note was in the trash when last seen: once off the list, it cannot be read. */
  private readonly trashed = new Map<string, boolean>();
  /** What LEFT_RECORD holds: quitting before the decision must not lose the note. */
  private left = new Map<string, boolean>();
  private leftSaved: Promise<void> = Promise.resolve();
  /** Each document's last position on the server, as of the last connection. */
  private serverSeqs = new Map<string, number>();
  private index!: Synced;
  private everConnected = false;
  private failed = false;
  private endedBy: EndReason | null = null;
  private stopped = false;
  private wake: (() => void) | null = null;
  private attempt = 0;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private checking = false;
  private patience = 1;
  private statusQueued = false;
  private reconcileQueued = false;

  private constructor(private readonly opts: EngineOptions) {
    this.timing = { ...TIMING, ...opts.timing };
    this.client = new RelayClient(opts.url, opts.identity.device, { sessionToken: opts.identity.sessionToken });
  }

  /** Opens the note list and starts connecting. Rejects only if the list cannot be opened. */
  static async start(opts: EngineOptions): Promise<SyncEngine> {
    await initCrypto();
    const e = new SyncEngine(opts);
    e.index = await e.open(NOTES_INDEX_DOC);
    e.synced.set(NOTES_INDEX_DOC, e.index);
    e.index.local.doc.on("update", e.reconcileSoon);
    e.left = decodeLeft(await opts.store.getRecord(LEFT_RECORD).catch(() => null));
    for (const [id, trashed] of e.left) {
      e.trashed.set(id, trashed);
      e.toOpen.push(id);
    }
    e.reconcile();
    void e.run();
    e.heartbeat = setInterval(() => void e.check(), e.timing.heartbeatMs);
    return e;
  }

  get status(): SyncStatus {
    const problems = [...this.broken].map(([id, code]) => ({ id, code }));
    let waiting = this.opening.size + this.toOpen.length;
    for (const s of this.synced.values()) {
      if (!s.sync.settled) waiting += 1;
      if (s.problem) problems.push({ id: s.id, code: s.problem });
    }
    if (this.endedBy) return { state: "ended", ended: this.endedBy, waiting, problems };
    if (!this.client.online) return { state: this.failed || this.everConnected ? "offline" : "connecting", waiting, problems };
    return { state: waiting === 0 ? "synced" : "syncing", waiting, problems };
  }

  /** Connects now instead of at the next retry (the network is back, the user asked). */
  reconnectNow(): void {
    this.attempt = 0;
    this.patience = 1; // someone is looking: a dead link must not take a minute to notice
    if (this.client.online) void this.check();
    else this.wake?.();
  }

  /** Stops syncing. What was not sent stays in the local store and goes at the next start. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.heartbeat);
    for (const t of this.removals.values()) clearTimeout(t);
    this.index.local.doc.off("update", this.reconcileSoon);
    this.toOpen = [];
    this.wake?.();
    this.client.abandon();
    await Promise.all([...[...this.synced.values()].map((s) => this.release(s)), this.leftSaved]);
  }

  // ---- connection -------------------------------------------------------------------------

  private async run(): Promise<void> {
    while (!this.stopped) {
      let code: string | null = null;
      try {
        await this.client.connect();
      } catch (e) {
        code = e instanceof RelayError ? e.code : "closed";
      }
      if (this.stopped) return this.client.abandon();
      if (code === null) {
        this.everConnected = true;
        this.attempt = 0;
        this.changed();
        void this.compareWithServer();
        await this.untilOffline();
      }
      const end = this.whyEnded(code);
      if (end) {
        this.endedBy = end;
        this.changed();
        return;
      }
      this.failed = true;
      this.changed();
      if (this.stopped) return;
      const wait = Math.min(this.timing.retryMs * 2 ** this.attempt++, this.timing.retryMaxMs);
      // Spread out, so a restarted server is not met by every device in the same second.
      await this.sleep(wait * (0.7 + Math.random() * 0.6));
    }
  }

  private whyEnded(code: string | null): EndReason | null {
    if (this.client.closeCode === 4003) return "revoked";
    if (code === "auth_failed" || this.client.closeCode === 4001) return "signed_out";
    if (code === "unsupported_version" || this.client.closeCode === 4002) return "outdated";
    return null;
  }

  private untilOffline(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.client.online) return resolve();
      const stop = this.client.onStatus((online) => {
        if (online) return;
        stop();
        resolve();
      });
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
    });
  }

  /**
   * A server restored from an older backup counts its positions again from lower ones, and
   * would skip what this device has or never send what comes. Such notes start over.
   */
  private async compareWithServer(): Promise<void> {
    const before = new Map([...this.synced.values()].map((s) => [s, s.sync.seenSeq]));
    const reply = await this.client.request({ t: "list" }).catch(() => null);
    if (reply?.t !== "notes") return;
    this.serverSeqs = new Map(reply.notes.map((n) => [n.noteId, n.lastSeq]));
    for (const [s, seq] of before) {
      const known = this.serverSeqs.get(this.secrets(s.id).noteId);
      if (known !== undefined && known < seq) s.sync.resyncAll();
    }
  }

  /** A connection can die without a word (sleep, a change of network): ask, and drop it if silent. */
  private async check(): Promise<void> {
    if (this.checking || !this.client.online) return;
    this.checking = true;
    const asked = performance.now();
    try {
      const { noteId } = this.secrets(NOTES_INDEX_DOC);
      await this.client.request(
        { t: "subscribe", noteId, sinceSeq: Number.MAX_SAFE_INTEGER },
        this.timing.heartbeatTimeoutMs * this.patience,
      );
      if (performance.now() - asked < this.timing.heartbeatTimeoutMs) this.patience = 1;
    } catch (e) {
      // Busy bringing other things is not dead. One big answer brings no sign of life until it
      // is whole, so the next link is given longer.
      if (e instanceof RelayError && e.code === "timeout" && this.client.heardAt < asked) {
        this.patience = Math.min(this.patience * 2, MAX_PATIENCE);
        this.client.abandon();
      }
    } finally {
      this.checking = false;
    }
  }

  // ---- documents --------------------------------------------------------------------------

  private secrets(id: string) {
    return deriveNoteSecrets(this.opts.identity.keys.masterKey, id);
  }

  private async open(id: string): Promise<Synced> {
    const { store, feed, identity } = this.opts;
    const { noteId, docKey } = this.secrets(id);
    const record = `${RECORD_PREFIX}${noteId}`;
    const saved = await store.getRecord(record);
    const local = await LocalDoc.open(store, feed, id);
    const now = Y.snapshot(local.doc);
    let position = decodePosition(saved);
    if (position && (!holds(now, position.known) || (this.serverSeqs.get(noteId) ?? Infinity) < position.seq)) position = null;
    const empty = local.doc.store.clients.size === 0;
    const unsent = position
      ? Y.equalSnapshots(now, position.known)
        ? null
        : Y.encodeStateAsUpdate(local.doc, Y.encodeStateVector(position.known.sv))
      : empty
        ? null
        : Y.encodeStateAsUpdate(local.doc);
    const s: Synced = {
      id,
      record,
      local,
      saved: position ? saved : null,
      problem: null,
      sync: new NoteSync(this.client, local.doc, {
        noteId,
        docKey,
        snapshotId: SNAPSHOT_ID,
        signer: identity.device,
        wrappedKey: toBase64(wrapDocKey(docKey, identity.keys.identityBox.publicKey)),
        sinceSeq: position?.seq ?? 0,
        unsent,
        onChange: () => this.onSyncChange(s),
        onRejected: (code) => this.setProblem(s, code),
        onIntegrityError: () => this.setProblem(s, "integrity"),
      }),
    };
    // Stored at once, without a timer: timers of a hidden window can wait a minute, and the
    // windows in sight get another device's edits through the store.
    local.doc.on("update", (_u: Uint8Array, origin: unknown) => {
      if (origin !== s.sync) return;
      void local.flush();
      if (id !== NOTES_INDEX_DOC) this.correctEntryLater(s);
    });
    void s.sync.start();
    return s;
  }

  private onSyncChange(s: Synced): void {
    if (s.sync.settled) {
      if (s.problem !== "integrity") s.problem = null;
      this.persistSoon(s);
    }
    this.changed();
  }

  private setProblem(s: Synced, code: string): void {
    s.problem = code;
    this.changed();
  }

  private persistSoon(s: Synced): void {
    if (s.persistTimer || this.stopped) return;
    s.persistTimer = setTimeout(() => {
      s.persistTimer = undefined;
      void this.persist(s);
    }, this.timing.persistMs);
  }

  /** Saves the position, only ever after what it stands for is stored itself. */
  private async persist(s: Synced): Promise<void> {
    const { doc } = s.local;
    // Not settled: the next change comes back here. An update still waiting for an earlier one
    // is not in the document yet: fetch it again at the next start rather than count it.
    if (!s.sync.settled || doc.store.pendingStructs || doc.store.pendingDs) return;
    const position = encodePosition(s.sync.seq, Y.snapshot(doc));
    if (s.saved && sameBytes(s.saved, position)) return;
    await s.local.flush();
    if (s.local.hasUnsaved) return this.persistSoon(s);
    if (this.synced.get(s.id) !== s || this.stopped) return;
    await this.opts.store.putRecord(s.record, position).then(
      () => (s.saved = position),
      () => this.persistSoon(s),
    );
  }

  /**
   * The device that edited a note writes its list entry. When two edited it apart, neither
   * entry fits the merged text; every device then derives the same one from the same text.
   */
  private correctEntryLater(s: Synced): void {
    clearTimeout(s.metaTimer);
    s.metaTimer = setTimeout(() => {
      const index = this.index.local.doc;
      if (this.stopped || !s.sync.settled || !getNote(index, s.id)) return;
      updateMeta(index, s.id, deriveMeta(noteText(s.local.doc)), Date.now());
    }, this.timing.metaMs);
  }

  private async release(s: Synced): Promise<void> {
    clearTimeout(s.persistTimer);
    clearTimeout(s.metaTimer);
    s.sync.destroy();
    this.synced.delete(s.id);
    await s.local.close().catch(() => {});
  }

  // ---- the note list ----------------------------------------------------------------------

  private readonly reconcileSoon = (): void => {
    if (this.reconcileQueued) return;
    this.reconcileQueued = true;
    queueMicrotask(() => {
      this.reconcileQueued = false;
      this.reconcile();
    });
  };

  /** Starts syncing notes that joined the list, and looks after those that left it. */
  private reconcile(): void {
    if (this.stopped) return;
    const index = this.index.local.doc;
    const listed = new Set<string>();
    for (const n of [...listNotes(index), ...listTrash(index)]) {
      if (!isNoteId(n.id)) continue;
      listed.add(n.id);
      this.trashed.set(n.id, n.deletedAt !== undefined);
      if (!this.synced.has(n.id) && !this.opening.has(n.id) && !this.broken.has(n.id) && !this.toOpen.includes(n.id)) {
        this.toOpen.push(n.id);
      }
    }
    // Off the list while still waiting to open: it opens all the same, to see if it has text.
    for (const id of [...this.synced.keys(), ...this.opening, ...this.toOpen]) {
      if (id === NOTES_INDEX_DOC || listed.has(id)) continue;
      this.setLeft(id, this.trashed.get(id) === true);
      if (this.synced.has(id)) this.removedLater(id);
    }
    if ([...this.left.keys()].some((id) => listed.has(id))) void this.forgetLeft();
    this.openNext();
    this.changed();
  }

  private openNext(): void {
    while (this.opening.size < OPENING_AT_ONCE && this.toOpen.length > 0 && !this.stopped) {
      const id = this.toOpen.shift()!;
      this.opening.add(id);
      void this.open(id)
        .then(
          async (s) => {
            if (this.stopped) return this.release(s);
            this.synced.set(id, s);
          },
          (e: unknown) => void this.broken.set(id, e instanceof LocalStoreError ? e.code : "storage_error"),
        )
        .finally(() => {
          this.opening.delete(id);
          this.reconcileSoon(); // it may have left the list meanwhile; and the next one opens
        });
    }
  }

  /** Remembers that `id` waits for a decision (whether it was in the trash), or no longer does. */
  private setLeft(id: string, trashed: boolean | null): void {
    if (trashed === null ? !this.left.delete(id) : this.left.has(id)) return;
    if (trashed !== null) this.left.set(id, trashed);
    const now = new TextEncoder().encode(JSON.stringify([...this.left]));
    this.leftSaved = this.leftSaved.then(() => this.opts.store.putRecord(LEFT_RECORD, now)).catch(() => {});
  }

  /** Forgets notes that are back on the list, once the list that says so is stored. */
  private async forgetLeft(): Promise<void> {
    await this.index.local.flush();
    if (this.index.local.hasUnsaved) return; // still remembered at the next start, which forgets them
    for (const id of [...this.left.keys()]) if (getNote(this.index.local.doc, id)) this.setLeft(id, null);
  }

  private removedLater(id: string): void {
    if (this.removals.has(id)) return;
    this.removals.set(
      id,
      setTimeout(() => {
        this.removals.delete(id);
        void this.removed(id);
      }, this.timing.removalMs),
    );
  }

  /**
   * A note leaves the list in two ways. Deleted for good from the trash on some device: its
   * text goes here too. Taken off as empty by a device that had not yet seen what was typed
   * elsewhere: the text wins, and the note goes back on the list.
   */
  private async removed(id: string): Promise<void> {
    const s = this.synced.get(id);
    const index = this.index.local.doc;
    if (this.stopped || !s || getNote(index, id)) return;
    const deleted = this.trashed.get(id) === true;
    if (!deleted) {
      // Its text may be on the way, or the update that emptied it.
      if (this.client.online && !s.sync.settled) return this.removedLater(id);
      const meta = deriveMeta(noteText(s.local.doc));
      if (meta.title !== "") return void updateMeta(index, id, meta, Date.now());
    }
    await this.release(s);
    this.trashed.delete(id);
    // An empty note may still be open in a window: what is typed there later builds on what is
    // stored now, so that stays.
    if (deleted) await this.opts.store.purgeDoc(id).catch(() => {});
    await this.opts.store.purgeDoc(s.record).catch(() => {});
    this.setLeft(id, null);
    this.changed();
  }

  private changed(): void {
    if (this.statusQueued || !this.opts.onStatus) return;
    this.statusQueued = true;
    setTimeout(() => {
      this.statusQueued = false;
      if (!this.stopped) this.opts.onStatus?.(this.status);
    }, 30);
  }
}

function sameBytes(a: Bytes, b: Bytes): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The account the notes on this device were last synced with. */
export interface Owner {
  accountId: string;
  email: string;
}

export async function readOwner(store: LocalStore): Promise<Owner | null> {
  const raw = await store.getRecord(OWNER_RECORD);
  if (!raw) return null;
  try {
    const o = JSON.parse(new TextDecoder().decode(raw)) as Partial<Owner> | null;
    return typeof o?.accountId === "string" && typeof o.email === "string" ? { accountId: o.accountId, email: o.email } : null;
  } catch {
    return null;
  }
}

/** Whether a note off the list still waits here for its text to be looked at. */
export async function hasUndecided(store: LocalStore): Promise<boolean> {
  return decodeLeft(await store.getRecord(LEFT_RECORD)).size > 0;
}

export async function writeOwner(store: LocalStore, owner: Owner): Promise<void> {
  await store.putRecord(OWNER_RECORD, new TextEncoder().encode(JSON.stringify(owner)));
}

/**
 * Client side of encrypted sync: one RelayClient per identity (one WebSocket shared by
 * all notes), one NoteSync per open note binding a Y.Doc to the relay.
 *
 * Offline-first: local edits are queued and sent (merged into one update) whenever the
 * connection is back. Remote updates that fail verification are dropped, never applied.
 */
import * as Y from "yjs";
import {
  fromBase64,
  openUpdate,
  sealUpdate,
  signChallenge,
  toBase64,
  type Bytes,
  type KeyPair,
} from "@ghichu/crypto";
import {
  fromWire,
  isProtocolError,
  MAX_UPDATE_PLAINTEXT_BYTES,
  parseServerMessage,
  SYNC_PROTOCOL_VERSION,
  toWire,
  type ClientMessage,
  type ErrorCode,
  type ServerMessage,
  type WireUpdate,
} from "@ghichu/sync-protocol";
import { cutIntoPieces, isTooLarge, joinPieces, readPiece } from "./pieces.ts";

const REQUEST_TIMEOUT_MS = 15_000;
/** On a slow link a request that timed out is given up to this many times longer. */
const MAX_PATIENCE = 8;
/**
 * Requests sent and not answered yet; more wait here. The server closes a connection with 64
 * messages waiting, which a few dozen notes resuming at once would reach.
 */
const MAX_IN_FLIGHT = 16;

export class RelayError extends Error {
  constructor(readonly code: ErrorCode | "closed" | "timeout" | "too_large") {
    super(code);
    this.name = "RelayError";
  }
}

type Request = ClientMessage extends infer M ? (M extends { id: string } ? Omit<M, "id"> : never) : never;
type Reply = Extract<ServerMessage, { t: "ack" } | { t: "subscribed" } | { t: "notes" }>;

export interface RelayClientOptions {
  requestTimeoutMs?: number;
  /** Session token from sign-in; bound on the server to the device key `identity`. */
  sessionToken?: string;
}

export class RelayClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<string, { resolve: (m: Reply) => void; reject: (e: Error) => void }>();
  /** Requests waiting for one in flight to be answered. */
  private waiting: { send: () => void; reject: (e: Error) => void }[] = [];
  private readonly noteHandlers = new Map<string, (seq: number, u: WireUpdate) => void>();
  private readonly statusListeners = new Set<(online: boolean) => void>();
  online = false;
  /** Account of the signed-in device, known once the server answered "ready". */
  accountId: string | null = null;
  /**
   * Why the last connection ended, as a WebSocket close code: 4001 signed out, 4002 this app
   * is too old for the server, 4003 device revoked. Null while none has ended.
   */
  closeCode: number | null = null;
  /** When the server last sent anything (performance.now()). */
  heardAt = 0;

  constructor(
    private readonly url: string,
    private readonly identity: KeyPair,
    private readonly options: RelayClientOptions = {},
  ) {}

  connect(): Promise<void> {
    if (this.ws) return Promise.reject(new Error("already connected or connecting"));
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        settle(new RelayError("timeout"));
        this.abandon();
      }, this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            t: "hello",
            v: SYNC_PROTOCOL_VERSION,
            token: this.options.sessionToken ?? "",
            pub: toBase64(this.identity.publicKey),
          }),
        );
      ws.onmessage = (ev: MessageEvent) => {
        this.heardAt = performance.now();
        if (typeof ev.data !== "string") return;
        const msg = parseServerMessage(ev.data);
        if (isProtocolError(msg)) return;
        if (msg.t === "challenge") {
          const sig = signChallenge(fromBase64(msg.nonce), this.identity);
          ws.send(JSON.stringify({ t: "auth", sig: toBase64(sig) }));
          return;
        }
        if (msg.t === "ready") {
          this.accountId = msg.accountId;
          this.setOnline(true);
          settle();
          return;
        }
        if (msg.t === "error" && msg.id === undefined && !this.online) {
          settle(new RelayError(msg.code));
          return;
        }
        this.dispatch(msg);
      };
      ws.onclose = (ev: CloseEvent) => {
        this.closeCode = ev.code;
        settle(new RelayError("closed"));
        this.ended();
      };
    });
  }

  disconnect(): void {
    this.ws?.close();
  }

  /**
   * Drops the connection without waiting for the other side, which may be gone (the machine
   * slept, the network changed): a normal close could take a minute to be noticed.
   */
  abandon(): void {
    const ws = this.ws;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = null;
    ws.close();
    this.ended();
  }

  private ended(): void {
    this.ws = null;
    const lost = [...this.pending.values(), ...this.waiting];
    this.pending.clear();
    this.waiting = [];
    for (const p of lost) p.reject(new RelayError("closed"));
    this.setOnline(false);
  }

  /** How long a request may take, unless it says otherwise. */
  get timeoutMs(): number {
    return this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  request(msg: Request, timeoutMs = this.timeoutMs): Promise<Reply> {
    const ws = this.ws;
    if (!ws || !this.online) return Promise.reject(new RelayError("closed"));
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      const send = () => {
        // A request must always settle, otherwise callers (e.g. the flush loop) hang forever.
        const timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          reject(new RelayError("timeout"));
          this.sendNext();
        }, timeoutMs);
        this.pending.set(id, {
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        ws.send(JSON.stringify({ ...msg, id }));
      };
      if (this.pending.size < MAX_IN_FLIGHT) send();
      else this.waiting.push({ send, reject });
    });
  }

  private sendNext(): void {
    if (this.pending.size < MAX_IN_FLIGHT) this.waiting.shift()?.send();
  }

  onNoteUpdate(noteId: string, handler: (seq: number, u: WireUpdate) => void): () => void {
    this.noteHandlers.set(noteId, handler);
    return () => this.noteHandlers.delete(noteId);
  }

  onStatus(listener: (online: boolean) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private setOnline(online: boolean): void {
    if (this.online === online) return;
    this.online = online;
    for (const l of this.statusListeners) l(online);
  }

  private dispatch(msg: ServerMessage): void {
    if (msg.t === "update") {
      this.noteHandlers.get(msg.noteId)?.(msg.seq, msg.u);
      return;
    }
    if ((msg.t === "ack" || msg.t === "subscribed" || msg.t === "notes" || msg.t === "error") && msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.t === "error") p.reject(new RelayError(msg.code));
      else p.resolve(msg);
      this.sendNext();
    }
  }
}

export interface NoteSyncOptions {
  noteId: string;
  snapshotId: string;
  docKey: Bytes;
  signer: KeyPair;
  /**
   * The document key sealed to this account. With it, a note the server does not have is
   * created there and sent whole.
   */
  wrappedKey?: string;
  /** The server position `doc` already includes (0: fetch everything). */
  sinceSeq?: number;
  /** What `doc` holds that the server may not have. */
  unsent?: Uint8Array | null;
  /** Called after anything that may change `settled` or `seq`. */
  onChange?: () => void;
  /** Called when a remote update fails verification or decryption (it is dropped). */
  onIntegrityError?: (reason: string) => void;
  /** Called when the relay refuses our edits for a non-transient reason (e.g. viewer). */
  onRejected?: (code: string) => void;
  /** Delay before retrying a request that timed out on a still-open connection. */
  retryDelayMs?: number;
}

const RETRY_DELAY_MS = 2_000;

export class NoteSync {
  private lastSeq = 0;
  private lastClock = 0;
  private pending: Uint8Array[] = [];
  /** What is still to send of the first update in the queue, when it goes in pieces. */
  private pieces: Uint8Array[] = [];
  /** Updates of which only the first pieces have come, by sending device. */
  private readonly partial = new Map<string, { id: string; from: number; got: Uint8Array[] }>();
  private flushing = false;
  private subscribed = false;
  private destroyed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Live updates that came while catching up, applied after the answer to it. */
  private early: { seq: number; u: WireUpdate }[] = [];
  /** Doubles with each request that timed out: a big note on a slow link would never get through. */
  private patience = 1;
  private readonly cleanups: (() => void)[] = [];

  constructor(
    private readonly client: RelayClient,
    readonly doc: Y.Doc,
    private readonly opts: NoteSyncOptions,
  ) {
    this.lastSeq = opts.sinceSeq ?? 0;
    if (opts.unsent) this.pending.push(opts.unsent);
    doc.on("update", this.onLocalUpdate);
    this.cleanups.push(() => doc.off("update", this.onLocalUpdate));
    this.cleanups.push(client.onNoteUpdate(opts.noteId, (seq, u) => this.onLive(seq, u)));
    this.cleanups.push(
      client.onStatus((online) => {
        if (online) void this.refresh();
        else {
          this.subscribed = false;
          this.opts.onChange?.();
        }
      }),
    );
  }

  /** Number of local updates not yet confirmed by the relay. */
  get pendingCount(): number {
    return this.pending.length;
  }

  /**
   * The server position everything in `doc` from the server goes up to. An update still missing
   * pieces holds it back: they are kept in memory only.
   */
  get seq(): number {
    return Math.min(this.lastSeq, ...[...this.partial.values()].map((p) => p.from - 1));
  }

  /** The last position the server is known to have had, pieces included. */
  get seenSeq(): number {
    return this.lastSeq;
  }

  /** True when this device and the server hold the same thing, as far as both know. */
  get settled(): boolean {
    return this.subscribed && this.pending.length === 0;
  }

  async start(): Promise<void> {
    if (this.client.online) await this.refresh();
  }

  /** Fetches and sends everything again: the server no longer has what it had. */
  resyncAll(): void {
    this.queueAll();
    this.subscribed = false;
    if (this.client.online) void this.refresh();
  }

  private queueAll(): void {
    this.lastSeq = 0;
    this.partial.clear();
    if (this.doc.store.clients.size === 0) return;
    const all = Y.encodeStateAsUpdate(this.doc);
    // The batch being sent is taken off the front of the queue once confirmed: leave it there.
    if (this.flushing) return void this.pending.push(all);
    this.pending = [all];
    this.pieces = [];
  }

  destroy(): void {
    this.destroyed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const c of this.cleanups) c();
  }

  /** A timeout on a live connection is transient: try again later instead of going quiet. */
  private scheduleRetry(): void {
    if (this.retryTimer || this.destroyed) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.client.online) return; // reconnecting runs refresh() anyway
      void (this.subscribed ? this.flush() : this.refresh());
    }, this.opts.retryDelayMs ?? RETRY_DELAY_MS);
  }

  private async patiently(msg: Request): Promise<Reply> {
    try {
      return await this.client.request(msg, this.client.timeoutMs * this.patience);
    } catch (e) {
      if (e instanceof RelayError && e.code === "timeout") this.patience = Math.min(this.patience * 2, MAX_PATIENCE);
      throw e;
    }
  }

  private subscribe(): Promise<Reply> {
    this.early = []; // what came before this is in the answer
    return this.patiently({ t: "subscribe", noteId: this.opts.noteId, sinceSeq: this.lastSeq });
  }

  /**
   * An answer that came too late was dropped, yet the server counts us as following the note.
   * Applying what it sends then would move the position past what that answer brought.
   */
  private onLive(seq: number, u: WireUpdate): void {
    if (this.subscribed) this.applyRemote(seq, u);
    else this.early.push({ seq, u });
  }

  private async subscribeOrCreate(): Promise<Reply> {
    try {
      return await this.subscribe();
    } catch (e) {
      const wrappedKey = this.opts.wrappedKey;
      if (!(e instanceof RelayError && e.code === "not_found") || !wrappedKey) throw e;
      this.queueAll();
      await this.client.request({ t: "create", noteId: this.opts.noteId, wrappedKey }).catch((err: unknown) => {
        // Another device of the account created it first: the same note, with the same key.
        if (!(err instanceof RelayError && err.code === "exists")) throw err;
      });
      return this.subscribe();
    }
  }

  /** Fetches what is new and sends what waits; false if the server did not answer. */
  async refresh(): Promise<boolean> {
    if (this.destroyed) return false;
    let reply: Reply;
    try {
      reply = await this.subscribeOrCreate();
    } catch (e) {
      if (e instanceof RelayError && e.code === "timeout") this.scheduleRetry();
      else if (e instanceof RelayError && e.code !== "closed") this.opts.onRejected?.(e.code);
      return false;
    }
    if (reply.t !== "subscribed" || this.destroyed) return false;
    this.lastClock = Math.max(this.lastClock, reply.lastClock);
    for (const entry of [...reply.updates, ...this.early]) this.applyRemote(entry.seq, entry.u);
    this.early = [];
    this.subscribed = true;
    this.opts.onChange?.();
    await this.flush();
    return true;
  }

  private onLocalUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === this) return;
    this.pending.push(update);
    this.opts.onChange?.();
    void this.flush();
  };

  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    let staleRetries = 0;
    try {
      while (this.pending.length > 0 && this.subscribed && this.client.online && !this.destroyed) {
        const next = this.nextBatch();
        if (!next) {
          // A single insertion is bigger than one message allows. Keep it queued (no silent
          // divergence) and surface it.
          this.opts.onRejected?.("too_large");
          break;
        }
        const clock = Math.max(this.lastClock + 1, Date.now());
        const sealed = sealUpdate(
          next.plaintext,
          { noteId: this.opts.noteId, snapshotId: this.opts.snapshotId, clock },
          this.opts.docKey,
          this.opts.signer,
        );
        try {
          const reply = await this.patiently({ t: "update", u: toWire(sealed) });
          this.lastClock = clock;
          if (next.isPiece) this.pieces.shift();
          this.partial.delete(toBase64(this.opts.signer.publicKey)); // from before a restart of this app
          this.pending.splice(0, next.done);
          // Our own update comes back only as a number. Count it as seen only if nothing from
          // another device is missing before it.
          if (reply.t === "ack" && reply.seq === this.lastSeq + 1) this.lastSeq = reply.seq;
          this.opts.onChange?.();
        } catch (e) {
          // Another device with the same key may be ahead; move past it a few times, then wait
          // for the next resume (which reads lastClock from the relay) instead of looping.
          if (e instanceof RelayError && e.code === "stale_clock" && staleRetries++ < 5) {
            this.lastClock = clock;
            continue;
          }
          if (e instanceof RelayError && e.code === "timeout") this.scheduleRetry();
          else if (e instanceof RelayError && e.code !== "closed") this.opts.onRejected?.(e.code);
          // "closed"/"timeout": keep the queue; it is sent on retry or after reconnecting.
          break;
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  /**
   * Takes the longest prefix of the queue whose merged update fits in one message, or the
   * next piece of a first update that does not fit. `done`: how many updates in the queue are
   * sent with it. Returns null only when the first queued update cannot be sent.
   */
  private nextBatch(): { plaintext: Uint8Array; done: number; isPiece: boolean } | null {
    if (this.pieces.length === 0 && this.pending[0]!.length > MAX_UPDATE_PLAINTEXT_BYTES) {
      if (isTooLarge(this.pending[0]!, MAX_UPDATE_PLAINTEXT_BYTES)) return null;
      this.pieces = cutIntoPieces(this.pending[0]!, MAX_UPDATE_PLAINTEXT_BYTES);
    }
    if (this.pieces.length > 0) return { plaintext: this.pieces[0]!, done: this.pieces.length === 1 ? 1 : 0, isPiece: true };
    let count = 0;
    let size = 0;
    while (count < this.pending.length && size + this.pending[count]!.length <= MAX_UPDATE_PLAINTEXT_BYTES) {
      size += this.pending[count]!.length;
      count++;
    }
    count = Math.max(count, 1);
    while (count >= 1) {
      const batch = this.pending.slice(0, count);
      const merged = count === 1 ? batch[0]! : Y.mergeUpdates(batch);
      if (merged.length <= MAX_UPDATE_PLAINTEXT_BYTES) return { plaintext: merged, done: count, isPiece: false };
      if (count === 1) return null;
      count = Math.floor(count / 2);
    }
    return null;
  }

  /**
   * The update `plaintext` is or completes, or null while pieces are missing. A device sends
   * the pieces of an update in order with nothing between them, so anything else from it means
   * it started over (the app quit half way) and the rest will never come.
   */
  private assemble(signer: string, seq: number, plaintext: Uint8Array): Uint8Array | null {
    const piece = readPiece(plaintext);
    let have = this.partial.get(signer);
    if (!piece) {
      this.partial.delete(signer);
      return plaintext;
    }
    if (have?.id !== piece.id) {
      if (piece.index !== 0) return null; // sent twice, after it was complete
      have = { id: piece.id, from: seq, got: [] };
      this.partial.set(signer, have);
    }
    if (piece.index !== have.got.length) return null; // sent twice: its answer was lost
    have.got.push(piece.bytes);
    if (have.got.length < piece.count) return null;
    this.partial.delete(signer);
    return joinPieces(have.got);
  }

  /**
   * Exposed for tests that simulate a malicious relay.
   * Known limit (out of the phase-1 threat model): a malicious relay can replay a genuine
   * update under a huge seq, after which later updates are skipped (denial of sync, not a
   * confidentiality or integrity break). Treat seq gaps as anomalies once snapshots exist.
   */
  applyRemote(seq: number, wire: WireUpdate): void {
    if (seq <= this.lastSeq) return;
    let update: Uint8Array | null;
    try {
      const plaintext = openUpdate(
        fromWire(wire),
        { noteId: this.opts.noteId, snapshotId: this.opts.snapshotId },
        this.opts.docKey,
      );
      update = this.assemble(wire.signer, seq, plaintext);
    } catch (e) {
      this.opts.onIntegrityError?.(e instanceof Error ? e.message : "unknown");
      return;
    }
    try {
      if (update) Y.applyUpdate(this.doc, update, this);
    } catch {
      this.opts.onIntegrityError?.("invalid document update");
      return;
    }
    // Advance only after a verified update, so a forged message with a huge seq cannot make
    // us skip the genuine updates that follow.
    this.lastSeq = seq;
    this.opts.onChange?.();
  }
}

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

const REQUEST_TIMEOUT_MS = 15_000;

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
  private readonly noteHandlers = new Map<string, (seq: number, u: WireUpdate) => void>();
  private readonly statusListeners = new Set<(online: boolean) => void>();
  online = false;
  /** Account of the signed-in device, known once the server answered "ready". */
  accountId: string | null = null;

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
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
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
      ws.onclose = () => {
        this.ws = null;
        for (const p of this.pending.values()) p.reject(new RelayError("closed"));
        this.pending.clear();
        settle(new RelayError("closed"));
        this.setOnline(false);
      };
    });
  }

  disconnect(): void {
    this.ws?.close();
  }

  request(msg: Request, timeoutMs = this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS): Promise<Reply> {
    const ws = this.ws;
    if (!ws || !this.online) return Promise.reject(new RelayError("closed"));
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      // A request must always settle, otherwise callers (e.g. the flush loop) hang forever.
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new RelayError("timeout"));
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
    });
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
    }
  }
}

export interface NoteSyncOptions {
  noteId: string;
  snapshotId: string;
  docKey: Bytes;
  signer: KeyPair;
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
  private flushing = false;
  private subscribed = false;
  private destroyed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly cleanups: (() => void)[] = [];

  constructor(
    private readonly client: RelayClient,
    readonly doc: Y.Doc,
    private readonly opts: NoteSyncOptions,
  ) {
    doc.on("update", this.onLocalUpdate);
    this.cleanups.push(() => doc.off("update", this.onLocalUpdate));
    this.cleanups.push(client.onNoteUpdate(opts.noteId, (seq, u) => this.applyRemote(seq, u)));
    this.cleanups.push(
      client.onStatus((online) => {
        if (online) void this.resume();
        else this.subscribed = false;
      }),
    );
  }

  /** Number of local updates not yet confirmed by the relay. */
  get pendingCount(): number {
    return this.pending.length;
  }

  async start(): Promise<void> {
    if (this.client.online) await this.resume();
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
      if (!this.client.online) return; // reconnecting runs resume() anyway
      void (this.subscribed ? this.flush() : this.resume());
    }, this.opts.retryDelayMs ?? RETRY_DELAY_MS);
  }

  private async resume(): Promise<void> {
    if (this.destroyed) return;
    let reply: Reply;
    try {
      reply = await this.client.request({ t: "subscribe", noteId: this.opts.noteId, sinceSeq: this.lastSeq });
    } catch (e) {
      if (e instanceof RelayError && e.code === "timeout") this.scheduleRetry();
      else if (e instanceof RelayError && e.code !== "closed") this.opts.onRejected?.(e.code);
      return;
    }
    if (reply.t !== "subscribed") return;
    this.lastClock = Math.max(this.lastClock, reply.lastClock);
    for (const entry of reply.updates) this.applyRemote(entry.seq, entry.u);
    this.subscribed = true;
    await this.flush();
  }

  private onLocalUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === this) return;
    this.pending.push(update);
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
          // A single local update is bigger than one message allows. Keep it queued (no
          // silent divergence) and surface it; chunked transport is a later phase.
          this.opts.onRejected?.("too_large");
          break;
        }
        const { batch, merged } = next;
        const clock = Math.max(this.lastClock + 1, Date.now());
        const sealed = sealUpdate(
          merged,
          { noteId: this.opts.noteId, snapshotId: this.opts.snapshotId, clock },
          this.opts.docKey,
          this.opts.signer,
        );
        try {
          await this.client.request({ t: "update", u: toWire(sealed) });
          this.lastClock = clock;
          this.pending.splice(0, batch.length);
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
   * Takes the longest prefix of the queue whose merged update fits in one message.
   * Returns null only when the first queued update alone is too large.
   */
  private nextBatch(): { batch: Uint8Array[]; merged: Uint8Array } | null {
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
      if (merged.length <= MAX_UPDATE_PLAINTEXT_BYTES) return { batch, merged };
      if (count === 1) return null;
      count = Math.floor(count / 2);
    }
    return null;
  }

  /**
   * Exposed for tests that simulate a malicious relay.
   * Known limit (out of the phase-1 threat model): a malicious relay can replay a genuine
   * update under a huge seq, after which later updates are skipped (denial of sync, not a
   * confidentiality or integrity break). Treat seq gaps as anomalies once snapshots exist.
   */
  applyRemote(seq: number, wire: WireUpdate): void {
    if (seq <= this.lastSeq) return;
    let plaintext: Uint8Array;
    try {
      plaintext = openUpdate(
        fromWire(wire),
        { noteId: this.opts.noteId, snapshotId: this.opts.snapshotId },
        this.opts.docKey,
      );
    } catch (e) {
      this.opts.onIntegrityError?.(e instanceof Error ? e.message : "unknown");
      return;
    }
    try {
      Y.applyUpdate(this.doc, plaintext, this);
    } catch {
      this.opts.onIntegrityError?.("invalid document update");
      return;
    }
    // Advance only after a verified update, so a forged message with a huge seq cannot make
    // us skip the genuine updates that follow.
    this.lastSeq = seq;
  }
}

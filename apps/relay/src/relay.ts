/**
 * Spike relay: stores and fans out end-to-end encrypted note updates.
 *
 * It never holds a document key. It can only check:
 * - the connection proved possession of a signing key (challenge/response),
 * - that key is an editor of the note,
 * - the update is signed by that same key and its clock is newer than the last one.
 *
 * Storage is in memory for the spike; Postgres comes with accounts (phase 3).
 */
import { WebSocketServer, type WebSocket } from "ws";
import {
  CryptoError,
  fromBase64,
  initCrypto,
  randomChallenge,
  toBase64,
  verifyChallenge,
  verifyUpdateSignature,
} from "@ghichu/crypto";
import {
  extractRequestId,
  fromWire,
  isProtocolError,
  MAX_MESSAGE_BYTES,
  parseClientMessage,
  type ClientMessage,
  type ErrorCode,
  type Role,
  type ServerMessage,
  type WireUpdate,
} from "@ghichu/sync-protocol";

interface NoteRecord {
  owner: string;
  members: Map<string, Role>;
  updates: { seq: number; u: WireUpdate }[];
  lastClock: Map<string, number>;
  subscribers: Set<Conn>;
}

interface Conn {
  ws: WebSocket;
  pub: string | null;
  challenge: Uint8Array | null;
  authed: boolean;
  subscriptions: Set<string>;
}

export interface RelayOptions {
  port?: number;
  host?: string;
  /** Operational log sink. Receives counts and categories only — never keys or payloads. */
  log?: (line: string) => void;
}

export interface Relay {
  port: number;
  /** Everything the server persists, for inspection in tests. Contains no keys. */
  dump(): unknown;
  close(): Promise<void>;
}

export async function startRelay(options: RelayOptions = {}): Promise<Relay> {
  await initCrypto();
  const log = options.log ?? (() => {});
  const notes = new Map<string, NoteRecord>();
  const wss = new WebSocketServer({
    port: options.port ?? 0,
    host: options.host ?? "127.0.0.1",
    maxPayload: MAX_MESSAGE_BYTES,
  });
  await new Promise<void>((resolve, reject) => {
    wss.once("listening", resolve);
    wss.once("error", reject);
  });

  const send = (conn: Conn, msg: ServerMessage) => {
    if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(msg));
  };
  const error = (conn: Conn, code: ErrorCode, id?: string) =>
    send(conn, id === undefined ? { t: "error", code } : { t: "error", id, code });

  function handle(conn: Conn, msg: ClientMessage): void {
    if (msg.t === "hello") {
      if (conn.authed || conn.challenge) return error(conn, "bad_request");
      conn.pub = msg.pub;
      conn.challenge = randomChallenge();
      return send(conn, { t: "challenge", nonce: toBase64(conn.challenge) });
    }
    if (msg.t === "auth") {
      if (conn.authed || !conn.challenge || !conn.pub) return error(conn, "bad_request");
      let ok = false;
      try {
        ok = verifyChallenge(conn.challenge, fromBase64(msg.sig), fromBase64(conn.pub));
      } catch (e) {
        if (!(e instanceof CryptoError)) throw e;
      }
      conn.challenge = null;
      if (!ok) {
        error(conn, "auth_failed");
        conn.ws.close(4001, "auth_failed");
        return;
      }
      conn.authed = true;
      return send(conn, { t: "ready" });
    }

    if (!conn.authed || !conn.pub) return error(conn, "unauthenticated", msg.id);
    const me = conn.pub;

    switch (msg.t) {
      case "create": {
        if (notes.has(msg.noteId)) return error(conn, "exists", msg.id);
        notes.set(msg.noteId, {
          owner: me,
          members: new Map([[me, "editor"]]),
          updates: [],
          lastClock: new Map(),
          subscribers: new Set(),
        });
        return send(conn, { t: "ack", id: msg.id });
      }
      case "grant": {
        const note = notes.get(msg.noteId);
        if (!note) return error(conn, "not_found", msg.id);
        if (note.owner !== me) return error(conn, "forbidden", msg.id);
        if (msg.member === note.owner) return error(conn, "bad_request", msg.id);
        note.members.set(msg.member, msg.role);
        return send(conn, { t: "ack", id: msg.id });
      }
      case "subscribe": {
        const note = notes.get(msg.noteId);
        // Same answer for "missing" and "not a member" so note ids cannot be probed.
        if (!note || !note.members.has(me)) return error(conn, "not_found", msg.id);
        note.subscribers.add(conn);
        conn.subscriptions.add(msg.noteId);
        return send(conn, {
          t: "subscribed",
          id: msg.id,
          noteId: msg.noteId,
          updates: note.updates.filter((e) => e.seq > msg.sinceSeq),
          lastClock: note.lastClock.get(me) ?? 0,
        });
      }
      case "update": {
        const u = msg.u;
        const note = notes.get(u.noteId);
        if (!note || !note.members.has(me)) return error(conn, "not_found", msg.id);
        if (note.members.get(me) !== "editor") return error(conn, "forbidden", msg.id);
        if (u.signer !== me) return error(conn, "bad_signature", msg.id);
        let valid = false;
        try {
          valid = verifyUpdateSignature(fromWire(u));
        } catch (e) {
          if (!(e instanceof CryptoError)) throw e;
        }
        if (!valid) return error(conn, "bad_signature", msg.id);
        if (u.clock <= (note.lastClock.get(me) ?? 0)) return error(conn, "stale_clock", msg.id);

        note.lastClock.set(me, u.clock);
        const seq = note.updates.length + 1;
        note.updates.push({ seq, u });
        send(conn, { t: "ack", id: msg.id, seq });
        for (const sub of note.subscribers) {
          if (sub !== conn) send(sub, { t: "update", noteId: u.noteId, seq, u });
        }
        return;
      }
    }
  }

  wss.on("connection", (ws) => {
    const conn: Conn = { ws, pub: null, challenge: null, authed: false, subscriptions: new Set() };
    log(`connection opened (open=${wss.clients.size})`);
    // Transport-level faults (oversized frame, invalid UTF-8, bad opcode) are emitted here;
    // without a listener Node would crash the whole relay. `ws` closes the socket itself.
    ws.on("error", (err) => {
      log(`socket error: ${(err as { code?: string }).code ?? "unknown"}`);
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return error(conn, "bad_request");
      const text = data.toString();
      const parsed = parseClientMessage(text);
      // Answer with the request id when we can read one, so the client's request settles.
      if (isProtocolError(parsed)) return error(conn, "bad_request", extractRequestId(text));
      try {
        handle(conn, parsed);
        if (parsed.t === "create") log(`note created (notes=${notes.size})`);
      } catch {
        // Never echo internals to the client; log only the category.
        log(`internal error while handling ${parsed.t}`);
        error(conn, "bad_request", "id" in parsed ? parsed.id : undefined);
      }
    });
    ws.on("close", () => {
      for (const noteId of conn.subscriptions) notes.get(noteId)?.subscribers.delete(conn);
      log(`connection closed (open=${wss.clients.size})`);
    });
  });

  const address = wss.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    port,
    dump: () =>
      [...notes.entries()].map(([noteId, n]) => ({
        noteId,
        owner: n.owner,
        members: [...n.members.entries()],
        lastClock: [...n.lastClock.entries()],
        updates: n.updates,
      })),
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => resolve());
      }),
  };
}

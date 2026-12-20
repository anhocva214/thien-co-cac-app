/**
 * Sync over WebSocket: stores and fans out end-to-end encrypted note updates.
 *
 * It never holds a document key. It can only check:
 * - the session token is valid and bound to the device key that answered the challenge,
 * - the device's account is a member (editor to write) of the note,
 * - the update is signed by that device key and its clock is newer than the last one.
 *
 * Messages of one connection are handled in order. Updates and subscriptions of one note
 * run one at a time, so every subscriber receives seqs in increasing order (clients skip
 * a seq lower than one they have seen) and no update falls between a subscribe's read
 * and its registration.
 */
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { CryptoError, fromBase64, randomChallenge, toBase64, verifyChallenge, verifyUpdateSignature, bytesEqual } from "@ghichu/crypto";
import {
  extractRequestId,
  fromWire,
  isProtocolError,
  MAX_MESSAGE_BYTES,
  parseClientMessage,
  SYNC_PROTOCOL_VERSION,
  type ClientMessage,
  type ErrorCode,
  type ServerMessage,
} from "@ghichu/sync-protocol";
import type { Session } from "./accounts.ts";
import type { NoteStore } from "./store.ts";

/** A client that sends faster than we answer is cut off instead of growing memory. */
const MAX_QUEUED_MESSAGES = 64;

interface Conn {
  ws: WebSocket;
  token: string | null;
  session: Session | null;
  pub: string | null;
  challenge: Uint8Array | null;
  authed: boolean;
  subscriptions: Set<string>;
  queue: Promise<void>;
  queued: number;
}

export interface SyncOptions {
  store: NoteStore;
  authenticate: (token: string) => Promise<Session | null>;
  /** Operational log sink. Receives counts and categories only — never keys, tokens or payloads. */
  log: (line: string) => void;
}

export interface SyncServer {
  /**
   * Closes every connection of a device, authenticated or still in the handshake:
   * "revoked" (4003) when the device was revoked, "signed_out" (4001) when its session ended.
   */
  closeDevice(deviceId: string, reason: "revoked" | "signed_out"): void;
  close(): void;
}

export function attachSync(server: Server, path: string, options: SyncOptions): SyncServer {
  const { store, log } = options;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  const subscribers = new Map<string, Set<Conn>>();
  const byDevice = new Map<string, Set<Conn>>();
  const noteChains = new Map<string, Promise<unknown>>();

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== path) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  };
  server.on("upgrade", onUpgrade);

  const send = (conn: Conn, msg: ServerMessage) => {
    if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(msg));
  };
  const error = (conn: Conn, code: ErrorCode, id?: string) =>
    send(conn, id === undefined ? { t: "error", code } : { t: "error", id, code });

  /** Runs fn after every earlier job of the same note, whatever their outcome. */
  function serialize<T>(noteId: string, fn: () => Promise<T>): Promise<T> {
    const prev = noteChains.get(noteId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => {},
      () => {},
    );
    noteChains.set(noteId, tail);
    void tail.then(() => {
      if (noteChains.get(noteId) === tail) noteChains.delete(noteId);
    });
    return run;
  }

  async function handle(conn: Conn, msg: ClientMessage): Promise<void> {
    // Messages still queued when the socket started closing (revoked, flood, error) are dropped.
    if (conn.ws.readyState !== conn.ws.OPEN) return;
    if (msg.t === "hello") {
      if (conn.authed || conn.challenge || conn.session) return error(conn, "bad_request");
      if (msg.v !== SYNC_PROTOCOL_VERSION) {
        error(conn, "unsupported_version");
        conn.ws.close(4002, "unsupported_version");
        return;
      }
      const session = await options.authenticate(msg.token);
      let devicePub: Uint8Array | null = null;
      try {
        devicePub = fromBase64(msg.pub);
      } catch {
        devicePub = null;
      }
      if (!session || !devicePub || !bytesEqual(session.devicePub, devicePub)) {
        error(conn, "auth_failed");
        conn.ws.close(4001, "auth_failed");
        return;
      }
      conn.token = msg.token;
      conn.session = session;
      conn.pub = msg.pub;
      // Tracked from the handshake on, so revoking the device also cuts a half-open connection.
      const set = byDevice.get(session.deviceId) ?? new Set<Conn>();
      set.add(conn);
      byDevice.set(session.deviceId, set);
      conn.challenge = randomChallenge();
      return send(conn, { t: "challenge", nonce: toBase64(conn.challenge) });
    }
    if (msg.t === "auth") {
      if (conn.authed || !conn.challenge || !conn.session) return error(conn, "bad_request");
      let ok = false;
      try {
        ok = verifyChallenge(conn.challenge, fromBase64(msg.sig), conn.session.devicePub);
      } catch (e) {
        if (!(e instanceof CryptoError)) throw e;
      }
      conn.challenge = null;
      // The session may have ended since hello: check it again before granting access.
      const fresh = ok ? await options.authenticate(conn.token ?? "") : null;
      if (!ok || !fresh || fresh.deviceId !== conn.session.deviceId || conn.ws.readyState !== conn.ws.OPEN) {
        error(conn, "auth_failed");
        conn.ws.close(4001, "auth_failed");
        return;
      }
      conn.authed = true;
      return send(conn, { t: "ready", accountId: conn.session.accountId });
    }

    if (!conn.authed || !conn.session || !conn.pub) return error(conn, "unauthenticated", msg.id);
    const me = conn.session.accountId;
    const myPub = conn.pub;

    switch (msg.t) {
      case "create": {
        const created = await store.create(msg.noteId, me, msg.wrappedKey);
        if (!created) return error(conn, "exists", msg.id);
        log("note created");
        return send(conn, { t: "ack", id: msg.id });
      }
      case "grant": {
        const result = await store.grant(msg.noteId, me, msg.member, msg.role, msg.wrappedKey);
        if (result !== "ok") return error(conn, result, msg.id);
        return send(conn, { t: "ack", id: msg.id });
      }
      case "list": {
        return send(conn, { t: "notes", id: msg.id, notes: await store.list(me) });
      }
      case "subscribe": {
        return serialize(msg.noteId, async () => {
          // Same answer for "missing" and "not a member" so note ids cannot be probed.
          const member = await store.membership(msg.noteId, me);
          if (!member) return error(conn, "not_found", msg.id);
          const [updates, lastClock] = await Promise.all([
            store.updatesSince(msg.noteId, msg.sinceSeq),
            store.lastClock(msg.noteId, myPub),
          ]);
          if (conn.ws.readyState !== conn.ws.OPEN) return;
          const subs = subscribers.get(msg.noteId) ?? new Set<Conn>();
          subs.add(conn);
          subscribers.set(msg.noteId, subs);
          conn.subscriptions.add(msg.noteId);
          send(conn, {
            t: "subscribed",
            id: msg.id,
            noteId: msg.noteId,
            role: member.role,
            wrappedKey: member.wrappedKey,
            updates,
            lastClock,
          });
        });
      }
      case "update": {
        const u = msg.u;
        return serialize(u.noteId, async () => {
          const member = await store.membership(u.noteId, me);
          if (!member) return error(conn, "not_found", msg.id);
          if (member.role !== "editor") return error(conn, "forbidden", msg.id);
          if (u.signer !== myPub) return error(conn, "bad_signature", msg.id);
          let valid = false;
          try {
            valid = verifyUpdateSignature(fromWire(u));
          } catch (e) {
            if (!(e instanceof CryptoError)) throw e;
          }
          if (!valid) return error(conn, "bad_signature", msg.id);
          // The device may have been revoked while this update waited its turn.
          if (!conn.authed) return;
          const result = await store.append(u);
          if (!result.ok) return error(conn, result.code, msg.id);
          send(conn, { t: "ack", id: msg.id, seq: result.seq });
          for (const sub of subscribers.get(u.noteId) ?? []) {
            if (sub !== conn) send(sub, { t: "update", noteId: u.noteId, seq: result.seq, u });
          }
        });
      }
    }
  }

  wss.on("connection", (ws) => {
    const conn: Conn = {
      ws,
      token: null,
      session: null,
      pub: null,
      challenge: null,
      authed: false,
      subscriptions: new Set(),
      queue: Promise.resolve(),
      queued: 0,
    };
    log(`connection opened (open=${wss.clients.size})`);
    // Transport-level faults (oversized frame, invalid UTF-8, bad opcode) are emitted here;
    // without a listener Node would crash the whole server. `ws` closes the socket itself.
    ws.on("error", (err) => {
      log(`socket error: ${(err as { code?: string }).code ?? "unknown"}`);
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return error(conn, "bad_request");
      const text = data.toString();
      const parsed = parseClientMessage(text);
      // Answer with the request id when we can read one, so the client's request settles.
      if (isProtocolError(parsed)) return error(conn, "bad_request", extractRequestId(text));
      if (++conn.queued > MAX_QUEUED_MESSAGES) {
        log("connection closed: too many queued messages");
        ws.close(1008, "too_many_messages");
        return;
      }
      conn.queue = conn.queue
        .then(() => handle(conn, parsed))
        .catch(() => {
          // Never echo internals to the client; log only the category. A storage failure
          // closes the socket so the client reconnects and resubscribes from its last seq.
          log(`internal error while handling ${parsed.t}`);
          error(conn, "bad_request", "id" in parsed ? parsed.id : undefined);
          ws.close(1011, "internal_error");
        })
        .finally(() => {
          conn.queued--;
        });
    });
    ws.on("close", () => {
      for (const noteId of conn.subscriptions) {
        const subs = subscribers.get(noteId);
        subs?.delete(conn);
        if (subs && subs.size === 0) subscribers.delete(noteId);
      }
      if (conn.session) {
        const set = byDevice.get(conn.session.deviceId);
        set?.delete(conn);
        if (set && set.size === 0) byDevice.delete(conn.session.deviceId);
      }
      log(`connection closed (open=${wss.clients.size})`);
    });
  });

  return {
    closeDevice(deviceId, reason) {
      for (const conn of byDevice.get(deviceId) ?? []) {
        conn.authed = false;
        if (reason === "revoked") conn.ws.close(4003, "revoked");
        else conn.ws.close(4001, "signed_out");
      }
    },
    close() {
      server.off("upgrade", onUpgrade);
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}

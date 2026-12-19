/**
 * Wire format between clients and the relay (JSON over WebSocket).
 * Every inbound message is untrusted: parse functions validate shape, types and sizes
 * and return a typed message or a ProtocolError — never throw on bad input.
 */
import { fromBase64, PROTOCOL_VERSION, toBase64, type SealedUpdate } from "@ghichu/crypto";

/** Upper bound for one WebSocket frame; the relay enforces it at the socket too. */
export const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_CIPHERTEXT_B64 = 900 * 1024;
/**
 * Largest plaintext a client may seal into one update so that the base64 ciphertext stays
 * under MAX_CIPHERTEXT_B64 (base64 adds 4/3, AEAD adds 16 bytes). Bigger single updates
 * need chunked transport, which comes later.
 */
export const MAX_UPDATE_PLAINTEXT_BYTES = 600 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const B64_RE = /^[A-Za-z0-9_-]*$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export type Role = "editor" | "viewer";

export interface WireUpdate {
  v: number;
  noteId: string;
  snapshotId: string;
  clock: number;
  signer: string;
  nonce: string;
  ct: string;
  sig: string;
}

export type ClientMessage =
  | { t: "hello"; pub: string }
  | { t: "auth"; sig: string }
  | { t: "create"; id: string; noteId: string }
  | { t: "grant"; id: string; noteId: string; member: string; role: Role }
  | { t: "subscribe"; id: string; noteId: string; sinceSeq: number }
  | { t: "update"; id: string; u: WireUpdate };

export type ErrorCode =
  | "bad_request"
  | "unauthenticated"
  | "auth_failed"
  | "not_found"
  | "exists"
  | "forbidden"
  | "bad_signature"
  | "stale_clock";

export type ServerMessage =
  | { t: "challenge"; nonce: string }
  | { t: "ready" }
  | { t: "ack"; id: string; seq?: number }
  | { t: "error"; id?: string; code: ErrorCode }
  | { t: "subscribed"; id: string; noteId: string; updates: { seq: number; u: WireUpdate }[]; lastClock: number }
  | { t: "update"; noteId: string; seq: number; u: WireUpdate };

export interface ProtocolError {
  error: "bad_request";
  reason: string;
}

export function isProtocolError(x: unknown): x is ProtocolError {
  return typeof x === "object" && x !== null && (x as ProtocolError).error === "bad_request";
}

const fail = (reason: string): ProtocolError => ({ error: "bad_request", reason });

type Obj = Record<string, unknown>;

function str(o: Obj, key: string, re: RegExp, maxLength: number): string | null {
  const v = o[key];
  return typeof v === "string" && v.length <= maxLength && re.test(v) ? v : null;
}

function nat(o: Obj, key: string): number | null {
  const v = o[key];
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

export function parseWireUpdate(raw: unknown): WireUpdate | ProtocolError {
  if (typeof raw !== "object" || raw === null) return fail("update must be an object");
  const o = raw as Obj;
  const v = nat(o, "v");
  const clock = nat(o, "clock");
  const noteId = str(o, "noteId", ID_RE, 64);
  const snapshotId = str(o, "snapshotId", ID_RE, 64);
  const signer = str(o, "signer", B64_RE, 64);
  const nonce = str(o, "nonce", B64_RE, 64);
  const sig = str(o, "sig", B64_RE, 128);
  const ct = str(o, "ct", B64_RE, MAX_CIPHERTEXT_B64);
  if (v !== PROTOCOL_VERSION) return fail("unsupported version");
  if (clock === null || !noteId || !snapshotId || !signer || !nonce || !sig || ct === null) {
    return fail("invalid update fields");
  }
  return { v, noteId, snapshotId, clock, signer, nonce, ct, sig };
}

export function parseClientMessage(text: string): ClientMessage | ProtocolError {
  if (text.length > MAX_MESSAGE_BYTES) return fail("message too large");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail("invalid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail("message must be an object");
  const o = raw as Obj;

  switch (o.t) {
    case "hello": {
      const pub = str(o, "pub", B64_RE, 64);
      return pub ? { t: "hello", pub } : fail("invalid pub");
    }
    case "auth": {
      const sig = str(o, "sig", B64_RE, 128);
      return sig ? { t: "auth", sig } : fail("invalid sig");
    }
    case "create": {
      const id = str(o, "id", REQUEST_ID_RE, 32);
      const noteId = str(o, "noteId", ID_RE, 64);
      return id && noteId ? { t: "create", id, noteId } : fail("invalid create");
    }
    case "grant": {
      const id = str(o, "id", REQUEST_ID_RE, 32);
      const noteId = str(o, "noteId", ID_RE, 64);
      const member = str(o, "member", B64_RE, 64);
      const role = o.role === "editor" || o.role === "viewer" ? o.role : null;
      return id && noteId && member && role ? { t: "grant", id, noteId, member, role } : fail("invalid grant");
    }
    case "subscribe": {
      const id = str(o, "id", REQUEST_ID_RE, 32);
      const noteId = str(o, "noteId", ID_RE, 64);
      const sinceSeq = nat(o, "sinceSeq");
      return id && noteId && sinceSeq !== null ? { t: "subscribe", id, noteId, sinceSeq } : fail("invalid subscribe");
    }
    case "update": {
      const id = str(o, "id", REQUEST_ID_RE, 32);
      if (!id) return fail("invalid id");
      const u = parseWireUpdate(o.u);
      return isProtocolError(u) ? u : { t: "update", id, u };
    }
    default:
      return fail("unknown message type");
  }
}

/** Best-effort read of a request id from a message that failed validation. */
export function extractRequestId(text: string): string | undefined {
  if (text.length > MAX_MESSAGE_BYTES) return undefined;
  try {
    const raw: unknown = JSON.parse(text);
    if (typeof raw !== "object" || raw === null) return undefined;
    const id = (raw as Obj).id;
    return typeof id === "string" && REQUEST_ID_RE.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Server messages are trusted for shape only after this check (client side). */
export function parseServerMessage(text: string): ServerMessage | ProtocolError {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail("invalid JSON");
  }
  if (typeof raw !== "object" || raw === null) return fail("message must be an object");
  const o = raw as Obj;
  switch (o.t) {
    case "challenge":
      return typeof o.nonce === "string" ? { t: "challenge", nonce: o.nonce } : fail("invalid challenge");
    case "ready":
      return { t: "ready" };
    case "ack": {
      if (typeof o.id !== "string") return fail("invalid ack");
      const seq = nat(o, "seq");
      return seq === null ? { t: "ack", id: o.id } : { t: "ack", id: o.id, seq };
    }
    case "error":
      return typeof o.code === "string"
        ? { t: "error", code: o.code as ErrorCode, ...(typeof o.id === "string" ? { id: o.id } : {}) }
        : fail("invalid error");
    case "subscribed": {
      const lastClock = nat(o, "lastClock");
      if (typeof o.id !== "string" || typeof o.noteId !== "string" || lastClock === null || !Array.isArray(o.updates)) {
        return fail("invalid subscribed");
      }
      const updates: { seq: number; u: WireUpdate }[] = [];
      for (const item of o.updates as unknown[]) {
        const entry = parseSeqUpdate(item);
        if (isProtocolError(entry)) return entry;
        updates.push(entry);
      }
      return { t: "subscribed", id: o.id, noteId: o.noteId, updates, lastClock };
    }
    case "update": {
      if (typeof o.noteId !== "string") return fail("invalid update");
      const entry = parseSeqUpdate(o);
      return isProtocolError(entry) ? entry : { t: "update", noteId: o.noteId, ...entry };
    }
    default:
      return fail("unknown message type");
  }
}

function parseSeqUpdate(raw: unknown): { seq: number; u: WireUpdate } | ProtocolError {
  if (typeof raw !== "object" || raw === null) return fail("invalid entry");
  const seq = nat(raw as Obj, "seq");
  const u = parseWireUpdate((raw as Obj).u);
  if (seq === null) return fail("invalid seq");
  return isProtocolError(u) ? u : { seq, u };
}

export function toWire(u: SealedUpdate): WireUpdate {
  return {
    v: u.version,
    noteId: u.noteId,
    snapshotId: u.snapshotId,
    clock: u.clock,
    signer: toBase64(u.signerPublicKey),
    nonce: toBase64(u.nonce),
    ct: toBase64(u.ciphertext),
    sig: toBase64(u.signature),
  };
}

/** Throws CryptoError on invalid base64; callers treat that as a bad request. */
export function fromWire(w: WireUpdate): SealedUpdate {
  return {
    version: w.v,
    noteId: w.noteId,
    snapshotId: w.snapshotId,
    clock: w.clock,
    signerPublicKey: fromBase64(w.signer),
    nonce: fromBase64(w.nonce),
    ciphertext: fromBase64(w.ct),
    signature: fromBase64(w.sig),
  };
}

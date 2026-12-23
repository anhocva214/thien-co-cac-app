/**
 * An update too big for one message travels as numbered pieces of its bytes. The other side
 * applies it only once all are there: half an edit (a list whose lines are still to come) would
 * look broken to an open editor, which would tidy it away and sync that.
 */
import * as Y from "yjs";
import { randomId } from "@ghichu/crypto";

/** No Yjs update begins like this: its first number would be out of range. */
const MARK = 0xff;
const MARK_BYTES = 10;
const ID_BYTES = 24;
const HEADER_BYTES = MARK_BYTES + ID_BYTES + 4;
const MAX_PIECES = 1024;

export interface Piece {
  /** The same for all pieces of one update. */
  id: string;
  index: number;
  count: number;
  bytes: Uint8Array;
}

export function cutIntoPieces(update: Uint8Array, maxBytes: number): Uint8Array[] {
  const room = maxBytes - HEADER_BYTES;
  const count = Math.ceil(update.length / room);
  const id = new TextEncoder().encode(randomId((ID_BYTES / 4) * 3));
  return Array.from({ length: count }, (_, index) => {
    const bytes = update.subarray(index * room, (index + 1) * room);
    const out = new Uint8Array(HEADER_BYTES + bytes.length);
    out.fill(MARK, 0, MARK_BYTES);
    out.set(id, MARK_BYTES);
    const numbers = new DataView(out.buffer);
    numbers.setUint16(MARK_BYTES + ID_BYTES, index);
    numbers.setUint16(MARK_BYTES + ID_BYTES + 2, count);
    out.set(bytes, HEADER_BYTES);
    return out;
  });
}

/** The piece in `plaintext`, or null if it is an ordinary update. Throws on a malformed piece. */
export function readPiece(plaintext: Uint8Array): Piece | null {
  if (plaintext.length < MARK_BYTES || plaintext.subarray(0, MARK_BYTES).some((b) => b !== MARK)) return null;
  if (plaintext.length <= HEADER_BYTES) throw new Error("invalid piece");
  const numbers = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
  const index = numbers.getUint16(MARK_BYTES + ID_BYTES);
  const count = numbers.getUint16(MARK_BYTES + ID_BYTES + 2);
  if (index >= count || count > MAX_PIECES) throw new Error("invalid piece");
  const id = new TextDecoder().decode(plaintext.subarray(MARK_BYTES, MARK_BYTES + ID_BYTES));
  return { id, index, count, bytes: plaintext.slice(HEADER_BYTES) };
}

export function joinPieces(pieces: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of pieces) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Whether one single insertion in `update` is bigger than `maxBytes`, or all of it too big to send. */
export function isTooLarge(update: Uint8Array, maxBytes: number): boolean {
  if (update.length > (maxBytes - HEADER_BYTES) * MAX_PIECES) return true;
  return Y.decodeUpdate(update).structs.some((s) => {
    const out = new Y.UpdateEncoderV1();
    s.write(out, 0);
    return out.toUint8Array().length > maxBytes;
  });
}

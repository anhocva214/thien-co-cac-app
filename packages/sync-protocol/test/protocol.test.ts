import { beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { generateDocKey, generateSigningKeyPair, initCrypto, sealUpdate } from "@ghichu/crypto";
import { fromWire, isProtocolError, MAX_MESSAGE_BYTES, parseClientMessage, toWire } from "../src/index.ts";

beforeAll(async () => {
  await initCrypto();
});

function validUpdateMessage() {
  const u = sealUpdate(
    new Uint8Array([1, 2, 3]),
    { noteId: "note-0001", snapshotId: "snap-0001", clock: 7 },
    generateDocKey(),
    generateSigningKeyPair(),
  );
  return { t: "update", id: "r1", u: toWire(u) };
}

describe("parseClientMessage", () => {
  it("accepts a valid update and round-trips it through the wire format", () => {
    const msg = validUpdateMessage();
    const parsed = parseClientMessage(JSON.stringify(msg));
    expect(isProtocolError(parsed)).toBe(false);
    if (isProtocolError(parsed) || parsed.t !== "update") throw new Error("unexpected");
    expect(toWire(fromWire(parsed.u))).toEqual(msg.u);
  });

  it.each([
    ["invalid JSON", "{"],
    ["array", "[]"],
    ["unknown type", JSON.stringify({ t: "drop_table" })],
    ["short noteId", JSON.stringify({ t: "create", id: "r1", noteId: "abc" })],
    ["noteId with path chars", JSON.stringify({ t: "create", id: "r1", noteId: "../../etc/passwd" })],
    ["bad role", JSON.stringify({ t: "grant", id: "r1", noteId: "note-0001", member: "AAAA", role: "admin" })],
    ["negative sinceSeq", JSON.stringify({ t: "subscribe", id: "r1", noteId: "note-0001", sinceSeq: -1 })],
    ["float sinceSeq", JSON.stringify({ t: "subscribe", id: "r1", noteId: "note-0001", sinceSeq: 1.5 })],
  ])("rejects %s", (_name, text) => {
    expect(isProtocolError(parseClientMessage(text))).toBe(true);
  });

  it("rejects updates with a non-base64 or missing field", () => {
    for (const field of ["ct", "sig", "nonce", "signer"] as const) {
      const msg = validUpdateMessage();
      const u = msg.u as unknown as Record<string, unknown>;
      u[field] = "has spaces!";
      expect(isProtocolError(parseClientMessage(JSON.stringify(msg)))).toBe(true);
      delete u[field];
      expect(isProtocolError(parseClientMessage(JSON.stringify(msg)))).toBe(true);
    }
  });

  it("rejects an unsupported protocol version", () => {
    const msg = validUpdateMessage();
    msg.u.v = 2;
    expect(isProtocolError(parseClientMessage(JSON.stringify(msg)))).toBe(true);
  });

  it("rejects oversized messages before parsing", () => {
    expect(isProtocolError(parseClientMessage(" ".repeat(MAX_MESSAGE_BYTES + 1)))).toBe(true);
  });

  it("never throws on arbitrary input (property)", async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.string(), fc.json()), (text) => {
        parseClientMessage(text);
      }),
      { seed: 20261219, numRuns: 500 },
    );
  });
});

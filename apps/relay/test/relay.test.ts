import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  fromBase64,
  generateDocKey,
  generateSigningKeyPair,
  initCrypto,
  sealUpdate,
  signChallenge,
  toBase64,
  type KeyPair,
} from "@ghichu/crypto";
import { toWire } from "@ghichu/sync-protocol";
import { startRelay, type Relay } from "../src/relay.ts";

/** Minimal raw client so tests can send exactly what an attacker would. */
class Raw {
  private queue: unknown[] = [];
  private waiters: ((m: unknown) => void)[] = [];
  private constructor(readonly ws: WebSocket) {
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      const w = this.waiters.shift();
      if (w) w(msg);
      else this.queue.push(msg);
    };
  }
  static async open(port: number): Promise<Raw> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((r, j) => {
      ws.onopen = r;
      ws.onerror = j;
    });
    return new Raw(ws);
  }
  send(msg: unknown) {
    this.ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  next(): Promise<any> {
    const m = this.queue.shift();
    if (m !== undefined) return Promise.resolve(m);
    return new Promise((r) => this.waiters.push(r));
  }
  async auth(kp: KeyPair): Promise<void> {
    this.send({ t: "hello", pub: toBase64(kp.publicKey) });
    const ch = await this.next();
    this.send({ t: "auth", sig: toBase64(signChallenge(fromBase64(ch.nonce), kp)) });
    expect(await this.next()).toEqual({ t: "ready" });
  }
  close() {
    this.ws.close();
  }
}

const NOTE = "note-0001";
const SNAP = "snap-0001";
let relay: Relay;
const open: Raw[] = [];

async function client(kp?: KeyPair): Promise<Raw> {
  const c = await Raw.open(relay.port);
  open.push(c);
  if (kp) await c.auth(kp);
  return c;
}

function update(kp: KeyPair, clock: number, text = "hello", noteId = NOTE) {
  return toWire(sealUpdate(new TextEncoder().encode(text), { noteId, snapshotId: SNAP, clock }, generateDocKey(), kp));
}

beforeAll(async () => {
  await initCrypto();
});
beforeEach(async () => {
  relay = await startRelay();
});
afterEach(async () => {
  for (const c of open.splice(0)) c.close();
  await relay.close();
});

describe("authentication", () => {
  it("rejects requests before authentication", async () => {
    const c = await client();
    c.send({ t: "create", id: "1", noteId: NOTE });
    expect(await c.next()).toEqual({ t: "error", id: "1", code: "unauthenticated" });
  });

  it("rejects a challenge signed with another key and closes the socket", async () => {
    const victim = generateSigningKeyPair();
    const attacker = generateSigningKeyPair();
    const c = await client();
    c.send({ t: "hello", pub: toBase64(victim.publicKey) });
    const ch = await c.next();
    c.send({ t: "auth", sig: toBase64(signChallenge(fromBase64(ch.nonce), attacker)) });
    expect(await c.next()).toEqual({ t: "error", code: "auth_failed" });
    await new Promise((r) => (c.ws.onclose = r));
  });

  it("survives transport-level faults (oversized frame, invalid UTF-8) and keeps serving others", async () => {
    const { WebSocket: NodeWs } = await import("ws");
    const openNodeWs = async () => {
      const ws = new NodeWs(`ws://127.0.0.1:${relay.port}`);
      ws.on("error", () => {}); // the client side sees the forced close; that is expected
      await new Promise((r) => ws.once("open", r));
      return ws;
    };
    const oversized = await openNodeWs();
    oversized.send("x".repeat(1024 * 1024 + 10));
    await new Promise((r) => oversized.once("close", r));

    const badUtf8 = await openNodeWs();
    badUtf8.send(Buffer.from([0xc3, 0x28]), { binary: false });
    await new Promise((r) => badUtf8.once("close", r));

    // The relay process is still up and authenticates a new client.
    await client(generateSigningKeyPair());
  });

  it("answers an invalid request with its id so the caller's request settles", async () => {
    const kp = generateSigningKeyPair();
    const c = await client(kp);
    const u = { ...update(kp, 1), ct: "A".repeat(950 * 1024) }; // over the ciphertext limit, under the frame limit
    c.send({ t: "update", id: "big", u });
    expect(await c.next()).toEqual({ t: "error", id: "big", code: "bad_request" });
  });

  it("rejects malformed and binary messages without crashing", async () => {
    const c = await client();
    c.send("{not json");
    expect(await c.next()).toEqual({ t: "error", code: "bad_request" });
    c.ws.send(new Uint8Array([1, 2, 3]));
    expect(await c.next()).toEqual({ t: "error", code: "bad_request" });
  });
});

describe("authorization and integrity", () => {
  async function ownerWithNote() {
    const ownerKp = generateSigningKeyPair();
    const owner = await client(ownerKp);
    owner.send({ t: "create", id: "c", noteId: NOTE });
    expect(await owner.next()).toEqual({ t: "ack", id: "c" });
    return { ownerKp, owner };
  }

  it("accepts a signed update from an editor and fans it out", async () => {
    const { ownerKp, owner } = await ownerWithNote();
    const bobKp = generateSigningKeyPair();
    owner.send({ t: "grant", id: "g", noteId: NOTE, member: toBase64(bobKp.publicKey), role: "editor" });
    expect(await owner.next()).toEqual({ t: "ack", id: "g" });
    const bob = await client(bobKp);
    bob.send({ t: "subscribe", id: "s", noteId: NOTE, sinceSeq: 0 });
    expect((await bob.next()).t).toBe("subscribed");

    const u = update(ownerKp, 10);
    owner.send({ t: "update", id: "u", u });
    expect(await owner.next()).toEqual({ t: "ack", id: "u", seq: 1 });
    expect(await bob.next()).toEqual({ t: "update", noteId: NOTE, seq: 1, u });
  });

  it("rejects a viewer's update", async () => {
    const { owner } = await ownerWithNote();
    const viewerKp = generateSigningKeyPair();
    owner.send({ t: "grant", id: "g", noteId: NOTE, member: toBase64(viewerKp.publicKey), role: "viewer" });
    await owner.next();
    const viewer = await client(viewerKp);
    viewer.send({ t: "update", id: "u", u: update(viewerKp, 1) });
    expect(await viewer.next()).toEqual({ t: "error", id: "u", code: "forbidden" });
  });

  it("hides notes from non-members (same answer as missing)", async () => {
    await ownerWithNote();
    const stranger = await client(generateSigningKeyPair());
    stranger.send({ t: "subscribe", id: "s", noteId: NOTE, sinceSeq: 0 });
    expect(await stranger.next()).toEqual({ t: "error", id: "s", code: "not_found" });
    stranger.send({ t: "subscribe", id: "s2", noteId: "note-missing", sinceSeq: 0 });
    expect(await stranger.next()).toEqual({ t: "error", id: "s2", code: "not_found" });
  });

  it("only the owner can grant access", async () => {
    const { owner } = await ownerWithNote();
    const bobKp = generateSigningKeyPair();
    owner.send({ t: "grant", id: "g", noteId: NOTE, member: toBase64(bobKp.publicKey), role: "viewer" });
    await owner.next();
    const bob = await client(bobKp);
    bob.send({ t: "grant", id: "g2", noteId: NOTE, member: toBase64(bobKp.publicKey), role: "editor" });
    expect(await bob.next()).toEqual({ t: "error", id: "g2", code: "forbidden" });
  });

  it("rejects an update signed by someone else or with a forged signature", async () => {
    const { ownerKp, owner } = await ownerWithNote();
    const other = update(generateSigningKeyPair(), 5);
    owner.send({ t: "update", id: "u1", u: other });
    expect(await owner.next()).toEqual({ t: "error", id: "u1", code: "bad_signature" });

    const forged = { ...update(ownerKp, 6), ct: update(ownerKp, 6, "tampered").ct };
    owner.send({ t: "update", id: "u2", u: forged });
    expect(await owner.next()).toEqual({ t: "error", id: "u2", code: "bad_signature" });
  });

  it("rejects replayed or older clocks", async () => {
    const { ownerKp, owner } = await ownerWithNote();
    const u = update(ownerKp, 100);
    owner.send({ t: "update", id: "u1", u });
    expect((await owner.next()).t).toBe("ack");
    owner.send({ t: "update", id: "u2", u });
    expect(await owner.next()).toEqual({ t: "error", id: "u2", code: "stale_clock" });
    owner.send({ t: "update", id: "u3", u: update(ownerKp, 99) });
    expect(await owner.next()).toEqual({ t: "error", id: "u3", code: "stale_clock" });
  });

  it("stores only ciphertext — no plaintext anywhere in server state", async () => {
    const { ownerKp, owner } = await ownerWithNote();
    const marker = "MARKER-plaintext-7f3a";
    owner.send({ t: "update", id: "u", u: update(ownerKp, 1, `ghi chú ${marker}`) });
    await owner.next();
    const state = JSON.stringify(relay.dump());
    expect(state).not.toContain(marker);
    const stored = (relay.dump() as { updates: { u: { ct: string } }[] }[])[0]!.updates[0]!.u.ct;
    expect(new TextDecoder().decode(fromBase64(stored))).not.toContain(marker);
  });
});

import { afterEach, beforeAll, beforeEach, describe, expect, inject, it, vi } from "vitest";
import {
  fromBase64,
  generateDocKey,
  generateSigningKeyPair,
  initCrypto,
  sealUpdate,
  signChallenge,
  toBase64,
  wrapDocKey,
  type KeyPair,
} from "@ghichu/crypto";
import { SYNC_PROTOCOL_VERSION, toWire } from "@ghichu/sync-protocol";
import { AccountClient, type DeviceIdentity } from "@ghichu/account-client";
import { startTestServer, type TestServer } from "../src/testing.ts";
import { startServer } from "../src/server.ts";
import { NoteStore } from "../src/store.ts";

/** Minimal raw client so tests can send exactly what an attacker would. */
class Raw {
  private queue: unknown[] = [];
  private waiters: ((m: unknown) => void)[] = [];
  closed: Promise<number>;
  private constructor(readonly ws: WebSocket) {
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      const w = this.waiters.shift();
      if (w) w(msg);
      else this.queue.push(msg);
    };
    this.closed = new Promise((r) => ws.addEventListener("close", (ev) => r(ev.code)));
  }
  static async open(url: string): Promise<Raw> {
    const ws = new WebSocket(url);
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
  hello(user: { sessionToken: string; device: KeyPair }) {
    this.send({ t: "hello", v: SYNC_PROTOCOL_VERSION, token: user.sessionToken, pub: toBase64(user.device.publicKey) });
  }
  async auth(user: DeviceIdentity): Promise<void> {
    this.hello(user);
    const ch = await this.next();
    this.send({ t: "auth", sig: toBase64(signChallenge(fromBase64(ch.nonce), user.device)) });
    expect(await this.next()).toEqual({ t: "ready", accountId: user.accountId });
  }
  close() {
    this.ws.close();
  }
}

const NOTE = "note-0001";
const SNAP = "snap-0001";
const PASSWORD = "mật khẩu thử nghiệm";
let server: TestServer;
let api: AccountClient;
const open: Raw[] = [];
let n = 0;

async function user(): Promise<DeviceIdentity> {
  return api.register(`relay${++n}-${Date.now()}@test.local`, PASSWORD, "máy thử");
}

async function client(u?: DeviceIdentity): Promise<Raw> {
  const c = await Raw.open(server.syncUrl);
  open.push(c);
  if (u) await c.auth(u);
  return c;
}

function update(kp: KeyPair, clock: number, text = "hello", noteId = NOTE) {
  return toWire(sealUpdate(new TextEncoder().encode(text), { noteId, snapshotId: SNAP, clock }, generateDocKey(), kp));
}

/** A document key sealed to a member's account (the server only stores it). */
const keyFor = (u: DeviceIdentity) => toBase64(wrapDocKey(generateDocKey(), u.keys.identityBox.publicKey));

beforeAll(async () => {
  await initCrypto();
});
beforeEach(async () => {
  server = await startTestServer(inject("pgUrl"));
  api = new AccountClient(server.url);
});
afterEach(async () => {
  for (const c of open.splice(0)) c.close();
  await server.close();
});

describe("authentication", () => {
  it("rejects requests before authentication", async () => {
    const c = await client();
    c.send({ t: "create", id: "1", noteId: NOTE, wrappedKey: "A".repeat(64) });
    expect(await c.next()).toEqual({ t: "error", id: "1", code: "unauthenticated" });
  });

  it("rejects a challenge signed with another key and closes the socket", async () => {
    const victim = await user();
    const attacker = generateSigningKeyPair();
    const c = await client();
    c.hello(victim);
    const ch = await c.next();
    c.send({ t: "auth", sig: toBase64(signChallenge(fromBase64(ch.nonce), attacker)) });
    expect(await c.next()).toEqual({ t: "error", code: "auth_failed" });
    expect(await c.closed).toBe(4001);
  });

  it("rejects a missing, unknown or revoked session, and a token used with another device key", async () => {
    const u = await user();
    for (const hello of [
      { token: "x".repeat(43), device: u.device },
      { token: u.sessionToken, device: generateSigningKeyPair() },
    ]) {
      const c = await client();
      c.hello({ sessionToken: hello.token, device: hello.device });
      expect(await c.next()).toEqual({ t: "error", code: "auth_failed" });
      expect(await c.closed).toBe(4001);
    }
    await api.logout(u.sessionToken);
    const c = await client();
    c.hello(u);
    expect(await c.next()).toEqual({ t: "error", code: "auth_failed" });
  });

  it("refuses an older protocol version with a clear code", async () => {
    const u = await user();
    const c = await client();
    c.send({ t: "hello", v: 1, token: u.sessionToken, pub: toBase64(u.device.publicKey) });
    expect(await c.next()).toEqual({ t: "error", code: "unsupported_version" });
    expect(await c.closed).toBe(4002);
  });

  it("survives transport-level faults (oversized frame, invalid UTF-8) and keeps serving others", async () => {
    const { WebSocket: NodeWs } = await import("ws");
    const openNodeWs = async () => {
      const ws = new NodeWs(server.syncUrl);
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

    // The server process is still up and authenticates a new client.
    await client(await user());
  });

  it("answers an invalid request with its id so the caller's request settles", async () => {
    const u = await user();
    const c = await client(u);
    const big = { ...update(u.device, 1), ct: "A".repeat(950 * 1024) }; // over the ciphertext limit, under the frame limit
    c.send({ t: "update", id: "big", u: big });
    expect(await c.next()).toEqual({ t: "error", id: "big", code: "bad_request" });
  });

  it("rejects malformed and binary messages without crashing", async () => {
    const c = await client();
    c.send("{not json");
    expect(await c.next()).toEqual({ t: "error", code: "bad_request" });
    c.ws.send(new Uint8Array([1, 2, 3]));
    expect(await c.next()).toEqual({ t: "error", code: "bad_request" });
  });

  it("only accepts sync connections on the sync path", async () => {
    await expect(Raw.open(server.syncUrl.replace("/v1/sync", "/other"))).rejects.toBeDefined();
  });
});

describe("authorization and integrity", () => {
  async function ownerWithNote() {
    const ownerUser = await user();
    const owner = await client(ownerUser);
    owner.send({ t: "create", id: "c", noteId: NOTE, wrappedKey: keyFor(ownerUser) });
    expect(await owner.next()).toEqual({ t: "ack", id: "c" });
    return { ownerUser, ownerKp: ownerUser.device, owner };
  }

  it("accepts a signed update from an editor and fans it out", async () => {
    const { ownerKp, owner } = await ownerWithNote();
    const bobUser = await user();
    owner.send({ t: "grant", id: "g", noteId: NOTE, member: bobUser.accountId, role: "editor", wrappedKey: keyFor(bobUser) });
    expect(await owner.next()).toEqual({ t: "ack", id: "g" });
    const bob = await client(bobUser);
    bob.send({ t: "subscribe", id: "s", noteId: NOTE, sinceSeq: 0 });
    expect((await bob.next()).t).toBe("subscribed");

    const u = update(ownerKp, 10);
    owner.send({ t: "update", id: "u", u });
    expect(await owner.next()).toEqual({ t: "ack", id: "u", seq: 1 });
    expect(await bob.next()).toEqual({ t: "update", noteId: NOTE, seq: 1, u });
  });

  it("answers a malformed document key or member id with an error instead of dropping the connection", async () => {
    const u = await user();
    const c = await client(u);
    c.send({ t: "create", id: "short", noteId: NOTE, wrappedKey: "AAAA" });
    expect(await c.next()).toEqual({ t: "error", id: "short", code: "bad_request" });
    c.send({ t: "create", id: "c", noteId: NOTE, wrappedKey: keyFor(u) });
    expect(await c.next()).toEqual({ t: "ack", id: "c" });
    c.send({ t: "grant", id: "g", noteId: NOTE, member: "-".repeat(36), role: "viewer", wrappedKey: keyFor(u) });
    expect(await c.next()).toEqual({ t: "error", id: "g", code: "not_found" });
  });

  it("rejects a viewer's update", async () => {
    const { owner } = await ownerWithNote();
    const viewerUser = await user();
    owner.send({ t: "grant", id: "g", noteId: NOTE, member: viewerUser.accountId, role: "viewer", wrappedKey: keyFor(viewerUser) });
    await owner.next();
    const viewer = await client(viewerUser);
    viewer.send({ t: "update", id: "u", u: update(viewerUser.device, 1) });
    expect(await viewer.next()).toEqual({ t: "error", id: "u", code: "forbidden" });
  });

  it("hides notes from non-members (same answer as missing)", async () => {
    await ownerWithNote();
    const stranger = await client(await user());
    stranger.send({ t: "subscribe", id: "s", noteId: NOTE, sinceSeq: 0 });
    expect(await stranger.next()).toEqual({ t: "error", id: "s", code: "not_found" });
    stranger.send({ t: "subscribe", id: "s2", noteId: "note-missing", sinceSeq: 0 });
    expect(await stranger.next()).toEqual({ t: "error", id: "s2", code: "not_found" });
    stranger.send({ t: "grant", id: "g", noteId: NOTE, member: "00000000-0000-4000-8000-000000000000", role: "editor", wrappedKey: "A".repeat(64) });
    expect(await stranger.next()).toEqual({ t: "error", id: "g", code: "not_found" });
  });

  it("only the owner can grant access", async () => {
    const { owner } = await ownerWithNote();
    const bobUser = await user();
    owner.send({ t: "grant", id: "g", noteId: NOTE, member: bobUser.accountId, role: "viewer", wrappedKey: keyFor(bobUser) });
    await owner.next();
    const bob = await client(bobUser);
    bob.send({ t: "grant", id: "g2", noteId: NOTE, member: bobUser.accountId, role: "editor", wrappedKey: keyFor(bobUser) });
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
    const state = await server.dumpAll();
    expect(state).not.toContain(marker);
    expect(state).not.toContain(Buffer.from(marker).toString("hex"));
    const stored = (await server.db.query<{ ct: Buffer }>("SELECT ct FROM note_updates")).rows[0]!.ct;
    expect(new TextDecoder().decode(stored)).not.toContain(marker);
  });
});

describe("accounts, devices and persistence", () => {
  it("a second device of the same account sees and writes the account's notes", async () => {
    const e = `same${++n}@test.local`;
    const a = await api.register(e, PASSWORD, "A");
    const ca = await client(a);
    ca.send({ t: "create", id: "c", noteId: NOTE, wrappedKey: keyFor(a) });
    await ca.next();
    const b = await api.login(e, PASSWORD, "B");
    const cb = await client(b);
    cb.send({ t: "list", id: "l" });
    const list = await cb.next();
    expect(list.notes).toHaveLength(1);
    expect(list.notes[0]).toMatchObject({ noteId: NOTE, role: "editor", lastSeq: 0 });
    cb.send({ t: "update", id: "u", u: update(b.device, 1) });
    expect(await cb.next()).toEqual({ t: "ack", id: "u", seq: 1 });
  });

  it("closes a revoked device's connection at once and refuses it afterwards", async () => {
    const e = `revoke${++n}@test.local`;
    const a = await api.register(e, PASSWORD, "A");
    const b = await api.login(e, PASSWORD, "B");
    const cb = await client(b);
    await api.revokeDevice(a.sessionToken, b.deviceId);
    expect(await cb.closed).toBe(4003);
    const again = await client();
    again.hello(b);
    expect(await again.next()).toEqual({ t: "error", code: "auth_failed" });
  });

  it("refuses a device revoked between hello and auth", async () => {
    const e = `halfway${++n}@test.local`;
    const a = await api.register(e, PASSWORD, "A");
    const b = await api.login(e, PASSWORD, "B");
    const c = await client();
    c.hello(b);
    const ch = await c.next();
    await api.revokeDevice(a.sessionToken, b.deviceId);
    c.send({ t: "auth", sig: toBase64(signChallenge(fromBase64(ch.nonce), b.device)) });
    const outcome = await Promise.race([c.closed.then((code) => ({ closed: code })), c.next()]);
    expect(outcome).toEqual({ closed: 4003 });
  });

  it("closes the open connections of sessions that end: password change, recovery, logout", async () => {
    const e = `ended${++n}@test.local`;
    const a = await api.register(e, PASSWORD, "A");
    const b = await api.login(e, PASSWORD, "B");
    const cb = await client(b);
    await api.changePassword(a, "mật khẩu mới thứ nhất");
    expect(await cb.closed).toBe(4001);

    const ca = await client(a);
    const r = await api.recover(e, a.recoveryPhrase, "mật khẩu mới thứ hai", "R");
    expect(await ca.closed).toBe(4001);

    const cr = await client(r);
    await api.logout(r.sessionToken);
    expect(await cr.closed).toBe(4001);

    // The sync log never carries a token or an email.
    const logs = server.logs.join("\n");
    for (const secret of [a.sessionToken, b.sessionToken, r.sessionToken, e]) expect(logs).not.toContain(secret);
  });

  it("refuses to start with a missing or wrong OPAQUE setup", async () => {
    for (const opaqueServerSetup of ["", "not-a-setup"]) {
      await expect(startServer({ db: server.db, opaqueServerSetup, isEmailAllowed: () => true })).rejects.toThrow("invalid OPAQUE server setup");
    }
  });

  it("keeps notes, members and clocks across a server restart", async () => {
    const { ownerUser, ownerKp, owner } = await (async () => {
      const u = await user();
      const c = await client(u);
      c.send({ t: "create", id: "c", noteId: NOTE, wrappedKey: keyFor(u) });
      await c.next();
      return { ownerUser: u, ownerKp: u.device, owner: c };
    })();
    owner.send({ t: "update", id: "u", u: update(ownerKp, 50, "trước khi khởi động lại") });
    await owner.next();
    for (const c of open.splice(0)) c.close();
    await server.close();

    server = await startTestServer(inject("pgUrl"), { restartOf: { schema: server.schema, opaqueServerSetup: server.opaqueServerSetup } });
    const c = await client(ownerUser); // the session survives too
    c.send({ t: "subscribe", id: "s", noteId: NOTE, sinceSeq: 0 });
    const sub = await c.next();
    expect(sub.updates.map((x: { seq: number }) => x.seq)).toEqual([1]);
    expect(sub.lastClock).toBe(50);
    c.send({ t: "update", id: "u2", u: update(ownerKp, 50) });
    expect(await c.next()).toEqual({ t: "error", id: "u2", code: "stale_clock" });
    c.send({ t: "update", id: "u3", u: update(ownerKp, 51) });
    expect(await c.next()).toEqual({ t: "ack", id: "u3", seq: 2 });
  });

  it("hands out gap-free seqs and delivers them in order when two devices write at once", async () => {
    const e = `race${++n}@test.local`;
    const a = await api.register(e, PASSWORD, "A");
    const b = await api.login(e, PASSWORD, "B");
    const ca = await client(a);
    const cb = await client(b);
    ca.send({ t: "create", id: "c", noteId: NOTE, wrappedKey: keyFor(a) });
    await ca.next();
    const watcher = await client(await api.login(e, PASSWORD, "W"));
    watcher.send({ t: "subscribe", id: "s", noteId: NOTE, sinceSeq: 0 });
    await watcher.next();

    const N = 200;
    const WINDOW = 50; // stays under the server's cap of 64 unanswered messages per connection
    const acks: number[] = [];
    for (let start = 1; start <= N; start += WINDOW) {
      for (let i = start; i < start + WINDOW; i++) {
        ca.send({ t: "update", id: `a${i}`, u: update(a.device, i) });
        cb.send({ t: "update", id: `b${i}`, u: update(b.device, i) });
      }
      for (let i = 0; i < WINDOW; i++) acks.push((await ca.next()).seq, (await cb.next()).seq);
    }
    expect([...acks].sort((x, y) => x - y)).toEqual(Array.from({ length: 2 * N }, (_, i) => i + 1));

    const seen: number[] = [];
    for (let i = 0; i < 2 * N; i++) seen.push((await watcher.next()).seq);
    expect(seen).toEqual(Array.from({ length: 2 * N }, (_, i) => i + 1));
  });

  it("does not lose an update that lands while a subscriber is still reading the history", async () => {
    const e = `gap${++n}@test.local`;
    const a = await api.register(e, PASSWORD, "A");
    const b = await api.login(e, PASSWORD, "B");
    const ca = await client(a);
    const cb = await client(b);
    ca.send({ t: "create", id: "c", noteId: NOTE, wrappedKey: keyFor(a) });
    await ca.next();

    let acked!: () => void;
    const ackSeen = new Promise<void>((r) => (acked = r));
    const read = NoteStore.prototype.updatesSince;
    const spy = vi.spyOn(NoteStore.prototype, "updatesSince").mockImplementation(async function (this: NoteStore, noteId, sinceSeq) {
      const rows = await read.call(this, noteId, sinceSeq);
      // A write races in after the history was read but before the subscriber is registered.
      ca.send({ t: "update", id: "u1", u: update(a.device, 1) });
      await Promise.race([ackSeen, new Promise((r) => setTimeout(r, 500))]);
      return rows;
    });
    try {
      cb.send({ t: "subscribe", id: "s", noteId: NOTE, sinceSeq: 0 });
      const sub = await cb.next();
      expect(await ca.next()).toEqual({ t: "ack", id: "u1", seq: 1 });
      acked();
      const seen: number[] = sub.updates.map((x: { seq: number }) => x.seq);
      if (seen.length === 0) {
        const pushed = await Promise.race([cb.next(), new Promise((r) => setTimeout(() => r(null), 1000))]);
        if (pushed) seen.push((pushed as { seq: number }).seq);
      }
      expect(seen).toEqual([1]);
    } finally {
      spy.mockRestore();
    }
  });

  it("cuts off a client that floods requests faster than they are answered", async () => {
    const u = await user();
    const c = await client(u);
    for (let i = 0; i < 500; i++) c.send({ t: "list", id: `l${i}` });
    expect(await c.closed).toBe(1008);
  });
});

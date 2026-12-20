import { afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import * as fc from "fast-check";
import * as Y from "yjs";
import {
  fromBase64,
  generateDocKey,
  generateSigningKeyPair,
  initCrypto,
  randomId,
  sealUpdate,
  toBase64,
  unwrapDocKey,
  wrapDocKey,
  type KeyPair,
} from "@ghichu/crypto";
import { toWire } from "@ghichu/sync-protocol";
import { startTestServer, type TestServer } from "@ghichu/relay/testing";
import { AccountClient, type DeviceIdentity } from "@ghichu/account-client";
import { NoteSync, RelayClient } from "../src/index.ts";

let server: TestServer;
let api: AccountClient;
const cleanups: (() => void)[] = [];
const PASSWORD = "mật khẩu thử nghiệm";
let n = 0;
const newUser = () => api.register(`sync${++n}-${Date.now()}@test.local`, PASSWORD, "máy thử");
const connectAs = (u: DeviceIdentity) => new RelayClient(server.syncUrl, u.device, { sessionToken: u.sessionToken });

beforeAll(async () => {
  await initCrypto();
});
beforeEach(async () => {
  server = await startTestServer(inject("pgUrl"));
  api = new AccountClient(server.url);
});
afterEach(async () => {
  for (const c of cleanups.splice(0)) c();
  await server.close();
});

interface Device {
  client: RelayClient;
  doc: Y.Doc;
  sync: NoteSync;
  text: Y.Text;
  integrityErrors: string[];
  rejected: string[];
  kp: KeyPair;
}

async function until(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = performance.now();
  while (!cond()) {
    if (performance.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 2));
  }
}

async function device(u: DeviceIdentity, noteId: string, docKey: Uint8Array): Promise<Device> {
  const kp = u.device;
  const client = connectAs(u);
  await client.connect();
  const doc = new Y.Doc();
  const integrityErrors: string[] = [];
  const rejected: string[] = [];
  const sync = new NoteSync(client, doc, {
    noteId,
    snapshotId: "snap-0001",
    docKey,
    signer: kp,
    onIntegrityError: (r) => integrityErrors.push(r),
    onRejected: (c) => rejected.push(c),
  });
  await sync.start();
  cleanups.push(() => {
    sync.destroy();
    client.disconnect();
  });
  return { client, doc, sync, text: doc.getText("t"), integrityErrors, rejected, kp };
}

/** Owner A creates a note and shares its key with B's account through a sealed box. */
async function sharedNote(): Promise<{ a: Device; b: Device; noteId: string; docKey: Uint8Array }> {
  const noteId = randomId();
  const [aUser, bUser] = [await newUser(), await newUser()];
  const docKey = generateDocKey();

  const owner = connectAs(aUser);
  await owner.connect();
  await owner.request({ t: "create", noteId, wrappedKey: toBase64(wrapDocKey(docKey, aUser.keys.identityBox.publicKey)) });
  const forB = wrapDocKey(docKey, bUser.keys.identityBox.publicKey);
  await owner.request({ t: "grant", noteId, member: bUser.accountId, role: "editor", wrappedKey: toBase64(forB) });
  owner.disconnect();

  const keyForB = unwrapDocKey(forB, bUser.keys.identityBox);
  const a = await device(aUser, noteId, docKey);
  const b = await device(bUser, noteId, keyForB);
  return { a, b, noteId, docKey };
}

async function reconnect(d: Device): Promise<void> {
  await d.client.connect();
}

async function goOffline(d: Device): Promise<void> {
  d.client.disconnect();
  await until(() => !d.client.online);
}

describe("realtime encrypted sync", () => {
  it("keeps two devices in sync with p95 latency under 1 second (local relay)", async () => {
    const { a, b } = await sharedNote();
    const latencies: number[] = [];
    for (let i = 0; i < 200; i++) {
      const writer = i % 2 === 0 ? a : b;
      const reader = i % 2 === 0 ? b : a;
      const t0 = performance.now();
      writer.text.insert(writer.text.length, `${i % 10}`);
      const expected = writer.text.toString();
      await until(() => reader.text.toString() === expected);
      latencies.push(performance.now() - t0);
    }
    latencies.sort((x, y) => x - y);
    const p50 = latencies[Math.floor(latencies.length * 0.5)]!;
    const p95 = latencies[Math.floor(latencies.length * 0.95)]!;
    console.log(`[latency] 200 edits over local relay: p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms`);
    expect(p95).toBeLessThan(1000);
    expect(a.text.toString()).toBe(b.text.toString());
  });

  it("merges offline edits from both sides without losing anyone's text", async () => {
    const { a, b } = await sharedNote();
    a.text.insert(0, "chung ");
    await until(() => b.text.toString() === "chung ");

    await goOffline(a);
    await goOffline(b);
    a.text.insert(a.text.length, "của-A");
    b.text.insert(0, "của-B ");
    expect(a.sync.pendingCount).toBeGreaterThan(0);

    await reconnect(a);
    await reconnect(b);
    await until(() => a.text.toString() === b.text.toString() && a.sync.pendingCount === 0 && b.sync.pendingCount === 0);
    expect(a.text.toString()).toContain("của-A");
    expect(a.text.toString()).toContain("của-B");
  });

  it("converges for random concurrent offline edits in any order (property)", async () => {
    type Op = { who: 0 | 1; kind: "ins" | "del"; pos: number; text: string };
    const opArb = fc.record({
      who: fc.constantFrom(0 as const, 1 as const),
      kind: fc.constantFrom("ins" as const, "del" as const),
      pos: fc.nat({ max: 50 }),
      text: fc.string({ minLength: 1, maxLength: 4 }),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { maxLength: 30 }), fc.boolean(), async (ops: Op[], aFirst) => {
        const { a, b } = await sharedNote();
        await goOffline(a);
        await goOffline(b);
        for (const op of ops) {
          const t = (op.who === 0 ? a : b).text;
          if (op.kind === "ins") t.insert(Math.min(op.pos, t.length), op.text);
          else if (t.length > 0) t.delete(Math.min(op.pos, t.length - 1), 1);
        }
        const [first, second] = aFirst ? [a, b] : [b, a];
        await reconnect(first);
        await until(() => first.sync.pendingCount === 0);
        await reconnect(second);
        await until(
          () =>
            a.sync.pendingCount === 0 && b.sync.pendingCount === 0 && a.text.toString() === b.text.toString(),
        );
        expect(a.text.toString()).toBe(b.text.toString());
      }),
      { seed: 20261219, numRuns: 25 },
    );
  });

  it("drops genuine-key updates that a malicious relay moved or modified", async () => {
    const { a, b, noteId, docKey } = await sharedNote();
    a.text.insert(0, "an toàn");
    const before = a.text.toString();

    /** A real Yjs update with visible content, sealed by a real member with the real key. */
    const sealedText = (text: string, forNote: string, clock: number) => {
      const src = new Y.Doc();
      src.getText("t").insert(0, text);
      return toWire(sealUpdate(Y.encodeStateAsUpdate(src), { noteId: forNote, snapshotId: "snap-0001", clock }, docKey, b.kp));
    };

    // 1. Ciphertext from another note (same key — e.g. a key reused by mistake), delivered as-is.
    const fromOther = sealedText("XÂM-NHẬP-1", "other-note-123", 1);
    a.sync.applyRemote(9001, fromOther);
    // 2. Same ciphertext with the note id rewritten to ours: AAD and signature no longer match.
    a.sync.applyRemote(9002, { ...fromOther, noteId });
    // 3. Genuine update for this note with one ciphertext byte flipped.
    const genuine = sealedText("XÂM-NHẬP-3", noteId, 2);
    const flipped = genuine.ct.startsWith("A") ? `B${genuine.ct.slice(1)}` : `A${genuine.ct.slice(1)}`;
    a.sync.applyRemote(9003, { ...genuine, ct: flipped });

    expect(a.integrityErrors).toHaveLength(3);
    expect(a.text.toString()).toBe(before);
    expect(a.text.toString()).not.toContain("XÂM-NHẬP");

    // Positive control: the untouched genuine update is accepted, so the checks above are real.
    a.sync.applyRemote(9004, genuine);
    expect(a.text.toString()).toContain("XÂM-NHẬP-3");
  });

  it("is not blinded by a forged update carrying a huge sequence number", async () => {
    const { a, b } = await sharedNote();
    const forged = toWire(
      sealUpdate(new Uint8Array([1]), { noteId: "note-forged-1", snapshotId: "snap-0001", clock: 1 }, generateDocKey(), b.kp),
    );
    a.sync.applyRemote(Number.MAX_SAFE_INTEGER, forged);
    b.text.insert(0, "vẫn đến được");
    await until(() => a.text.toString() === "vẫn đến được");
  });

  it("converges when both devices type at the same time while online", async () => {
    const { a, b } = await sharedNote();
    for (let i = 0; i < 50; i++) {
      a.text.insert(0, "a");
      b.text.insert(b.text.length, "b");
      if (i % 10 === 0) await new Promise((r) => setTimeout(r, 0));
    }
    await until(
      () => a.text.toString() === b.text.toString() && a.sync.pendingCount === 0 && b.sync.pendingCount === 0,
    );
    expect(a.text.toString().replace(/[^a]/g, "")).toHaveLength(50);
    expect(a.text.toString().replace(/[^b]/g, "")).toHaveLength(50);
  });

  it("splits a large offline backlog into messages that fit and syncs all of it", async () => {
    const { a, b } = await sharedNote();
    await goOffline(a);
    const chunk = "x".repeat(50 * 1024);
    for (let i = 0; i < 20; i++) a.text.insert(a.text.length, chunk); // ~1 MiB queued
    await reconnect(a);
    await until(() => a.sync.pendingCount === 0 && b.text.length === a.text.length, 15_000);
    expect(b.text.toString()).toBe(a.text.toString());
    expect(a.rejected).toEqual([]);
  });

  it("retries a request that timed out on a live connection instead of going quiet", async () => {
    // Fake relay: completes the handshake, ignores the first subscribe, answers later ones.
    const { WebSocketServer } = await import("ws");
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => wss.once("listening", r));
    cleanups.push(() => wss.close());
    const seen: string[] = [];
    wss.on("connection", (ws) => {
      let subscribes = 0;
      ws.on("message", (raw) => {
        const m = JSON.parse(String(raw));
        seen.push(m.t);
        if (m.t === "hello") ws.send(JSON.stringify({ t: "challenge", nonce: toBase64(new Uint8Array(32)) }));
        else if (m.t === "auth") ws.send(JSON.stringify({ t: "ready", accountId: "00000000-0000-4000-8000-000000000000" }));
        else if (m.t === "subscribe" && ++subscribes > 1) {
          ws.send(
            JSON.stringify({ t: "subscribed", id: m.id, noteId: m.noteId, role: "editor", wrappedKey: "AAAA", updates: [], lastClock: 0 }),
          );
        } else if (m.t === "update") ws.send(JSON.stringify({ t: "ack", id: m.id, seq: 1 }));
      });
    });
    const port = (wss.address() as { port: number }).port;
    const kp = generateSigningKeyPair();
    const client = new RelayClient(`ws://127.0.0.1:${port}`, kp, { requestTimeoutMs: 100 });
    await client.connect();
    const doc = new Y.Doc();
    const sync = new NoteSync(client, doc, {
      noteId: randomId(),
      snapshotId: "snap-0001",
      docKey: generateDocKey(),
      signer: kp,
      retryDelayMs: 50,
    });
    cleanups.push(() => {
      sync.destroy();
      client.disconnect();
    });
    void sync.start();
    doc.getText("t").insert(0, "chờ gửi");
    await until(() => seen.includes("update") && sync.pendingCount === 0, 5000);
    expect(seen.filter((t) => t === "subscribe").length).toBeGreaterThanOrEqual(2);
  });

  it("reports (and keeps) a single update too large to send instead of stalling silently", async () => {
    const { a, b } = await sharedNote();
    await goOffline(a);
    a.text.insert(0, "y".repeat(700 * 1024)); // one Yjs update above the per-message limit
    await reconnect(a);
    await until(() => a.rejected.includes("too_large"));
    expect(a.sync.pendingCount).toBe(1);
    expect(b.text.length).toBe(0);
  });
});

describe("a new device of the same account", () => {
  it("logs in with the password, finds every note, opens its key and gets the content", async () => {
    const email = `newdev${++n}@test.local`;
    const first = await api.register(email, PASSWORD, "Máy Windows");
    const notes = [randomId(), randomId()];
    const writers: Device[] = [];
    for (const noteId of notes) {
      const docKey = generateDocKey();
      const c = connectAs(first);
      await c.connect();
      await c.request({ t: "create", noteId, wrappedKey: toBase64(wrapDocKey(docKey, first.keys.identityBox.publicKey)) });
      c.disconnect();
      const w = await device(first, noteId, docKey);
      w.text.insert(0, `nội dung ${noteId}`);
      await until(() => w.sync.pendingCount === 0);
      writers.push(w);
    }

    const phone = await api.login(email, PASSWORD, "Điện thoại");
    const c = connectAs(phone);
    await c.connect();
    cleanups.push(() => c.disconnect());
    const reply = await c.request({ t: "list" });
    if (reply.t !== "notes") throw new Error("expected notes");
    expect(reply.notes.map((x) => x.noteId)).toEqual(notes);
    for (const summary of reply.notes) {
      const docKey = unwrapDocKey(fromBase64(summary.wrappedKey), phone.keys.identityBox);
      const d = await device(phone, summary.noteId, docKey);
      await until(() => d.text.toString() === `nội dung ${summary.noteId}`);
      expect(d.integrityErrors).toEqual([]);
    }
  });
});

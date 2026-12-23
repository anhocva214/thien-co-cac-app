import { afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import * as fc from "fast-check";
import { connect as tcpConnect, createServer, type AddressInfo, type Socket } from "node:net";
import sodium from "libsodium-wrappers";
import * as Y from "yjs";
import { deriveNoteSecrets, initCrypto } from "@ghichu/crypto";
import { LocalStore, type AppendedBlob, type Bytes, type LoadedBlobs, type StoreBackend, type UpdateFeed } from "@ghichu/local-store";
import { LocalDoc } from "@ghichu/local-store/doc";
import { Notebook } from "@ghichu/local-store/notebook";
import { NOTES_INDEX_DOC, TRASH_MS, addNote, getNote, listNotes, listTrash, noteText, removeNote, setPinned, trashNote } from "@ghichu/local-store/notes";
import { NoteSync, RelayClient, RelayError } from "@ghichu/sync-client";
import { AccountClient, type DeviceIdentity } from "@ghichu/account-client";
import { startTestServer, type TestServer } from "@ghichu/relay/testing";
import { SyncEngine, hasUndecided, readOwner, writeOwner, type EngineOptions } from "../src/index.ts";

const PASSWORD = "mật khẩu thử nghiệm";
const TIMING = { retryMs: 30, retryMaxMs: 100, persistMs: 20, removalMs: 150, metaMs: 100 };
let server: TestServer;
let api: AccountClient;
let n = 0;
const cleanups: (() => unknown)[] = [];
const newEmail = () => `engine${++n}-${Date.now()}@test.local`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  await initCrypto();
  await sodium.ready;
});
beforeEach(async () => {
  server = await startTestServer(inject("pgUrl"));
  api = new AccountClient(server.url);
});
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await server.close();
});

async function until(cond: () => boolean, what = "condition", timeoutMs = 8000): Promise<void> {
  const start = performance.now();
  while (!cond()) {
    if (performance.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(3);
  }
}

/** Same storage rules as the Rust store, with events delivered later as Tauri does. */
class Backend implements StoreBackend, UpdateFeed {
  key = sodium.randombytes_buf(32);
  nextId = 1;
  updates: { id: number; docId: string; blob: Bytes }[] = [];
  snapshots = new Map<string, { blob: Bytes; uptoId: number }>();
  keyCheck: Bytes | null = null;
  /** How long reading a document takes. */
  loadMs = 0;
  private listeners = new Set<(e: AppendedBlob) => void>();
  async localKey() {
    return this.key;
  }
  async append(docId: string, blob: Bytes) {
    const id = this.nextId++;
    this.updates.push({ id, docId, blob: blob.slice() });
    const e = { docId, id, blob: blob.slice() };
    setTimeout(() => this.listeners.forEach((l) => l(e)), 0);
    return id;
  }
  async load(docId: string): Promise<LoadedBlobs> {
    if (this.loadMs > 0) await sleep(this.loadMs);
    return {
      snapshot: this.snapshots.get(docId)?.blob ?? null,
      updates: this.updates.filter((u) => u.docId === docId).map((u) => ({ id: u.id, blob: u.blob })),
    };
  }
  async compact(docId: string, blob: Bytes, uptoId: number) {
    this.snapshots.set(docId, { blob: blob.slice(), uptoId });
    this.updates = this.updates.filter((u) => !(u.docId === docId && u.id <= uptoId));
  }
  async purge(docId: string) {
    this.snapshots.delete(docId);
    this.updates = this.updates.filter((u) => u.docId !== docId);
  }
  has(docId: string) {
    return this.snapshots.has(docId) || this.updates.some((u) => u.docId === docId);
  }
  async keyCheckGet() {
    return this.keyCheck;
  }
  async keyCheckSet(blob: Bytes) {
    this.keyCheck = blob.slice();
  }
  async subscribe(listener: (e: AppendedBlob) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** One machine: its database, a window (Notebook) and, once signed in, the engine. */
class Machine {
  backend = new Backend();
  store!: LocalStore;
  window!: Notebook;
  engine: SyncEngine | null = null;
  time = Date.now();

  static async create(): Promise<Machine> {
    const m = new Machine();
    m.store = await LocalStore.open(m.backend);
    m.window = await Notebook.open(m.store, m.backend, { doc: { flushMs: 5 }, metaDelayMs: 5, now: () => m.time });
    cleanups.push(() => m.engine?.stop());
    return m;
  }
  async signIn(who: DeviceIdentity, more: Partial<EngineOptions> = {}) {
    this.engine = await SyncEngine.start({
      store: this.store,
      feed: this.backend,
      url: server.syncUrl,
      identity: who,
      ...more,
      timing: { ...TIMING, ...more.timing },
    });
  }
  async stop() {
    await this.engine?.stop();
    this.engine = null;
  }
  get index() {
    return this.window.index.doc;
  }
  titles() {
    return listNotes(this.index).map((e) => e.title).sort();
  }
  async write(id: string, text: string, at: "start" | "end" = "end") {
    if (!getNote(this.index, id)) addNote(this.index, id, Date.now());
    const d = await this.window.openNote(id, () => {});
    const f = d.doc.getXmlFragment("default");
    const p = new Y.XmlElement("paragraph");
    p.insert(0, [new Y.XmlText(text)]);
    f.insert(at === "start" ? 0 : f.length, [p]);
    this.window.leave(d);
    await this.window.flushAll();
    await until(() => this.window.openCount === 0, "note closed");
  }
  /** What a window opening the note now would show. */
  async read(id: string): Promise<string> {
    const d = await LocalDoc.open(this.store, this.backend, id);
    const text = noteText(d.doc);
    await d.close();
    return text;
  }
  synced() {
    return this.engine?.status.state === "synced";
  }
}

async function untilText(m: Machine, id: string, want: string | RegExp, timeoutMs = 8000) {
  const start = performance.now();
  for (;;) {
    const got = await m.read(id);
    if (typeof want === "string" ? got === want : want.test(got)) return;
    if (performance.now() - start > timeoutMs) throw new Error(`"${got}" never became ${want}`);
    await sleep(5);
  }
}

async function two(): Promise<{ a: Machine; b: Machine; ua: DeviceIdentity; ub: DeviceIdentity; email: string }> {
  const email = newEmail();
  const ua = await api.register(email, PASSWORD, "a");
  const ub = await api.login(email, PASSWORD, "b");
  return { a: await Machine.create(), b: await Machine.create(), ua, ub, email };
}

const note = (i: number) => `note${String(i).padStart(16, "0")}`;
const updates = async () => Number((await server.db.query<{ n: string }>("SELECT count(*) AS n FROM note_updates")).rows[0]!.n);

describe("a new device", () => {
  it("gets every note written before the account existed, with pins and trash", async () => {
    const { a, b, ua, ub } = await two();
    for (let i = 0; i < 30; i++) await a.write(note(i), `ghi chú ${i}`);
    setPinned(a.index, note(3), true);
    trashNote(a.index, note(4), Date.now());
    await a.window.flushAll();
    await a.signIn(ua);
    await until(() => a.synced(), "a synced");
    await b.signIn(ub);
    await until(() => b.synced() && listNotes(b.index).length === 29, "b has the list");
    for (let i = 0; i < 30; i++) expect(await b.read(note(i))).toBe(`ghi chú ${i}`);
    expect(getNote(b.index, note(3))?.pinned).toBe(true);
    expect(listTrash(b.index).map((e) => e.id)).toEqual([note(4)]);
  });

  it("adds its own notes to the account's", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "của máy a");
    await b.write(note(2), "của máy b");
    await a.signIn(ua);
    await b.signIn(ub);
    await until(() => a.titles().length === 2 && b.titles().length === 2, "both lists");
    expect(a.titles()).toEqual(["của máy a", "của máy b"]);
    await untilText(a, note(2), "của máy b");
    await untilText(b, note(1), "của máy a");
  });

  it("leaves nothing readable on the server, not even local note ids", async () => {
    const { a, ua } = await two();
    await a.write(note(1), "bí mật tuyệt đối");
    await a.signIn(ua);
    await until(() => a.synced());
    const dump = await server.dumpAll();
    for (const secret of ["bí mật", Buffer.from("bí mật").toString("hex"), note(1), NOTES_INDEX_DOC]) expect(dump).not.toContain(secret);
  });
});

describe("two devices online", () => {
  it("see each other's typing in their windows, 95% under a second", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "đầu");
    const timing = { persistMs: 1000 }; // as in the app: saving a position also stores edits
    await a.signIn(ua, { timing });
    await b.signIn(ub, { timing });
    await until(() => b.titles().length === 1 && a.synced() && b.synced());
    const [da, db] = [await a.window.openNote(note(1), () => {}), await b.window.openNote(note(1), () => {})];
    await until(() => noteText(db.doc) === "đầu");
    const ms: number[] = [];
    for (let i = 0; i < 60; i++) {
      const [from, to] = i % 2 ? [da, db] : [db, da];
      const t0 = performance.now();
      const p = new Y.XmlElement("paragraph");
      p.insert(0, [new Y.XmlText(`dòng ${i}`)]);
      from.doc.getXmlFragment("default").push([p]);
      await until(() => noteText(to.doc).endsWith(`dòng ${i}`), `line ${i}`);
      ms.push(performance.now() - t0);
    }
    ms.sort((x, y) => x - y);
    expect(ms[Math.floor(ms.length * 0.95)]).toBeLessThan(1000);
    // Received edits are stored at once, not after LocalDoc's 300 ms of gathering (a timer,
    // which a hidden window may hold back for a minute).
    expect(ms[0]).toBeLessThan(250);
    expect(noteText(da.doc)).toBe(noteText(db.doc));
  });

  it("list a note made on one of them at once on the other", async () => {
    const { a, b, ua, ub } = await two();
    await a.signIn(ua);
    await b.signIn(ub);
    await until(() => a.synced() && b.synced());
    await a.write(note(1), "mới tinh #việc");
    await until(() => getNote(b.index, note(1))?.title === "mới tinh #việc");
    await untilText(b, note(1), "mới tinh #việc");
    expect(getNote(b.index, note(1))?.tags).toEqual(["việc"]);
  });
});

describe("the list entry of a note", () => {
  it("is corrected from the text when another device's edit leaves it wrong", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "dòng đầu");
    await a.signIn(ua);
    await b.signIn(ub);
    await until(() => b.titles().length === 1 && a.synced() && b.synced());
    // B's text changes but its entry does not, as when the entries of two offline edits collide.
    const d = await LocalDoc.open(b.store, b.backend, note(1));
    d.doc.getXmlFragment("default").delete(0, 1);
    const p = new Y.XmlElement("paragraph");
    p.insert(0, [new Y.XmlText("dòng đầu mới")]);
    d.doc.getXmlFragment("default").insert(0, [p]);
    await d.close();
    await until(() => a.titles()[0] === "dòng đầu mới" && b.titles()[0] === "dòng đầu mới", "title corrected on both");
  });
});

describe("offline", () => {
  it("keeps both sides' edits, across an app restart, and gives both the same title", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "gốc");
    await a.signIn(ua);
    await b.signIn(ub);
    await until(() => b.titles().length === 1 && a.synced() && b.synced());
    await untilText(b, note(1), "gốc");
    await sleep(60); // positions saved
    await a.stop();
    await b.stop();
    await a.write(note(1), "đầu dòng từ a", "start");
    await b.write(note(1), "đầu dòng từ b", "start");
    await b.write(note(2), "tạo khi mất mạng");
    await a.signIn(ua);
    await b.signIn(ub);
    await untilText(a, note(1), /(?=.*từ a)(?=[^]*từ b)[^]*gốc$|(?=[^]*từ a)(?=[^]*từ b)[^]*gốc$/);
    await until(() => a.synced() && b.synced() && getNote(a.index, note(2)) !== null);
    expect(await a.read(note(1))).toBe(await b.read(note(1)));
    await untilText(a, note(2), "tạo khi mất mạng");
    const first = (await a.read(note(1))).split("\n")[0];
    await until(() => getNote(a.index, note(1))?.title === first && getNote(b.index, note(1))?.title === first, "same title");
  });

  it("sends and fetches nothing again when nothing changed", async () => {
    const { a, ua } = await two();
    for (let i = 0; i < 5; i++) await a.write(note(i), `ghi chú ${i}`);
    const d = await a.window.openNote(note(1), () => {});
    (d.doc.getXmlFragment("default").get(0) as Y.XmlElement).delete(0, 1); // a deletion, too
    a.window.leave(d);
    await a.write(note(1), "viết lại");
    await a.signIn(ua);
    await until(() => a.synced());
    await sleep(100);
    const before = await updates();
    await a.stop();
    const stored = a.backend.nextId;
    await a.signIn(ua);
    await until(() => a.synced());
    await sleep(150);
    const fetched = a.backend.nextId - stored;
    expect(await updates()).toBe(before);
    expect(fetched).toBe(0); // nothing came down to be stored, and no position changed
  });

  it("comes back by itself after the server restarts, with nothing lost", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "trước");
    await a.signIn(ua);
    await b.signIn(ub);
    await until(() => a.synced() && b.synced() && b.titles().length === 1);
    const { schema, opaqueServerSetup, port } = server;
    await server.close();
    await until(() => a.engine!.status.state === "offline" && b.engine!.status.state === "offline", "offline");
    await a.write(note(1), "trong lúc máy chủ tắt");
    // The same data on a new port, behind a forwarder on the old one: clients know one address.
    server = await startTestServer(inject("pgUrl"), { restartOf: { schema, opaqueServerSetup } });
    const forward = createServer((s) => {
      const up = tcpConnect(server.port, "127.0.0.1");
      s.pipe(up).pipe(s);
      s.on("error", () => up.destroy());
      up.on("error", () => s.destroy());
    });
    await new Promise<void>((r) => forward.listen(port, "127.0.0.1", r));
    cleanups.push(() => forward.close());
    await until(() => a.synced() && b.synced(), "synced again");
    await untilText(b, note(1), "trước\ntrong lúc máy chủ tắt");
  });

  it("notices a link that died without a word and connects again", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "một");
    const open: { s: Socket; frozen: boolean }[] = [];
    const proxy = createServer((s) => {
      const up = tcpConnect(server.port, "127.0.0.1");
      const link = { s, frozen: false };
      open.push(link);
      s.on("data", (d) => void (link.frozen || up.write(d)));
      up.on("data", (d) => void (link.frozen || s.write(d)));
      s.on("error", () => up.destroy());
      s.on("close", () => up.destroy());
      up.on("error", () => {});
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    cleanups.push(() => (open.forEach((l) => l.s.destroy()), proxy.close()));
    const url = `ws://127.0.0.1:${(proxy.address() as AddressInfo).port}/v1/sync`;
    await a.signIn(ua, { url, timing: { heartbeatMs: 100, heartbeatTimeoutMs: 100 } });
    await b.signIn(ub);
    await until(() => a.synced() && b.synced() && b.titles().length === 1);
    open.forEach((l) => (l.frozen = true));
    await b.write(note(1), "hai");
    await untilText(a, note(1), "một\nhai");
    expect(open.length).toBeGreaterThan(1);
  });

  it("keeps a link that is slow but alive", async () => {
    const { a, ua } = await two();
    await a.write(note(1), "một");
    let links = 0;
    const proxy = createServer((s) => {
      links++;
      const up = tcpConnect(server.port, "127.0.0.1");
      s.pipe(up);
      up.on("data", (d) => setTimeout(() => s.destroyed || s.write(d), 250));
      s.on("error", () => up.destroy()).on("close", () => up.destroy());
      up.on("error", () => s.destroy()).on("close", () => s.destroy());
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    cleanups.push(() => proxy.close());
    const url = `ws://127.0.0.1:${(proxy.address() as AddressInfo).port}/v1/sync`;
    await a.signIn(ua, { url, timing: { heartbeatMs: 100, heartbeatTimeoutMs: 100 } });
    await until(() => a.synced(), "synced");
    await sleep(1500);
    const after = links;
    await sleep(1500);
    expect(links).toBe(after);
    expect(a.synced()).toBe(true);
  });

  it("keeps a link that is busy bringing other things", async () => {
    const { a, b, ua, ub } = await two();
    for (let i = 0; i < 40; i++) await a.write(note(i), `ghi chú ${i}`);
    await a.signIn(ua);
    await until(() => a.synced(), "a synced");
    const { WebSocketServer, WebSocket: Ws } = await import("ws");
    let links = 0;
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => wss.once("listening", r));
    cleanups.push(() => void wss.close());
    wss.on("connection", (down) => {
      links++;
      const up = new Ws(server.syncUrl);
      const early: string[] = [];
      let last = Promise.resolve();
      up.on("open", () => early.splice(0).forEach((m) => up.send(m)));
      down.on("message", (m) => (up.readyState === Ws.OPEN ? up.send(m.toString()) : early.push(m.toString())));
      // One message at a time, 50 ms each: an answer waits behind up to 15 others.
      up.on("message", (m) => (last = last.then(async () => (await sleep(50), down.send(m.toString())))));
      up.on("close", () => down.close());
      down.on("close", () => up.close());
    });
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    await b.signIn(ub, { url, timing: { heartbeatMs: 100, heartbeatTimeoutMs: 250 } });
    await until(() => b.synced() && b.titles().length === 40, "b synced", 15_000);
    expect(links).toBe(1);
  });

  it("notices a dead link quickly each time someone comes back to the app", async () => {
    const { a, ua } = await two();
    await a.write(note(1), "một");
    const open: { s: Socket; frozen: boolean }[] = [];
    const proxy = createServer((s) => {
      const up = tcpConnect(server.port, "127.0.0.1");
      const link = { s, frozen: false };
      open.push(link);
      s.on("data", (d) => void (link.frozen || up.write(d)));
      up.on("data", (d) => void (link.frozen || s.write(d)));
      s.on("error", () => up.destroy()).on("close", () => up.destroy());
      up.on("error", () => {});
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    cleanups.push(() => (open.forEach((l) => l.s.destroy()), proxy.close()));
    const url = `ws://127.0.0.1:${(proxy.address() as AddressInfo).port}/v1/sync`;
    await a.signIn(ua, { url, timing: { heartbeatMs: 1e6, heartbeatTimeoutMs: 200 } });
    let took = 0;
    for (let i = 1; i <= 4; i++) {
      await until(() => a.synced() && open.length === i, `link ${i}`);
      open.forEach((l) => (l.frozen = true));
      const start = performance.now();
      a.engine!.reconnectNow();
      await until(() => open.length > i, "a new link");
      took = performance.now() - start;
    }
    expect(took).toBeLessThan(1000); // 1.6 s if the waits of the earlier times still counted
  });

  it("converges whatever the order of edits, disconnections and restarts (property)", async () => {
    const op = fc.record({ who: fc.nat(1), kind: fc.constantFrom("write", "write", "write", "restart", "off", "on"), which: fc.nat(2) });
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 4, maxLength: 14 }), async (ops) => {
        const { a, b, ua, ub } = await two();
        const machines = [a, b];
        const users = [ua, ub];
        await a.signIn(ua);
        await b.signIn(ub);
        const written: string[] = [];
        for (const [i, o] of ops.entries()) {
          const m = machines[o.who]!;
          if (o.kind === "write") {
            written.push(`<${i}>`);
            await m.write(note(o.which), `<${i}>`, i % 2 ? "start" : "end");
          } else {
            await m.stop();
            if (o.kind !== "off") await m.signIn(users[o.who]!);
          }
        }
        for (const [i, m] of machines.entries()) if (!m.engine) await m.signIn(users[i]!);
        for (const w of new Set([0, 1, 2])) {
          const want = async () => [await a.read(note(w)), await b.read(note(w))] as const;
          const start = performance.now();
          for (;;) {
            const [x, y] = await want();
            const mine = ops.flatMap((o, i) => (o.kind === "write" && o.which === w ? [`<${i}>`] : []));
            if (x === y && mine.every((t) => x.includes(t))) break;
            if (performance.now() - start > 6000) throw new Error(`note ${w}: "${x}" / "${y}"`);
            await sleep(5);
          }
        }
        await a.stop();
        await b.stop();
      }),
      { seed: 20261222, numRuns: 12, endOnFailure: true },
    );
  });
});

describe("notes that go away", () => {
  it("deleted for good on one device are deleted on the other", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "bỏ đi");
    await a.write(note(2), "giữ lại");
    await a.signIn(ua);
    await b.signIn(ub);
    await untilText(b, note(1), "bỏ đi").catch(() => {});
    await until(() => b.titles().length === 2 && b.synced());
    trashNote(a.index, note(1), Date.now());
    await until(() => listTrash(b.index).length === 1);
    a.time = Date.now() + TRASH_MS + 1000;
    expect(await a.window.purgeTrash()).toEqual([note(1)]);
    await until(() => !b.backend.has(note(1)), "deleted on b");
    expect(getNote(b.index, note(1))).toBeNull();
    expect(b.titles()).toEqual(["giữ lại"]);
    await sleep(200);
    expect(a.backend.has(note(1))).toBe(false);
  });

  it("restored on one device survive another that deletes them for good meanwhile", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "suýt mất");
    trashNote(a.index, note(1), Date.now());
    await a.window.flushAll();
    await a.signIn(ua);
    await b.signIn(ub);
    await until(() => listTrash(b.index).length === 1 && b.synced());
    await untilText(b, note(1), "suýt mất");
    await sleep(60);
    await a.stop();
    expect(b.window.restore(note(1))).toBe(true);
    a.time = Date.now() + TRASH_MS + 1000;
    expect(await a.window.purgeTrash()).toEqual([note(1)]);
    await a.window.flushAll();
    await a.signIn(ua);
    await until(() => a.titles().includes("suýt mất") && b.titles().includes("suýt mất"), "listed again");
    await untilText(a, note(1), "suýt mất"); // A had deleted it and saved a position: fetched whole again
  });

  it("taken off as empty by a device that had not seen the text come back", async () => {
    const { a, b, ua, ub } = await two();
    addNote(a.index, note(1), Date.now());
    await a.window.flushAll();
    await a.signIn(ua);
    await b.signIn(ub);
    await until(() => getNote(b.index, note(1)) !== null && b.synced());
    await b.stop();
    await a.write(note(1), "vừa gõ xong");
    removeNote(b.index, note(1)); // what leaving an empty note does
    await b.window.flushAll();
    await b.signIn(ub);
    await until(() => a.titles().includes("vừa gõ xong") && b.titles().includes("vừa gõ xong"), "listed again");
    await untilText(b, note(1), "vừa gõ xong");
  });

  it("emptied on purpose stay off every list", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "sẽ xóa trắng");
    await a.signIn(ua);
    await b.signIn(ub);
    await until(() => b.titles().length === 1 && b.synced());
    const d = await a.window.openNote(note(1), () => {});
    d.doc.getXmlFragment("default").delete(0, 1);
    a.window.leave(d);
    await until(() => b.titles().length === 0, "gone from b");
    await sleep(500);
    expect([a.titles(), b.titles()]).toEqual([[], []]);
  });
});

describe("a list that arrives before the notes", () => {
  it("does not bring back a note whose emptying is still on its way", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "sẽ xóa trắng");
    await a.signIn(ua);
    await b.signIn(ub);
    await until(() => b.titles().length === 1 && b.synced());
    await untilText(b, note(1), "sẽ xóa trắng");
    await sleep(60);
    await b.stop();
    const d = await a.window.openNote(note(1), () => {});
    d.doc.getXmlFragment("default").delete(0, 1);
    a.window.leave(d);
    await until(() => a.titles().length === 0);
    await sleep(100);
    await until(() => a.synced());
    const seen = new Set<string>();
    b.index.on("update", () => b.titles().forEach((t) => seen.add(t)));
    await b.signIn(ub, { timing: { removalMs: 0 } });
    await until(() => b.synced() && b.titles().length === 0);
    await sleep(250);
    expect([...seen, ...a.titles(), ...b.titles()]).toEqual([]);
  });
});

describe("when something is wrong", () => {
  it("text that cannot be placed yet is fetched again rather than counted as read", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "một");
    await a.signIn(ua);
    await until(() => a.synced());
    const d = await a.window.openNote(note(1), () => {});
    const [p] = d.doc.getXmlFragment("default").toArray() as Y.XmlElement[];
    (p!.get(0) as Y.XmlText).insert(3, " hai"); // builds on the first update
    a.window.leave(d);
    await sleep(100);
    await until(() => a.synced());
    // The server hands out the second update without the first, for a while.
    const { noteId } = deriveNoteSecrets(ua.keys.masterKey, note(1));
    await server.db.query("CREATE TABLE held AS SELECT * FROM note_updates WHERE note_id = $1 AND seq = 1", [noteId]);
    await server.db.query("DELETE FROM note_updates WHERE note_id = $1 AND seq = 1", [noteId]);
    await b.signIn(ub);
    await until(() => b.titles().length === 1 && b.synced());
    await sleep(150);
    expect(await b.read(note(1))).toBe("");
    await b.stop();
    await server.db.query("INSERT INTO note_updates SELECT * FROM held");
    await b.signIn(ub);
    await untilText(b, note(1), "một hai");
  });

  it("a revoked device stops at once and gets nothing more", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "trước khi thu hồi");
    await a.signIn(ua);
    await b.signIn(ub);
    await until(() => b.titles().length === 1 && b.synced());
    await api.revokeDevice(ua.sessionToken, ub.deviceId);
    await until(() => b.engine!.status.state === "ended");
    expect(b.engine!.status.ended).toBe("revoked");
    await a.write(note(1), "sau khi thu hồi");
    await sleep(400);
    expect(await b.read(note(1))).toBe("trước khi thu hồi");
    const c = await Machine.create(); // starting again does not help
    await c.signIn(ub);
    await until(() => c.engine!.status.state === "ended");
    expect(c.engine!.status.ended).toBe("signed_out");
  });

  it("a password change elsewhere signs this device out; its notes stay", async () => {
    const { a, b, ua, ub } = await two();
    await b.write(note(1), "ở lại");
    await b.signIn(ub);
    await until(() => b.synced());
    await api.changePassword(ua, "mật khẩu mới hẳn");
    await until(() => b.engine!.status.state === "ended");
    expect(b.engine!.status.ended).toBe("signed_out");
    expect(await b.read(note(1))).toBe("ở lại");
    void a;
  });

  it("a damaged note is reported, left as it is, and holds up no other", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "hỏng");
    await a.write(note(2), "lành");
    const row = a.backend.updates.find((u) => u.docId === note(1))!;
    row.blob[row.blob.length - 1]! ^= 1;
    const bytes = row.blob.slice();
    await a.signIn(ua);
    await b.signIn(ub);
    await until(() => b.titles().length === 2 && a.synced());
    expect(a.engine!.status.problems).toEqual([{ id: note(1), code: "corrupt" }]);
    await untilText(b, note(2), "lành");
    expect(a.backend.updates.find((u) => u.docId === note(1))!.blob).toEqual(bytes);
  });

  it("a note too large to send is reported and holds up no other", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "x".repeat(700 * 1024));
    await a.write(note(2), "vừa vặn");
    await a.signIn(ua);
    await b.signIn(ub);
    await untilText(b, note(2), "vừa vặn");
    await until(() => a.engine!.status.problems.length === 1);
    expect(a.engine!.status.problems).toEqual([{ id: note(1), code: "too_large" }]);
    expect(a.engine!.status.state).toBe("syncing");
  });

  it("a server restored from an older backup gets back what it lost", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "một");
    await a.signIn(ua);
    await until(() => a.synced());
    await a.write(note(1), "hai");
    await until(() => a.synced());
    await sleep(100);
    await a.stop();
    const { noteId } = deriveNoteSecrets(ua.keys.masterKey, note(1));
    await server.db.query("DELETE FROM note_updates WHERE note_id = $1", [noteId]);
    await server.db.query("UPDATE notes SET last_seq = 0 WHERE id = $1", [noteId]);
    const index = deriveNoteSecrets(ua.keys.masterKey, NOTES_INDEX_DOC).noteId;
    for (const t of ["note_updates", "note_members", "signer_clocks"]) await server.db.query(`DELETE FROM ${t} WHERE note_id = $1`, [index]);
    await server.db.query("DELETE FROM notes WHERE id = $1", [index]);
    await a.signIn(ua);
    await until(() => a.synced());
    await b.signIn(ub);
    await until(() => b.titles().length === 1);
    await untilText(b, note(1), "một\nhai");
    await b.write(note(1), "ba");
    await untilText(a, note(1), "một\nhai\nba");
  });

  it("a server restored from a backup while a big update was half way is noticed", async () => {
    const { a, b, ua, ub, email } = await two();
    await a.write(note(1), "một");
    await a.signIn(ua);
    await b.signIn(ub);
    await until(() => a.synced() && b.synced() && b.titles().length === 1);
    await untilText(b, note(1), "một");
    await a.stop();
    const { noteId, docKey } = deriveNoteSecrets(ua.keys.masterKey, note(1));
    const last = async () => Number((await server.db.query<{ n: string }>("SELECT last_seq AS n FROM notes WHERE id = $1", [noteId])).rows[0]!.n);
    const before = await last();
    // A third device sends the first piece only.
    const uc = await api.login(email, PASSWORD, "c");
    const link = new RelayClient(server.syncUrl, uc.device, { sessionToken: uc.sessionToken });
    await link.connect();
    cleanups.push(() => link.disconnect());
    const request = link.request.bind(link);
    let sent = 0;
    link.request = (m, ms) => (m.t === "update" && sent++ > 0 ? Promise.reject(new RelayError("closed")) : request(m, ms));
    const big = new Y.Doc();
    big.transact(() => {
      for (let i = 0; i < 800; i++) big.getMap("m").set(`k${i}`, "x".repeat(1000));
    });
    const sync = new NoteSync(link, big, { noteId, docKey, snapshotId: "snapshot-0", signer: uc.device, unsent: Y.encodeStateAsUpdate(big) });
    await sync.start();
    sync.destroy();
    expect(await last()).toBe(before + 1);
    await sleep(100); // B has it
    await server.db.query("DELETE FROM note_updates WHERE note_id = $1 AND seq > $2", [noteId, before]);
    await server.db.query("UPDATE notes SET last_seq = $2 WHERE id = $1", [noteId, before]);
    (b.engine as unknown as { client: RelayClient }).client.abandon();
    await until(() => !b.synced());
    await until(() => b.synced(), "b back");
    // The next update takes the number the lost piece had.
    const doc = new Y.Doc();
    link.request = request;
    const writer = new NoteSync(link, doc, { noteId, docKey, snapshotId: "snapshot-0", signer: uc.device });
    cleanups.push(() => writer.destroy());
    await writer.start();
    const line = new Y.XmlElement("paragraph");
    line.insert(0, [new Y.XmlText("hai")]);
    doc.getXmlFragment("default").push([line]);
    await until(() => writer.settled);
    await untilText(b, note(1), "một\nhai");
  });
});

describe("a note taken off the list by a device that had not seen its text", () => {
  /** A wrote in note(last) offline; B, not knowing, took it off the list as empty. */
  async function takenOff(count: number) {
    const { a, b, ua, ub } = await two();
    const last = note(count - 1);
    for (let i = 0; i < count - 1; i++) await a.write(note(i), `ghi chú ${i}`);
    addNote(a.index, last, 1); // the oldest: opened last
    await a.window.flushAll();
    await a.signIn(ua);
    await b.signIn(ub);
    await until(() => a.synced() && b.synced() && getNote(b.index, last) !== null);
    await sleep(60);
    await a.stop();
    await a.write(last, "viết lúc mất mạng");
    removeNote(b.index, last);
    await b.window.flushAll();
    await until(() => b.synced());
    await sleep(300); // B has decided too
    return { a, b, ua, last };
  }
  const both = (a: Machine, b: Machine, id: string) => getNote(a.index, id) !== null && getNote(b.index, id) !== null;

  it("comes back even when the news comes while it still waits to be opened", async () => {
    const { a, b, ua, last } = await takenOff(40);
    a.backend.loadMs = 60;
    await a.signIn(ua);
    await until(() => both(a, b, last), "back on both lists");
    await untilText(b, last, "viết lúc mất mạng");
  });

  it("comes back even when the app quits while it still waits to be opened", async () => {
    const { a, b, ua, last } = await takenOff(40);
    a.backend.loadMs = 60;
    await a.signIn(ua);
    await until(() => getNote(a.index, last) === null, "the news");
    await sleep(20);
    await a.stop();
    a.backend.loadMs = 0;
    await a.signIn(ua);
    await until(() => both(a, b, last), "back on both lists");
    await untilText(b, last, "viết lúc mất mạng");
  });

  it("comes back even when the app quits before that is decided", async () => {
    const { a, b, ua, last } = await takenOff(1);
    await a.signIn(ua, { timing: { removalMs: 60_000 } });
    await until(() => getNote(a.index, last) === null, "the news");
    await sleep(50);
    await a.stop();
    await a.signIn(ua);
    await until(() => both(a, b, last), "back on both lists");
    await untilText(b, last, "viết lúc mất mạng");
  });

  it("counts as notes on this machine while undecided", async () => {
    const { a, ua, last } = await takenOff(1);
    expect(await hasUndecided(a.store)).toBe(false);
    await a.signIn(ua, { timing: { removalMs: 60_000 } });
    await until(() => getNote(a.index, last) === null, "the news");
    await sleep(50);
    await a.stop();
    expect(await hasUndecided(a.store)).toBe(true);
    await a.signIn(ua);
    await until(() => getNote(a.index, last) !== null, "back");
    await sleep(100);
    expect(await hasUndecided(a.store)).toBe(false);
  });

  it("goes for good, text too, if it was deleted from the trash and the app quit meanwhile", async () => {
    const { a, b, ua, ub } = await two();
    await a.write(note(1), "xóa hẳn");
    trashNote(a.index, note(1), Date.now() - TRASH_MS - 1);
    await a.window.flushAll();
    await a.signIn(ua, { timing: { removalMs: 60_000 } });
    await b.signIn(ub);
    await until(() => a.synced() && b.synced() && listTrash(b.index).length === 1);
    removeNote(b.index, note(1));
    await until(() => getNote(a.index, note(1)) === null, "the news");
    await sleep(50);
    await a.stop();
    expect(a.backend.has(note(1))).toBe(true);
    await a.signIn(ua);
    await until(() => !a.backend.has(note(1)), "purged");
    expect(getNote(a.index, note(1))).toBeNull();
    await sleep(100);
    expect(await hasUndecided(a.store)).toBe(false);
  });
});

describe("changing accounts on one machine", () => {
  it("can take the notes along; the two accounts' copies stay apart", async () => {
    const m = await Machine.create();
    const first = await api.register(newEmail(), PASSWORD, "m");
    await m.write(note(1), "ghi chú cũ");
    await m.signIn(first);
    await until(() => m.synced());
    await m.stop();
    const email = newEmail();
    const second = await api.register(email, PASSWORD, "m");
    await m.signIn(second);
    await until(() => m.synced());
    expect(m.engine!.status.problems).toEqual([]);
    const other = await Machine.create();
    await other.signIn(await api.login(email, PASSWORD, "o"));
    await until(() => other.titles().length === 1);
    await untilText(other, note(1), "ghi chú cũ");
  });

  it("remembers whose notes these are", async () => {
    const m = await Machine.create();
    expect(await readOwner(m.store)).toBeNull();
    await writeOwner(m.store, { accountId: "a1", email: "ai@test.local" });
    await writeOwner(m.store, { accountId: "a2", email: "khác@test.local" });
    expect(await readOwner(m.store)).toEqual({ accountId: "a2", email: "khác@test.local" });
    expect(Buffer.concat([...m.backend.snapshots.values()].map((s) => s.blob)).includes("test.local")).toBe(false);
  });
});

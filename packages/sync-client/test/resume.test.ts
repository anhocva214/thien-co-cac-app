/** What a long-lived client needs on top of realtime sync: resuming, creating, noticing dead links. */
import { afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import * as Y from "yjs";
import { deriveNoteSecrets, generateSigningKeyPair, initCrypto, toBase64, wrapDocKey } from "@ghichu/crypto";
import { startTestServer, type TestServer } from "@ghichu/relay/testing";
import { AccountClient, type DeviceIdentity } from "@ghichu/account-client";
import { MAX_UPDATE_PLAINTEXT_BYTES } from "@ghichu/sync-protocol";
import { NoteSync, RelayClient, RelayError, type NoteSyncOptions } from "../src/index.ts";

let server: TestServer;
let api: AccountClient;
const cleanups: (() => void)[] = [];
const PASSWORD = "mật khẩu thử nghiệm";
let n = 0;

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

async function until(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = performance.now();
  while (!cond()) {
    if (performance.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 2));
  }
}

const newEmail = () => `resume${++n}-${Date.now()}@test.local`;

async function client(u: DeviceIdentity, url = server.syncUrl, requestTimeoutMs?: number): Promise<RelayClient> {
  const c = new RelayClient(url, u.device, { sessionToken: u.sessionToken, requestTimeoutMs });
  await c.connect();
  cleanups.push(() => c.disconnect());
  return c;
}

function note(u: DeviceIdentity, c: RelayClient, doc: Y.Doc, more: Partial<NoteSyncOptions> = {}, localId = "note-1") {
  const { noteId, docKey } = deriveNoteSecrets(u.keys.masterKey, localId);
  const rejected: string[] = [];
  const s = new NoteSync(c, doc, {
    noteId,
    docKey,
    snapshotId: "snap-0001",
    signer: u.device,
    wrappedKey: toBase64(wrapDocKey(docKey, u.keys.identityBox.publicKey)),
    onRejected: (code) => rejected.push(code),
    ...more,
  });
  cleanups.push(() => s.destroy());
  return Object.assign(s, { rejected });
}

const updateCount = async () => Number((await server.db.query<{ n: string }>("SELECT count(*) AS n FROM note_updates")).rows[0]!.n);

describe("a note the server does not have yet", () => {
  it("is created with everything written before, by whichever device comes first", async () => {
    const email = newEmail();
    const a = await api.register(email, PASSWORD, "a");
    const b = await api.login(email, PASSWORD, "b");
    const [docA, docB] = [new Y.Doc(), new Y.Doc()];
    docA.getText("t").insert(0, "viết trước khi có máy chủ");
    docB.getText("t").insert(0, "máy kia cũng viết ");
    const [sa, sb] = [note(a, await client(a), docA), note(b, await client(b), docB)];
    await Promise.all([sa.start(), sb.start()]);
    await until(() => sa.settled && sb.settled && docA.getText("t").length > 30);
    expect(docA.getText("t").toString()).toBe(docB.getText("t").toString());
    expect(docA.getText("t").toString()).toContain("viết trước khi có máy chủ");
    expect(docA.getText("t").toString()).toContain("máy kia cũng viết");
    expect([...sa.rejected, ...sb.rejected]).toEqual([]);
  });

  it("sends nothing for an empty note", async () => {
    const a = await api.register(newEmail(), PASSWORD, "a");
    const s = note(a, await client(a), new Y.Doc());
    await s.start();
    await until(() => s.settled);
    expect(await updateCount()).toBe(0);
  });
});

describe("starting again from a saved position", () => {
  it("fetches only what is newer and sends only what the server lacks", async () => {
    const a = await api.register(newEmail(), PASSWORD, "a");
    const c1 = await client(a);
    const doc = new Y.Doc();
    const s1 = note(a, c1, doc);
    await s1.start();
    doc.getText("t").insert(0, "đã gửi");
    await until(() => s1.settled && s1.seq === 1); // its own update counts as seen
    s1.destroy();
    c1.disconnect();

    const saved = Y.encodeStateVector(doc);
    doc.getText("t").insert(6, ", chưa gửi");
    const c2 = await client(a);
    const got: number[] = [];
    const s2 = note(a, c2, doc, { sinceSeq: 1, unsent: Y.encodeStateAsUpdate(doc, saved) });
    const applied = s2.applyRemote.bind(s2);
    s2.applyRemote = (seq, w) => (got.push(seq), applied(seq, w));
    await s2.start();
    await until(() => s2.settled && s2.seq === 2);
    expect(got).toEqual([]);
    expect(await updateCount()).toBe(2);

    const fresh = new Y.Doc();
    const s3 = note(a, await client(a), fresh);
    await s3.start();
    expect(fresh.getText("t").toString()).toBe("đã gửi, chưa gửi");
  });

  it("does not count its own update as the last one seen when another device's came between", async () => {
    const email = newEmail();
    const a = await api.register(email, PASSWORD, "a");
    const b = await api.login(email, PASSWORD, "b");
    const docB = new Y.Doc();
    const sb = note(b, await client(b), docB);
    await sb.start();
    docB.getText("t").insert(0, "của b");
    await until(() => sb.settled);
    // A's position is 0 and it never receives seq 1 (its handler drops it): seq 2, its own,
    // must not move the position past it.
    const docA = new Y.Doc();
    const ca = await client(a);
    const sa = note(a, ca, docA);
    sa.applyRemote = () => {};
    await sa.start();
    docA.getText("t").insert(0, "của a");
    await until(() => sa.settled);
    expect(sa.seq).toBe(0);
  });

  it("sends the whole note again when asked to (the server lost it)", async () => {
    const a = await api.register(newEmail(), PASSWORD, "a");
    const doc = new Y.Doc();
    const s = note(a, await client(a), doc);
    await s.start();
    doc.getText("t").insert(0, "một");
    await until(() => s.settled);
    await server.db.query("DELETE FROM note_updates");
    await server.db.query("UPDATE notes SET last_seq = 0");
    s.resyncAll();
    await until(() => s.settled);
    const fresh = new Y.Doc();
    await note(a, await client(a), fresh).start();
    expect(fresh.getText("t").toString()).toBe("một");
    expect(s.seq).toBe(1);
  });
});

/** A link that brings the server's messages late, in order: `delay` says by how much. */
async function slowLink(delay: (m: { t: string }) => number): Promise<string> {
  const { WebSocketServer, WebSocket: Ws } = await import("ws");
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  wss.on("connection", (down) => {
    const up = new Ws(server.syncUrl);
    const early: string[] = [];
    let last = Promise.resolve();
    up.on("open", () => early.splice(0).forEach((m) => up.send(m)));
    down.on("message", (m) => (up.readyState === Ws.OPEN ? up.send(m.toString()) : early.push(m.toString())));
    up.on("message", (m) => {
      const text = m.toString();
      const ms = delay(JSON.parse(text) as { t: string });
      last = last.then(() => new Promise((r) => setTimeout(() => (down.send(text), r()), ms)));
    });
    up.on("close", () => down.close());
    down.on("close", () => up.close());
  });
  cleanups.push(() => wss.close());
  return `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;
}

describe("a slow link", () => {
  it("does not lose what an answer that came too late had brought", async () => {
    const email = newEmail();
    const a = await api.register(email, PASSWORD, "a");
    const b = await api.login(email, PASSWORD, "b");
    const third = await api.login(email, PASSWORD, "c");
    const docA = new Y.Doc();
    const sa = note(a, await client(a), docA);
    await sa.start();
    docA.getMap("m").set("một", 1);
    await until(() => sa.settled);

    let first = true;
    const url = await slowLink((m) => (m.t === "subscribed" && first ? ((first = false), 200) : 0));
    const docB = new Y.Doc();
    const sb = note(b, await client(b, url, 100), docB, { retryDelayMs: 400 });
    void sb.start();
    await new Promise((r) => setTimeout(r, 260)); // the answer came at 200 ms; B gave up at 100
    // The server counts B as following the note: this reaches it before it asks again.
    const docC = new Y.Doc();
    const sc = note(third, await client(third), docC);
    await sc.start();
    docC.getMap("m").set("hai", 2);
    await until(() => sb.settled && docB.getMap("m").get("hai") === 2);
    expect(docB.getMap("m").toJSON()).toEqual({ một: 1, hai: 2 });
    expect(sb.seq).toBe(2);
  });

  it("does not lose what comes between the answer and its being taken in", async () => {
    const email = newEmail();
    const a = await api.register(email, PASSWORD, "a");
    const b = await api.login(email, PASSWORD, "b");
    const [docA, docB] = [new Y.Doc(), new Y.Doc()];
    const sa = note(a, await client(a), docA);
    await sa.start();
    docA.getMap("m").set("một", 1);
    await until(() => sa.settled);
    const cb = await client(b);
    const request = cb.request.bind(cb);
    cb.request = async (m, ms) => {
      const reply = await request(m, ms);
      if (m.t !== "subscribe") return reply;
      docA.getMap("m").set("hai", 2);
      await until(() => sa.settled);
      await new Promise((r) => setTimeout(r, 50)); // it has reached B too
      return reply;
    };
    const sb = note(b, cb, docB);
    await sb.start();
    expect(docB.getMap("m").toJSON()).toEqual({ một: 1, hai: 2 });
    expect(sb.seq).toBe(2);
  });

  it("waits longer each time, so what takes long to come does come", async () => {
    const a = await api.register(newEmail(), PASSWORD, "a");
    const doc = new Y.Doc();
    const s0 = note(a, await client(a), doc);
    await s0.start();
    doc.getText("t").insert(0, "dài");
    await until(() => s0.settled);
    const url = await slowLink((m) => (m.t === "subscribed" || m.t === "ack" ? 250 : 0));
    const fresh = new Y.Doc();
    const s = note(a, await client(a, url, 100), fresh, { retryDelayMs: 20 });
    await s.start();
    await until(() => s.settled && fresh.getText("t").toString() === "dài");
    fresh.getText("t").insert(3, " thêm");
    await until(() => s.settled);
    expect(doc.getText("t").toString()).toBe("dài thêm");
  });
});

describe("a document bigger than one message", () => {
  /** About `kb` of text in many short lines. */
  function long(doc: Y.Doc, kb: number, word: string) {
    const x = doc.getXmlFragment("x");
    doc.transact(() => {
      for (let i = 0; i < kb; i++) {
        const [li, p] = [new Y.XmlElement("listItem"), new Y.XmlElement("paragraph")];
        p.insert(0, [new Y.XmlText(`${i} `.padEnd(1000, `${word} `))]);
        li.insert(0, [p]);
        x.push([li]);
      }
    });
  }
  const piecesOf = (doc: Y.Doc) => Math.ceil(Y.encodeStateAsUpdate(doc).length / MAX_UPDATE_PLAINTEXT_BYTES);
  const lines = (doc: Y.Doc) => doc.getXmlFragment("x").length;
  /** Lets `count` updates through to the server, then the link breaks. */
  function cutAfter(c: RelayClient, count: number) {
    const request = c.request.bind(c);
    let sent = 0;
    c.request = async (m, ms) => {
      if (m.t === "update" && sent++ >= count) {
        c.abandon();
        throw new RelayError("closed");
      }
      return request(m, ms);
    };
  }

  it("shows nothing of it until all is there, and goes on where the link broke", async () => {
    const email = newEmail();
    const a = await api.register(email, PASSWORD, "a");
    const b = await api.login(email, PASSWORD, "b");
    const other = await api.login(email, PASSWORD, "c");
    const [docA, docB, docC] = [new Y.Doc(), new Y.Doc(), new Y.Doc()];
    const sb = note(b, await client(b), docB);
    await sb.start(); // the server does not have the note yet: created empty
    const sc = note(other, await client(other), docC);
    await sc.start();
    long(docA, 2000, "dài");
    const ca = await client(a);
    cutAfter(ca, 2);
    const sa = note(a, ca, docA, { unsent: Y.encodeStateAsUpdate(docA) });
    await sa.start();
    await until(() => !ca.online);
    const changes: number[] = [];
    docB.on("update", () => changes.push(lines(docB)));
    docC.getText("t").insert(0, "chen vào giữa");
    await until(() => docB.getText("t").length > 0);
    expect(lines(docB)).toBe(0);
    expect(sb.seq).toBe(0); // a start from here fetches the pieces again
    ca.request = RelayClient.prototype.request;
    await ca.connect();
    await until(() => sa.settled && lines(docB) === 2000);
    expect(changes).toEqual([0, 2000]);
    const count = piecesOf(docA) + 1; // and the other device's line: none sent twice
    expect(count).toBeGreaterThan(4);
    expect(await updateCount()).toBe(count);
    expect(sb.seq).toBe(count);
    expect([...sa.rejected, ...sb.rejected]).toEqual([]);
  });

  it("starts over when the app quit half way, and leaves nothing hanging", async () => {
    const email = newEmail();
    const a = await api.register(email, PASSWORD, "a");
    const b = await api.login(email, PASSWORD, "b");
    const docA = new Y.Doc();
    long(docA, 1500, "dài");
    const ca = await client(a);
    cutAfter(ca, 1);
    const first = note(a, ca, docA);
    await first.start();
    await until(() => !ca.online);
    first.destroy();
    const docB = new Y.Doc();
    const sb = note(b, await client(b), docB);
    await sb.start();
    const again = note(a, await client(a), docA, { unsent: Y.encodeStateAsUpdate(docA) });
    await again.start();
    await until(() => again.settled && lines(docB) === 1500);
    const count = await updateCount();
    expect(sb.seq).toBe(count);
    expect(again.seq).toBe(count);
    docA.getText("t").insert(0, "sau đó");
    await until(() => docB.getText("t").length > 0);
    expect(sb.seq).toBe(count + 1);
  });

  it("holds the position back no longer once the sender has gone on without it", async () => {
    const email = newEmail();
    const a = await api.register(email, PASSWORD, "a");
    const b = await api.login(email, PASSWORD, "b");
    const docB = new Y.Doc();
    const sb = note(b, await client(b), docB);
    await sb.start();
    const docA = new Y.Doc();
    long(docA, 1500, "dài");
    const ca = await client(a);
    cutAfter(ca, 1);
    const first = note(a, ca, docA, { unsent: Y.encodeStateAsUpdate(docA) });
    await first.start();
    await until(() => !ca.online);
    first.destroy();
    const small = new Y.Doc(); // the long text is gone when the app starts again
    small.getText("t").insert(0, "ngắn");
    await note(a, await client(a), small, { unsent: Y.encodeStateAsUpdate(small) }).start();
    await until(() => docB.getText("t").toString() === "ngắn");
    expect(sb.seq).toBe(2);
  });

  it("is not confused by a piece sent twice because its answer was lost", async () => {
    const email = newEmail();
    const a = await api.register(email, PASSWORD, "a");
    const b = await api.login(email, PASSWORD, "b");
    const [docA, docB] = [new Y.Doc(), new Y.Doc()];
    const sb = note(b, await client(b), docB);
    await sb.start();
    long(docA, 1500, "dài");
    const ca = await client(a);
    const request = ca.request.bind(ca);
    let sent = 0;
    ca.request = async (m, ms) => {
      const reply = await request(m, ms);
      if (m.t === "update" && ++sent % 2 === 1) throw new RelayError("timeout"); // the first answer to each piece
      return reply;
    };
    const sa = note(a, ca, docA, { retryDelayMs: 20, unsent: Y.encodeStateAsUpdate(docA) });
    await sa.start();
    await until(() => sa.settled && lines(docB) === 1500);
    expect(await updateCount()).toBe(2 * piecesOf(docA));
    expect(sb.seq).toBe(2 * piecesOf(docA));
    expect(Y.equalSnapshots(Y.snapshot(docB), Y.snapshot(docA))).toBe(true);
  });

  it("sends no part of it if one insertion in it is too big to send", async () => {
    const a = await api.register(newEmail(), PASSWORD, "a");
    const doc = new Y.Doc();
    long(doc, 1300, "dài");
    doc.getText("t").insert(0, "y".repeat(700 * 1024));
    const s = note(a, await client(a), doc);
    await s.start();
    expect(s.rejected).toEqual(["too_large"]);
    expect(await updateCount()).toBe(0);
    expect(s.settled).toBe(false);
  });

  it("arrives whole, written before the account or while offline", async () => {
    const email = newEmail();
    const a = await api.register(email, PASSWORD, "a");
    const b = await api.login(email, PASSWORD, "b");
    const doc = new Y.Doc();
    const m = doc.getMap("m");
    for (let i = 0; i < 2500; i++) m.set(`n${i}`, new Y.Map([["preview", `${i} `.padEnd(400, "ghi chú ")]]));
    for (let i = 0; i < 2500; i += 3) m.delete(`n${i}`);
    const s = note(a, await client(a), doc);
    await s.start();
    await until(() => s.settled, 20_000);
    expect(s.rejected).toEqual([]);
    const fresh = new Y.Doc();
    const sb = note(b, await client(b), fresh);
    await sb.start();
    expect(fresh.getMap("m").size).toBe(m.size);
    expect(Y.equalSnapshots(Y.snapshot(fresh), Y.snapshot(doc))).toBe(true);
  });
});

describe("the connection", () => {
  it("resumes hundreds of notes at once without the server cutting it off", async () => {
    const a = await api.register(newEmail(), PASSWORD, "a");
    const c = await client(a);
    const syncs = Array.from({ length: 200 }, (_, i) => {
      const doc = new Y.Doc();
      doc.getText("t").insert(0, `n${i}`);
      return note(a, c, doc, {}, `note-${i}`);
    });
    await Promise.all(syncs.map((s) => s.start()));
    await until(() => syncs.every((s) => s.settled), 20_000);
    expect(c.online).toBe(true);
    expect(await updateCount()).toBe(200);
  });

  it("says why the server closed it", async () => {
    const email = newEmail();
    const a = await api.register(email, PASSWORD, "a");
    const b = await api.login(email, PASSWORD, "b");
    const c = await client(b);
    await api.revokeDevice(a.sessionToken, b.deviceId);
    await until(() => !c.online);
    expect(c.closeCode).toBe(4003);
    await expect(c.connect()).rejects.toMatchObject({ code: "auth_failed" });
  });

  it("gives up on a link that hangs in the handshake, and can connect again", async () => {
    const { WebSocketServer } = await import("ws");
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" }); // accepts, then says nothing
    await new Promise((r) => wss.once("listening", r));
    cleanups.push(() => wss.close());
    const c = new RelayClient(`ws://127.0.0.1:${(wss.address() as { port: number }).port}`, generateSigningKeyPair(), { requestTimeoutMs: 80 });
    await expect(c.connect()).rejects.toMatchObject({ code: "timeout" });
    await expect(c.connect()).rejects.toMatchObject({ code: "timeout" });
  });

  it("drops a dead link at once: waiting requests fail and it is offline", async () => {
    const a = await api.register(newEmail(), PASSWORD, "a");
    const c = await client(a);
    const states: boolean[] = [];
    c.onStatus((s) => states.push(s));
    const waiting = Array.from({ length: 100 }, () => c.request({ t: "list" }).then(() => "ok", (e: { code: string }) => e.code));
    c.abandon();
    expect(c.online).toBe(false);
    expect(states).toEqual([false]);
    expect(new Set(await Promise.all(waiting))).toEqual(new Set(["closed"]));
    await c.connect();
    expect(c.online).toBe(true);
  });
});

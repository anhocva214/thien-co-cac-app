import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import sodium from "libsodium-wrappers";
import * as Y from "yjs";
import { LocalStore, type AppendedBlob, type Bytes, type LoadedBlobs, type StoreBackend, type UpdateFeed } from "../src/index.ts";
import { LocalDoc, type SaveState } from "../src/doc.ts";

/**
 * Same storage rules as the Rust store (apps/desktop/src-tauri/src/store.rs), plus the
 * `doc-updated` event it sends every window after an append, delivered later as Tauri does.
 */
class FeedBackend implements StoreBackend, UpdateFeed {
  key = sodium.randombytes_buf(32);
  nextId = 1;
  updates: { id: number; docId: string; blob: Bytes }[] = [];
  snapshots = new Map<string, { blob: Bytes; uptoId: number }>();
  keyCheck: Bytes | null = null;
  appends = 0;
  failAppends = 0;
  /** Runs at the start of the next append, while that write is in flight. */
  beforeAppend: (() => void) | null = null;
  /**
   * Runs inside `load` after it has read, before it returns: lets a test append "meanwhile",
   * so that update is not in the result and its event arrives while the load is in flight.
   */
  afterLoadRead: (() => Promise<void>) | null = null;
  private listeners = new Set<(e: AppendedBlob) => void>();
  private held: AppendedBlob[] | null = null;

  async localKey() {
    return this.key;
  }
  async append(docId: string, blob: Bytes) {
    const hook = this.beforeAppend;
    this.beforeAppend = null;
    hook?.();
    if (this.failAppends > 0) {
      this.failAppends -= 1;
      throw "storage_error";
    }
    const id = this.nextId++;
    this.appends += 1;
    this.updates.push({ id, docId, blob: blob.slice() });
    const e = { docId, id, blob: blob.slice() };
    if (this.held) this.held.push(e);
    else setTimeout(() => this.listeners.forEach((l) => l(e)), 0);
    return id;
  }
  async load(docId: string): Promise<LoadedBlobs> {
    const read = {
      snapshot: this.snapshots.get(docId)?.blob ?? null,
      updates: this.updates.filter((u) => u.docId === docId).map((u) => ({ id: u.id, blob: u.blob })),
    };
    const hook = this.afterLoadRead;
    this.afterLoadRead = null;
    if (hook) await hook();
    return read;
  }
  async compact(docId: string, blob: Bytes, uptoId: number) {
    const cur = this.snapshots.get(docId);
    if (cur && uptoId <= cur.uptoId) throw "stale_compaction";
    if (!this.updates.some((u) => u.docId === docId && u.id === uptoId)) throw "unknown_update";
    this.snapshots.set(docId, { blob: blob.slice(), uptoId });
    this.updates = this.updates.filter((u) => !(u.docId === docId && u.id <= uptoId));
  }
  async keyCheckGet() {
    return this.keyCheck;
  }
  async keyCheckSet(blob: Bytes) {
    if (this.keyCheck) throw "key_check_exists";
    this.keyCheck = blob.slice();
  }
  async subscribe(listener: (e: AppendedBlob) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** Announces a blob that was never stored, as a damaged or foreign event would. */
  announce(e: AppendedBlob) {
    this.listeners.forEach((l) => l(e));
  }
  /** Stops delivering events until `release`, as if the other window were slow. */
  hold() {
    this.held = [];
  }
  release() {
    const held = this.held ?? [];
    this.held = null;
    for (const e of held) this.listeners.forEach((l) => l(e));
  }
  stored(docId: string) {
    return this.updates.filter((u) => u.docId === docId).length;
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

async function windowOn(b: FeedBackend, docId = "note", opts = {}) {
  const store = await LocalStore.open(b);
  return LocalDoc.open(store, b, docId, { flushMs: 1_000_000, ...opts });
}

/** Writes everything, then lets every announced update reach every window. */
async function settle(...docs: LocalDoc[]) {
  for (let i = 0; i < 3; i++) {
    await Promise.all(docs.map((d) => d.flush()));
    await tick();
  }
}

const textOf = (d: LocalDoc) => d.doc.getText("t").toString();
const type = (d: LocalDoc, s: string, at = textOf(d).length) => d.doc.getText("t").insert(at, s);

describe("local doc", () => {
  it("shows an edit from one window in the other, and keeps it after reopening", async () => {
    const b = new FeedBackend();
    const [w1, w2] = [await windowOn(b), await windowOn(b)];
    type(w1, "Xin chào ");
    type(w2, "các bạn");
    await settle(w1, w2);
    expect(textOf(w1)).toBe(textOf(w2));
    expect(textOf(w1)).toContain("Xin chào ");
    expect(textOf(w1)).toContain("các bạn");
    await Promise.all([w1.close(), w2.close()]);
    expect(textOf(await windowOn(b))).toBe(textOf(w1));
  });

  it("gathers edits into one write and never writes back what came from storage", async () => {
    const b = new FeedBackend();
    const [w1, w2] = [await windowOn(b), await windowOn(b)];
    for (const ch of "gõ từng chữ") type(w1, ch);
    await settle(w1, w2);
    expect(b.appends).toBe(1);
    expect(textOf(w2)).toBe("gõ từng chữ");
  });

  it("writes on its own after flushMs", async () => {
    const b = new FeedBackend();
    const states: SaveState[] = [];
    const w = await windowOn(b, "note", { flushMs: 20, onState: (s: SaveState) => states.push(s) });
    type(w, "tự lưu");
    expect(w.saveState).toBe("pending");
    await new Promise((r) => setTimeout(r, 60));
    expect(b.appends).toBe(1);
    expect(states).toEqual(["pending", "saved"]);
  });

  it("does not miss an update another window appends while this one loads", async () => {
    const b = new FeedBackend();
    const w1 = await windowOn(b);
    b.afterLoadRead = async () => {
      type(w1, "giữa lúc mở");
      await w1.flush();
      await tick(); // its event reaches the loading window before the load returns
    };
    const w2 = await windowOn(b);
    await settle(w1, w2);
    expect(textOf(w2)).toBe("giữa lúc mở");
  });

  it("keeps a failed write and retries it", async () => {
    const b = new FeedBackend();
    b.failAppends = 2;
    const states: string[] = [];
    const w = await windowOn(b, "note", { retryMs: 5, onState: (s: SaveState, e?: { code: string }) => states.push(e ? `${s}:${e.code}` : s) });
    type(w, "không mất");
    await w.flush();
    expect(w.saveState).toBe("error");
    type(w, " chữ nào");
    for (let i = 0; i < 20 && w.saveState !== "saved"; i++) await new Promise((r) => setTimeout(r, 5));
    expect(w.saveState).toBe("saved");
    expect(states[0]).toBe("pending");
    expect(states).toContain("error:storage_error");
    expect(textOf(await windowOn(b))).toBe("không mất chữ nào");
  });

  it("writes what is left when closed", async () => {
    const b = new FeedBackend();
    const w = await windowOn(b);
    type(w, "đóng cửa sổ");
    await w.close();
    type(w, " sau khi đóng");
    await tick();
    expect(textOf(await windowOn(b))).toBe("đóng cửa sổ");
  });

  it("close keeps trying, and reports edits it could not save instead of dropping them", async () => {
    const b = new FeedBackend();
    const w = await windowOn(b, "note", { retryMs: 1_000_000 });
    type(w, "chưa lưu");
    b.failAppends = 10;
    await expect(w.close()).rejects.toMatchObject({ code: "storage_error" });
    b.failAppends = 0;
    await w.close();
    expect(textOf(await windowOn(b))).toBe("chưa lưu");
  });

  it("close also writes what is typed while its last write runs", async () => {
    const b = new FeedBackend();
    const w = await windowOn(b);
    type(w, "một ");
    b.beforeAppend = () => type(w, "hai");
    await w.close();
    expect(textOf(await windowOn(b))).toBe("một hai");
  });

  it("close waits for a write already under way, and redoes it if it failed", async () => {
    const b = new FeedBackend();
    const w = await windowOn(b);
    type(w, "đang ghi dở");
    b.failAppends = 1;
    void w.flush();
    await null; // that write has taken the edits and is in flight
    await w.close();
    expect(textOf(await windowOn(b))).toBe("đang ghi dở");
  });

  it("after close reported unsaved edits, they are still saved on their own", async () => {
    const b = new FeedBackend();
    const w = await windowOn(b, "note", { retryMs: 5 });
    type(w, "tự thử lại");
    b.failAppends = 3;
    await expect(w.close()).rejects.toMatchObject({ code: "storage_error" });
    for (let i = 0; i < 40 && b.appends === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(textOf(await windowOn(b))).toBe("tự thử lại");
  });

  it("knows whether anything typed is not stored yet, including a write under way", async () => {
    const b = new FeedBackend();
    const w = await windowOn(b, "note", { retryMs: 1_000_000 });
    expect(w.hasUnsaved).toBe(false);
    type(w, "x");
    expect(w.hasUnsaved).toBe(true);
    let duringWrite: boolean | null = null;
    b.beforeAppend = () => (duringWrite = w.hasUnsaved);
    await w.flush();
    expect(duringWrite).toBe(true);
    expect(w.hasUnsaved).toBe(false);
    type(w, "y");
    b.failAppends = 1;
    await w.flush();
    expect(w.hasUnsaved).toBe(true);
  });

  it("says saved only when nothing typed is left unsaved", async () => {
    const b = new FeedBackend();
    const w = await windowOn(b);
    type(w, "a");
    b.beforeAppend = () => type(w, "b");
    await w.flush();
    expect(w.saveState).toBe("pending");
    await w.flush();
    expect(w.saveState).toBe("saved");
  });

  it("ignores updates of other notes", async () => {
    const b = new FeedBackend();
    const [a, other] = [await windowOn(b, "a"), await windowOn(b, "b")];
    type(a, "chỉ của ghi chú a");
    await settle(a, other);
    expect(textOf(other)).toBe("");
    expect(other.saveState).toBe("saved");
  });

  it("keeps showing that an update from another window was unreadable", async () => {
    const b = new FeedBackend();
    const w = await windowOn(b);
    b.announce({ docId: "note", id: 99, blob: new Uint8Array(64) });
    expect(w.saveState).toBe("error");
    type(w, "vẫn lưu được");
    await w.flush();
    expect(w.saveState).toBe("error");
    expect(textOf(await windowOn(b))).toBe("vẫn lưu được");
  });

  it("compacts a long log as soon as the note opens", async () => {
    const b = new FeedBackend();
    const w1 = await windowOn(b);
    for (const ch of "12345") {
      type(w1, ch);
      await w1.flush();
    }
    await w1.close();
    const w2 = await windowOn(b, "note", { compactAfter: 5 });
    await w2.flush(); // runs after the compaction queued at open
    expect(b.snapshots.has("note")).toBe(true);
    expect(b.stored("note")).toBe(0);
    expect(textOf(await windowOn(b))).toBe("12345");
  });

  it("builds the snapshot from storage, so another window's unseen update is kept", async () => {
    const b = new FeedBackend();
    const [w1, w2] = [await windowOn(b, "note", { compactAfter: 2 }), await windowOn(b)];
    b.hold(); // w1 does not see w2's update before it compacts
    type(w2, "của cửa sổ 2 ");
    await w2.flush();
    type(w1, "một ");
    await w1.flush();
    type(w1, "hai");
    await w1.flush(); // second write: compacts
    expect(b.snapshots.has("note")).toBe(true);
    expect(b.stored("note")).toBe(0);
    b.release();
    const reopened = textOf(await windowOn(b));
    expect(reopened).toContain("của cửa sổ 2 ");
    expect(reopened).toContain("một hai");
  });

  it("two windows typing, writing and compacting in any order agree and lose nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ w: fc.integer({ min: 0, max: 1 }), s: fc.string({ minLength: 1, maxLength: 4 }), flush: fc.boolean() }), {
          minLength: 1,
          maxLength: 40,
        }),
        async (steps) => {
          const b = new FeedBackend();
          const ws = [await windowOn(b, "note", { compactAfter: 3 }), await windowOn(b, "note", { compactAfter: 4 })];
          const typed: string[] = [];
          for (const [i, step] of steps.entries()) {
            const w = ws[step.w]!;
            const piece = `<${i}:${step.s}>`;
            typed.push(piece);
            type(w, piece, 0);
            if (step.flush) await w.flush();
            if (i % 5 === 0) await tick();
          }
          await settle(...ws);
          const [a, c] = ws.map(textOf);
          expect(a).toBe(c);
          for (const piece of typed) expect(a).toContain(piece);
          expect(textOf(await windowOn(b))).toBe(a);
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe("local doc and the plain store agree", () => {
  it("a snapshot is a normal Yjs update", async () => {
    const b = new FeedBackend();
    const w = await windowOn(b, "note", { compactAfter: 1 });
    type(w, "ảnh chụp");
    await w.flush();
    const store = await LocalStore.open(b);
    const loaded = await store.loadDoc("note");
    const doc = new Y.Doc();
    Y.applyUpdate(doc, loaded.snapshot!);
    expect(doc.getText("t").toString()).toBe("ảnh chụp");
  });
});

import { describe, expect, it } from "vitest";
import sodium from "libsodium-wrappers";
import * as Y from "yjs";
import { LocalStore, type AppendedBlob, type Bytes, type LoadedBlobs, type StoreBackend, type UpdateFeed } from "../src/index.ts";
import { LocalDoc } from "../src/doc.ts";
import { Notebook, type Save } from "../src/notebook.ts";
import { NOTES_INDEX_DOC, addNote, listNotes, noteText, removeNote } from "../src/notes.ts";

/** Same storage rules as the Rust store, with events delivered later as Tauri does. */
class Backend implements StoreBackend, UpdateFeed {
  key = sodium.randombytes_buf(32);
  nextId = 1;
  updates: { id: number; docId: string; blob: Bytes }[] = [];
  snapshots = new Map<string, { blob: Bytes; uptoId: number }>();
  keyCheck: Bytes | null = null;
  /** While true, every append fails (the database is locked by something else)... */
  failing = false;
  /** ...after waiting this long, as the Rust store waits for a lock. */
  failAfterMs = 0;
  private listeners = new Set<(e: AppendedBlob) => void>();

  async localKey() {
    return this.key;
  }
  async append(docId: string, blob: Bytes) {
    if (this.failing) {
      if (this.failAfterMs) await sleep(this.failAfterMs);
      throw "storage_error";
    }
    const id = this.nextId++;
    this.updates.push({ id, docId, blob: blob.slice() });
    const e = { docId, id, blob: blob.slice() };
    setTimeout(() => this.listeners.forEach((l) => l(e)), 0);
    return id;
  }
  async load(docId: string): Promise<LoadedBlobs> {
    return {
      snapshot: this.snapshots.get(docId)?.blob ?? null,
      updates: this.updates.filter((u) => u.docId === docId).map((u) => ({ id: u.id, blob: u.blob })),
    };
  }
  async compact(docId: string, blob: Bytes, uptoId: number) {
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
  announce(e: AppendedBlob) {
    this.listeners.forEach((l) => l(e));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FAST = { flushMs: 5, retryMs: 5, compactAfter: 1000 };

async function windowOn(b: Backend, onLeftState?: (s: Save) => void) {
  const store = await LocalStore.open(b);
  return Notebook.open(store, b, { doc: FAST, metaDelayMs: 5, onLeftState });
}

/** Types into a note as the editor would (a paragraph in fragment "default"). */
function write(note: LocalDoc, text: string) {
  const f = note.doc.getXmlFragment("default");
  note.doc.transact(() => {
    f.delete(0, f.length);
    if (!text) return;
    const p = new Y.XmlElement("paragraph");
    const t = new Y.XmlText();
    t.insert(0, text);
    p.insert(0, [t]);
    f.insert(0, [p]);
  });
}

const titles = (nb: Notebook) => listNotes(nb.index.doc).map((n) => n.title);
const noop = () => {};

describe("notebook", () => {
  it("lists what was typed, even when the note is left before the list caught up", async () => {
    const b = new Backend();
    const nb = await windowOn(b);
    addNote(nb.index.doc, "a", 1);
    const a = await nb.openNote("a", noop);
    write(a, "Đi chợ");
    nb.leave(a); // at once, before the 5 ms list update
    expect(titles(nb)).toEqual(["Đi chợ"]);
  });

  it("takes a note off the list when its text was all deleted just before leaving it", async () => {
    const b = new Backend();
    const nb = await windowOn(b);
    addNote(nb.index.doc, "a", 1);
    let a = await nb.openNote("a", noop);
    write(a, "Hello");
    await sleep(30);
    expect(titles(nb)).toEqual(["Hello"]);
    write(a, "");
    nb.leave(a);
    expect(titles(nb)).toEqual([]);
    a = await nb.openNote("a", noop);
    expect(noteText(a.doc)).toBe("");
  });

  it("keeps a note listed when this window left it empty but another window typed into it", async () => {
    const b = new Backend();
    const [one, two] = [await windowOn(b), await windowOn(b)];
    addNote(one.index.doc, "x", 1);
    await one.flushAll();
    await sleep(20);
    const [x1, x2] = [await one.openNote("x", noop), await two.openNote("x", noop)];
    write(x2, "Chữ từ cửa sổ hai");
    one.leave(x1); // window one has not received that text yet
    await sleep(80);
    await Promise.all([one.flushAll(), two.flushAll()]);
    await sleep(40);
    for (const nb of [one, two]) expect(titles(nb)).toEqual(["Chữ từ cửa sổ hai"]);
  });

  it("does not take a note off the list when the list already has another window's text for it", async () => {
    const b = new Backend();
    const one = await windowOn(b);
    // Window two writes only when told to, so its text can lag behind its list entry.
    const two = await Notebook.open(await LocalStore.open(b), b, { doc: { ...FAST, flushMs: 1_000_000 }, metaDelayMs: 5 });
    addNote(one.index.doc, "x", 1);
    await one.flushAll();
    await sleep(20);
    const [x1, x2] = [await one.openNote("x", noop), await two.openNote("x", noop)];
    write(x2, "Đã có chữ");
    two.syncAll(false);
    await two.index.flush(); // the entry reaches window one, the text not yet
    await sleep(20);
    expect(titles(one)).toEqual(["Đã có chữ"]);
    one.leave(x1);
    expect(titles(one)).toEqual(["Đã có chữ"]);
  });

  it("puts the entry back when another window removes it while this one has text", async () => {
    const b = new Backend();
    const [one, two] = [await windowOn(b), await windowOn(b)];
    const x = await one.openNote("x", noop);
    write(x, "Còn chữ");
    await sleep(30);
    await one.flushAll();
    await sleep(20);
    removeNote(two.index.doc, "x");
    await two.flushAll();
    await sleep(40);
    await one.flushAll();
    await sleep(20);
    for (const nb of [one, two]) expect(titles(nb)).toEqual(["Còn chữ"]);
  });

  it("shows a left note that cannot be saved, gives the same copy back, and closes it once saved", async () => {
    const b = new Backend();
    const left: Save[] = [];
    const nb = await windowOn(b, (s) => left.push(s));
    const a = await nb.openNote("a", noop);
    write(a, "Ghi chú A");
    await nb.flushAll();
    b.failing = true;
    b.failAfterMs = 40;
    write(a, "Ghi chú A thêm");
    nb.leave(a);
    await sleep(100);
    expect(left.at(-1)?.state).toBe("error");
    expect(nb.hasUnsaved()).toBe(true);
    // Back at once: not after the retries of a close (each waits for the lock).
    const t0 = performance.now();
    const again = await nb.openNote("a", noop);
    expect(performance.now() - t0).toBeLessThan(20);
    expect(again).toBe(a);
    expect(noteText(again.doc)).toBe("Ghi chú A thêm");
    nb.leave(again);
    b.failing = false;
    await sleep(200);
    expect(left.at(-1)?.state).toBe("saved");
    expect(nb.hasUnsaved()).toBe(false);
    expect(nb.openCount).toBe(0); // closed for good
    const fresh = await windowOn(b);
    expect(noteText((await fresh.openNote("a", noop)).doc)).toBe("Ghi chú A thêm");
  });

  it("going back to a note while it closes gives a working note with everything in it", async () => {
    const b = new Backend();
    const nb = await windowOn(b);
    const a = await nb.openNote("a", noop);
    write(a, "một");
    await nb.flushAll();
    nb.leave(a); // nothing left to write: closes now
    const back = await nb.openNote("a", noop);
    expect(noteText(back.doc)).toBe("một");
    write(back, "một hai");
    await nb.flushAll();
    const fresh = await windowOn(b);
    expect(noteText((await fresh.openNote("a", noop)).doc)).toBe("một hai");
  });

  it("opens one copy per note however often it is asked for, and closes it after the last leave", async () => {
    const b = new Backend();
    const nb = await windowOn(b);
    const [p, q] = await Promise.all([nb.openNote("a", noop), nb.openNote("a", noop)]);
    expect(p).toBe(q);
    write(p, "chung");
    nb.leave(p);
    await sleep(30);
    expect(nb.openCount).toBe(1); // still open for q
    write(q, "chung vẫn sửa được");
    await nb.flushAll();
    nb.leave(q);
    await sleep(30);
    expect(nb.openCount).toBe(0);
  });

  it("closes a left note that missed another window's update, instead of keeping it forever", async () => {
    const b = new Backend();
    const nb = await windowOn(b);
    const a = await nb.openNote("a", noop);
    b.announce({ docId: "a", id: 999, blob: new Uint8Array(60) }); // does not decrypt
    nb.leave(a);
    await sleep(30);
    expect(nb.openCount).toBe(0);
    expect(nb.hasUnsaved()).toBe(false);
  });

  it("updates the entry for edits typed here, not for edits that arrive from another window", async () => {
    let now = 100;
    const b = new Backend();
    const store1 = await LocalStore.open(b);
    const one = await Notebook.open(store1, b, { doc: FAST, metaDelayMs: 5, now: () => now });
    const x1 = await one.openNote("x", noop);
    write(x1, "Bản đầu");
    await sleep(30);
    await one.flushAll();
    expect(listNotes(one.index.doc)[0]).toMatchObject({ title: "Bản đầu", updatedAt: 100 });
    now = 200;
    // Another window edits the note without writing the list (as if it had not yet).
    const other = await LocalDoc.open(await LocalStore.open(b), b, "x", FAST);
    write(other, "Bản đầu đã sửa");
    await other.flush();
    await sleep(40);
    expect(noteText(x1.doc)).toBe("Bản đầu đã sửa"); // arrived in window one
    await one.flushAll();
    expect(listNotes(one.index.doc)[0]).toMatchObject({ title: "Bản đầu", updatedAt: 100 }); // not written by one
  });

  it("lists the one note from before the list once, if it has text", async () => {
    const b = new Backend();
    const store = await LocalStore.open(b);
    const old = await (await windowOn(b)).openNote("inbox", noop);
    write(old, "Ghi chú cũ");
    await sleep(30);
    await old.flush();
    // Its list entry from that write is not what is tested: start from an empty list.
    b.updates = b.updates.filter((u) => u.docId !== NOTES_INDEX_DOC);
    const nb = await Notebook.open(store, b, { doc: FAST });
    await nb.adoptLegacy("inbox");
    expect(titles(nb)).toEqual(["Ghi chú cũ"]);
    removeNote(nb.index.doc, "inbox");
    await nb.adoptLegacy("inbox");
    expect(titles(nb)).toEqual([]);
  });
});

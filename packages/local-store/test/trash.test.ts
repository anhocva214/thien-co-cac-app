import { describe, expect, it } from "vitest";
import sodium from "libsodium-wrappers";
import * as Y from "yjs";
import { LocalStore, type AppendedBlob, type Bytes, type LoadedBlobs, type StoreBackend, type UpdateFeed } from "../src/index.ts";
import { LocalDoc } from "../src/doc.ts";
import { Notebook } from "../src/notebook.ts";
import {
  NOTES_INDEX_DOC,
  TRASH_MS,
  addNote,
  allTags,
  expiredTrash,
  getNote,
  listNotes,
  listTrash,
  restoreNote,
  setPinned,
  trashDaysLeft,
  trashNote,
  updateMeta,
} from "../src/notes.ts";

const DAY = 24 * 3600 * 1000;
const meta = (title: string, tags: string[] = []) => ({ title, preview: "", tags });
const ids = (list: { id: string }[]) => list.map((n) => n.id);

function indexWith(...notes: [id: string, at: number, title: string, tags?: string[]][]) {
  const index = new Y.Doc();
  for (const [id, at, title, tags] of notes) {
    addNote(index, id, at);
    updateMeta(index, id, meta(title, tags), at);
  }
  return index;
}

describe("trash in the list", () => {
  it("takes a note off the list into the trash, and puts it back where it was", () => {
    const index = indexWith(["a", 1, "Một", ["nhà"]], ["b", 2, "Hai"], ["c", 3, "Ba"]);
    setPinned(index, "a", true);
    trashNote(index, "a", 100);
    expect(ids(listNotes(index))).toEqual(["c", "b"]);
    expect(allTags(listNotes(index))).toEqual([]);
    expect(listTrash(index).map((n) => [n.id, n.deletedAt, n.title])).toEqual([["a", 100, "Một"]]);
    expect(restoreNote(index, "a")).toBe(true);
    expect(ids(listNotes(index))).toEqual(["a", "c", "b"]); // still pinned, same times
    expect(listTrash(index)).toEqual([]);
    expect(listNotes(index)[0]!.deletedAt).toBeUndefined();
  });

  it("lists the trash newest first", () => {
    const index = indexWith(["a", 1, "Một"], ["b", 2, "Hai"], ["c", 3, "Ba"]);
    trashNote(index, "b", 10);
    trashNote(index, "c", 5);
    trashNote(index, "a", 20);
    expect(ids(listTrash(index))).toEqual(["a", "b", "c"]);
  });

  it("does nothing for a note that is not there, or not in the trash", () => {
    const index = indexWith(["a", 1, "Một"]);
    trashNote(index, "missing", 10);
    expect(getNote(index, "missing")).toBeNull();
    expect(restoreNote(index, "a")).toBe(false);
    expect(restoreNote(index, "missing")).toBe(false);
    trashNote(index, "a", 10);
    trashNote(index, "a", 50); // trashed again: keeps the first time
    expect(getNote(index, "a")?.deletedAt).toBe(10);
  });

  it("keeps a trashed note in the trash when its entry is written again", () => {
    const index = indexWith(["a", 1, "Một"]);
    trashNote(index, "a", 10);
    updateMeta(index, "a", meta("Một nữa"), 20);
    expect(ids(listNotes(index))).toEqual([]);
    expect(listTrash(index)[0]?.title).toBe("Một nữa");
  });

  it("treats a malformed trash time as not trashed, so nothing is purged by mistake", () => {
    const index = indexWith(["a", 1, "Một"]);
    for (const bad of ["hôm qua", 0, -1, Number.NaN, Number.POSITIVE_INFINITY, null]) {
      (index.getMap("notes").get("a") as Y.Map<unknown>).set("deletedAt", bad);
      expect(ids(listNotes(index))).toEqual(["a"]);
      expect(expiredTrash(index, Number.MAX_SAFE_INTEGER)).toEqual([]);
    }
  });

  it("finds notes in the trash for 30 days or more, and counts the days left", () => {
    const index = indexWith(["old", 1, "Cũ"], ["edge", 1, "Đúng 30 ngày"], ["new", 1, "Mới"], ["kept", 1, "Không xóa"]);
    const now = 100 * DAY;
    trashNote(index, "old", now - 31 * DAY);
    trashNote(index, "edge", now - TRASH_MS);
    trashNote(index, "new", now - DAY - 1); // 28.99… days left: shown as 29
    expect(expiredTrash(index, now - TRASH_MS).sort()).toEqual(["edge", "old"]);
    expect(TRASH_MS).toBe(30 * DAY);
    expect(trashDaysLeft(getNote(index, "new")!, now)).toBe(29);
    expect(trashDaysLeft(getNote(index, "old")!, now)).toBe(0);
    expect(trashDaysLeft(getNote(index, "kept")!, now)).toBeNull();
    expect(trashDaysLeft({ ...getNote(index, "new")!, deletedAt: now }, now)).toBe(30); // just trashed
  });
});

/** Same storage rules as the Rust store, including purge. */
class Backend implements StoreBackend, UpdateFeed {
  key = sodium.randombytes_buf(32);
  nextId = 1;
  updates: { id: number; docId: string; blob: Bytes }[] = [];
  snapshots = new Map<string, { blob: Bytes; uptoId: number }>();
  keyCheck: Bytes | null = null;
  purged: string[] = [];
  purgeFails = false;
  purgeDelayMs = 0;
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
    if (this.purgeDelayMs) await sleep(this.purgeDelayMs);
    if (this.purgeFails) throw "storage_error";
    this.updates = this.updates.filter((u) => u.docId !== docId);
    this.snapshots.delete(docId);
    this.purged.push(docId);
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
  stored(docId: string) {
    return this.updates.some((u) => u.docId === docId) || this.snapshots.has(docId);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FAST = { flushMs: 5, retryMs: 5, compactAfter: 1000 };

function write(note: LocalDoc, text: string) {
  const f = note.doc.getXmlFragment("default");
  note.doc.transact(() => {
    f.delete(0, f.length);
    const p = new Y.XmlElement("paragraph");
    const t = new Y.XmlText();
    t.insert(0, text);
    p.insert(0, [t]);
    f.insert(0, [p]);
  });
}

/** A notebook whose clock is `clock.now`, with notes "old" (trashed 31 days ago), "new"
 * (trashed yesterday) and "kept", each with text stored. */
async function setUp() {
  const b = new Backend();
  const store = await LocalStore.open(b);
  const clock = { now: 100 * DAY };
  const nb = await Notebook.open(store, b, { doc: FAST, metaDelayMs: 5, now: () => clock.now });
  for (const id of ["old", "new", "kept"]) {
    const d = await nb.openNote(id, () => {});
    write(d, `Ghi chú ${id}`);
    nb.leave(d);
  }
  await sleep(40);
  trashNote(nb.index.doc, "old", clock.now - 31 * DAY);
  trashNote(nb.index.doc, "new", clock.now - DAY);
  await nb.flushAll();
  return { b, store, nb, clock };
}

describe("Notebook.purgeTrash", () => {
  it("deletes notes in the trash for 30 days, from the list and from the store", async () => {
    const { b, nb } = await setUp();
    expect(await nb.purgeTrash()).toEqual(["old"]);
    expect(getNote(nb.index.doc, "old")).toBeNull();
    expect(b.stored("old")).toBe(false);
    expect(ids(listTrash(nb.index.doc))).toEqual(["new"]);
    expect(b.stored("new") && b.stored("kept") && b.stored(NOTES_INDEX_DOC)).toBe(true);
    expect(await nb.purgeTrash()).toEqual([]); // nothing more
  });

  it("deletes the rest once their 30 days are up", async () => {
    const { b, nb, clock } = await setUp();
    await nb.purgeTrash();
    clock.now += 29 * DAY;
    expect(await nb.purgeTrash()).toEqual(["new"]);
    expect(b.stored("new")).toBe(false);
    expect(ids(listNotes(nb.index.doc))).toEqual(["kept"]);
  });

  it("stores the list without the deleted notes", async () => {
    const { b, nb } = await setUp();
    await nb.purgeTrash();
    await nb.flushAll();
    const again = await Notebook.open(await LocalStore.open(b), b, { doc: FAST });
    expect(getNote(again.index.doc, "old")).toBeNull();
    expect(ids(listTrash(again.index.doc))).toEqual(["new"]);
  });

  it("leaves a note that is open in this window", async () => {
    const { b, nb } = await setUp();
    const d = await nb.openNote("old", () => {});
    expect(await nb.purgeTrash()).toEqual([]);
    expect(b.stored("old")).toBe(true);
    nb.leave(d);
  });

  it("keeps a note whose data could not be deleted, and deletes it next time", async () => {
    const { b, nb } = await setUp();
    b.purgeFails = true;
    expect(await nb.purgeTrash()).toEqual([]);
    expect(ids(listTrash(nb.index.doc))).toEqual(["new", "old"]);
    b.purgeFails = false;
    expect(await nb.purgeTrash()).toEqual(["old"]);
    expect(b.stored("old")).toBe(false);
  });

  it("does not restore or open a note while it is being deleted", async () => {
    const { b, nb } = await setUp();
    b.purgeDelayMs = 30;
    const purging = nb.purgeTrash();
    await sleep(5);
    expect(nb.restore("old")).toBe(false);
    await expect(nb.openNote("old", () => {})).rejects.toThrow();
    expect(await purging).toEqual(["old"]);
    expect(getNote(nb.index.doc, "old")).toBeNull();
    expect(nb.restore("new")).toBe(true); // other notes are fine
    expect(ids(listNotes(nb.index.doc)).sort()).toEqual(["kept", "new"]);
  });

  it("never deletes the list itself", async () => {
    const { b, nb } = await setUp();
    trashNote(nb.index.doc, NOTES_INDEX_DOC, 1); // no entry by that id: nothing happens
    addNote(nb.index.doc, NOTES_INDEX_DOC, 1); // a malformed list naming it anyway
    trashNote(nb.index.doc, NOTES_INDEX_DOC, 1);
    expect(expiredTrash(nb.index.doc, Date.now())).toContain(NOTES_INDEX_DOC); // so only the guard saves it
    await nb.purgeTrash();
    expect(b.purged).not.toContain(NOTES_INDEX_DOC);
    expect(b.stored(NOTES_INDEX_DOC)).toBe(true);
  });
});

describe("a note deleted for good while another window holds it", () => {
  it("is not put back on the list by that window, even when it types", async () => {
    const { b, nb } = await setUp();
    const other = await Notebook.open(await LocalStore.open(b), b, { doc: FAST, metaDelayMs: 5 });
    await sleep(20);
    const held = await other.openNote("old", () => {});
    expect(await nb.purgeTrash()).toEqual(["old"]);
    await nb.flushAll();
    await sleep(40); // the removal reaches the other window
    expect(getNote(other.index.doc, "old")).toBeNull();
    expect(other.isPurged("old")).toBe(true);
    expect(other.isPurged("kept")).toBe(false);
    write(held, "gõ thêm sau khi đã xóa");
    await sleep(40);
    other.leave(held);
    await other.flushAll();
    await sleep(40);
    expect(getNote(other.index.doc, "old")).toBeNull();
    expect(getNote(nb.index.doc, "old")).toBeNull();
  });

  it("also when it went to the trash after that window opened it", async () => {
    const { b, nb, clock } = await setUp();
    const other = await Notebook.open(await LocalStore.open(b), b, { doc: FAST, metaDelayMs: 5 });
    await sleep(20);
    const held = await other.openNote("kept", () => {});
    trashNote(nb.index.doc, "kept", clock.now - 31 * DAY);
    await nb.flushAll();
    await sleep(40); // the other window sees it in the trash
    expect(await nb.purgeTrash()).toContain("kept");
    await nb.flushAll();
    await sleep(40);
    write(held, "gõ thêm");
    await sleep(40);
    other.leave(held);
    await other.flushAll();
    await sleep(40);
    expect(getNote(other.index.doc, "kept")).toBeNull();
  });

  it("still puts back a note another window only took off as empty", async () => {
    const { b, nb } = await setUp();
    const other = await Notebook.open(await LocalStore.open(b), b, { doc: FAST, metaDelayMs: 5 });
    await sleep(20);
    const held = await other.openNote("kept", () => {});
    nb.index.doc.getMap("notes").delete("kept"); // as removeIfEmpty would
    await nb.flushAll();
    await sleep(60);
    expect(getNote(other.index.doc, "kept")?.title).toBe("Ghi chú kept");
    expect(other.isPurged("kept")).toBe(false);
    other.leave(held);
  });
});

describe("LocalStore.purgeDoc", () => {
  it("refuses an invalid document id", async () => {
    const b = new Backend();
    const store = await LocalStore.open(b);
    await expect(store.purgeDoc("../x")).rejects.toThrow();
    expect(b.purged).toEqual([]);
  });
});

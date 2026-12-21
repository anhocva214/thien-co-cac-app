import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import sodium from "libsodium-wrappers";
import * as Y from "yjs";
import { LocalStore, type AppendedBlob, type Bytes, type LoadedBlobs, type StoreBackend, type UpdateFeed } from "../src/index.ts";
import { LocalDoc } from "../src/doc.ts";
import type { NoteEntry } from "../src/notes.ts";
import { FoldedText, NoteTexts, fold, searchNotes } from "../src/search.ts";

const entry = (id: string, title: string, more: Partial<NoteEntry> = {}): NoteEntry => ({
  id,
  title,
  preview: "",
  tags: [],
  pinned: false,
  createdAt: 0,
  updatedAt: 0,
  ...more,
});
const texts = (pairs: Record<string, string>) => new Map(Object.entries(pairs).map(([id, t]) => [id, new FoldedText(t)]));
const ids = (hits: { id: string }[]) => hits.map((h) => h.id);

describe("fold", () => {
  it("drops case and Vietnamese marks, đ included, however the text was typed", () => {
    expect(fold("Bộ Dấu ĐẸP Ơi")).toBe("bo dau dep oi");
    expect(fold("vie\u0302\u0323c")).toBe("viec"); // decomposed, as some keyboards send it
    expect(fold("Số 2, ½ & café")).toBe("so 2, ½ & cafe");
  });

  it("is stable and leaves no combining marks, for any text", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (s) => {
        const f = fold(s);
        expect(fold(f)).toBe(f);
        expect(f).not.toMatch(/\p{M}/u);
      }),
      { numRuns: 500 },
    );
  });
});

describe("searchNotes", () => {
  const notes = [
    entry("a", "Đi chợ", { updatedAt: 3 }),
    entry("b", "Công việc", { updatedAt: 2, tags: ["nhà"] }),
    entry("c", "Bộ dấu tiếng Việt", { updatedAt: 1 }),
  ];
  const body = texts({
    a: "Đi chợ\nmua rau, cá và bộ dấu ở chợ Bến Thành",
    b: "Công việc\nsửa nhà #nhà",
    c: "Bộ dấu tiếng Việt\nghi chú về cách gõ",
  });

  it("finds words typed without marks, in the title or anywhere in the text", () => {
    expect(ids(searchNotes("bo dau", notes, body))).toEqual(["c", "a"]);
    expect(ids(searchNotes("bộ dấu", notes, body))).toEqual(["c", "a"]);
    expect(ids(searchNotes("BEN THANH", notes, body))).toEqual(["a"]);
  });

  it("needs every word, in any order", () => {
    expect(ids(searchNotes("dau bo", notes, body))).toEqual(["c", "a"]);
    expect(ids(searchNotes("bo xyz", notes, body))).toEqual([]);
    expect(ids(searchNotes("   ", notes, body))).toEqual([]);
  });

  it("ranks a match in the title above one in the text, and a word start above the middle of a word", () => {
    const n = [
      entry("mid", "Nhóm Belong", { updatedAt: 8 }),
      entry("word", "Thuộc lòng"),
      entry("text", "Khác", { updatedAt: 9 }),
      entry("start", "Lòng tin"),
    ];
    const t = texts({ mid: "Nhóm Belong", word: "Thuộc lòng", start: "Lòng tin", text: "Khác\nthuộc lòng bàn tay" });
    expect(ids(searchNotes("long", n, t))).toEqual(["start", "word", "mid", "text"]);
  });

  it("ranks any title match above text-only matches, however many words", () => {
    const n = [entry("text", "Khác", { updatedAt: 9 }), entry("title", "Xabc")];
    const t = texts({ text: "Khác\nabc bb cc dd ee", title: "Xabc\nxbb xcc xdd xee" });
    expect(ids(searchNotes("abc bb cc dd ee", n, t))).toEqual(["title", "text"]);
  });

  it("puts pinned notes first among equal matches, then the most recently edited", () => {
    const n = [
      entry("old", "Việc nhà", { updatedAt: 1 }),
      entry("pinned", "Việc nhà", { updatedAt: 0, pinned: true }),
      entry("new", "Việc nhà", { updatedAt: 5 }),
    ];
    expect(ids(searchNotes("viec", n, new Map()))).toEqual(["pinned", "new", "old"]);
  });

  it("filters by #tag without marks", () => {
    expect(ids(searchNotes("#nha", notes, body))).toEqual(["b"]);
    expect(ids(searchNotes("#nha sua", notes, body))).toEqual(["b"]);
    expect(ids(searchNotes("#nha rau", notes, body))).toEqual([]);
  });

  it("shows the text around the match, with its marks", () => {
    const [hit] = searchNotes("ben thanh", notes, body);
    expect(hit!.snippet).toContain("chợ Bến Thành");
    expect(hit!.title).toBe("Đi chợ");
  });

  it("never cuts a character in two in the snippet", () => {
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    for (let k = 48; k < 54; k++) {
      for (const after of [" ", "x "]) {
        const emoji = "😀".repeat(k);
        const [hit] = searchNotes("tim day", [entry("e", "Khác")], texts({ e: `Khác\n${emoji} tim day${after}${emoji}` }));
        expect(hit!.snippet).toContain("tim day");
        expect(hit!.snippet).not.toMatch(lone);
      }
    }
  });

  it("searches title and preview of notes whose text is not read yet", () => {
    const n = [entry("x", "Hẹn bác sĩ", { preview: "thứ ba lúc 9 giờ" })];
    expect(ids(searchNotes("thu ba", n, new Map()))).toEqual(["x"]);
    expect(ids(searchNotes("bac si", n, new Map()))).toEqual(["x"]);
  });

  it("answers within 100 ms with 1,000 notes", () => {
    const n: NoteEntry[] = [];
    const t = new Map<string, FoldedText>();
    const words = ["chợ", "nhà", "việc", "học", "đường", "bạn", "sách", "cà phê", "điện", "thoại"];
    for (let i = 0; i < 1000; i++) {
      const title = `Ghi chú ${i} ${words[i % 10]}`;
      n.push(entry(`n${i}`, title, { updatedAt: i }));
      t.set(`n${i}`, new FoldedText(`${title}\n${"Hôm nay trời đẹp, đi dạo quanh hồ rồi ghé quán cà phê. ".repeat(10)}`));
    }
    const times: number[] = [];
    for (const q of ["ca phe", "duong", "ghi chu 99", "ho roi ghe", "khong co dau", "d", "dien thoai", "#x"]) {
      const t0 = performance.now();
      searchNotes(q, n, t);
      times.push(performance.now() - t0);
    }
    expect(Math.max(...times)).toBeLessThan(100);
    // Before their texts are read, title and preview only.
    const t0 = performance.now();
    searchNotes("ho roi ghe", n, new Map());
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

/** Same storage rules as the Rust store, with events delivered later as Tauri does. */
class Backend implements StoreBackend, UpdateFeed {
  key = sodium.randombytes_buf(32);
  nextId = 1;
  updates: { id: number; docId: string; blob: Bytes }[] = [];
  keyCheck: Bytes | null = null;
  loads = 0;
  loadDelayMs = 0;
  /** Delays for the next loads, in order; then loadDelayMs. */
  loadDelays: number[] = [];
  inFlight = 0;
  maxInFlight = 0;
  get listening() {
    return this.listeners.size;
  }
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
    this.loads += 1;
    const out = { snapshot: null, updates: this.updates.filter((u) => u.docId === docId).map((u) => ({ id: u.id, blob: u.blob })) };
    this.maxInFlight = Math.max(this.maxInFlight, ++this.inFlight);
    const delay = this.loadDelays.shift() ?? this.loadDelayMs;
    if (delay) await sleep(delay);
    this.inFlight -= 1;
    return out;
  }
  async compact() {}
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

describe("NoteTexts", () => {
  it("reads every listed note, then keeps up with edits from any window", async () => {
    const b = new Backend();
    const store = await LocalStore.open(b);
    const a = await LocalDoc.open(store, b, "a", { flushMs: 1 });
    write(a, "bộ dấu");
    await a.flush();
    const texts = new NoteTexts(store, b, { reloadDelayMs: 5 });
    let changes = 0;
    texts.onChange(() => changes++);
    await texts.ensure(["a", "missing"]);
    expect(texts.get("a")?.text).toBe("bộ dấu");
    expect(texts.get("missing")?.text).toBe("");
    write(a, "bộ dấu mới");
    await a.flush();
    await sleep(40);
    expect(texts.get("a")?.text).toBe("bộ dấu mới");
    expect(changes).toBeGreaterThanOrEqual(2);
    const loads = b.loads;
    await texts.ensure(["a"]); // already read: not again
    expect(b.loads).toBe(loads);
    expect(b.listening).toBeGreaterThan(0);
    const before = b.listening;
    texts.stop();
    await sleep(0);
    expect(b.listening).toBe(before - 1); // no longer follows edits
    write(a, "sau khi dừng");
    await a.flush();
    await sleep(40);
    expect(texts.get("a")?.text).toBe("bộ dấu mới");
  });

  it("gathers many edits to one note into one read", async () => {
    const b = new Backend();
    const store = await LocalStore.open(b);
    const a = await LocalDoc.open(store, b, "a", { flushMs: 1 });
    const texts = new NoteTexts(store, b, { reloadDelayMs: 20 });
    await texts.ensure(["a"]);
    const before = b.loads;
    for (let i = 0; i < 10; i++) {
      write(a, `lần ${i}`);
      await a.flush();
    }
    await sleep(80);
    expect(b.loads - before).toBeLessThanOrEqual(2);
    expect(texts.get("a")?.text).toBe("lần 9");
    texts.stop();
  });

  it("drops a read that finishes after stop", async () => {
    const b = new Backend();
    const store = await LocalStore.open(b);
    const a = await LocalDoc.open(store, b, "a", { flushMs: 1 });
    write(a, "chữ");
    await a.flush();
    b.loadDelayMs = 30;
    const texts = new NoteTexts(store, b);
    let changes = 0;
    texts.onChange(() => changes++);
    const loads = b.loads;
    const done = texts.ensure(["a", "b", "c"]);
    await sleep(10); // the first read is waiting on the store
    texts.stop();
    await done;
    expect(texts.get("a")).toBeUndefined();
    expect(changes).toBe(0);
    expect(b.loads - loads).toBe(1); // the notes still waiting are not read
  });

  it("reads one note at a time, however often the list changes", async () => {
    const b = new Backend();
    const store = await LocalStore.open(b);
    b.loadDelayMs = 5;
    const texts = new NoteTexts(store, b);
    await Promise.all([texts.ensure(["a", "b", "c"]), texts.ensure(["c", "d", "e"]), texts.ensure(["f"])]);
    expect(b.maxInFlight).toBe(1);
    expect(b.loads).toBe(6);
    expect([..."abcdef"].every((id) => texts.get(id) !== undefined)).toBe(true); // all read once every call resolved
    texts.stop();
  });

  it("keeps the newest text when an older read finishes last", async () => {
    const b = new Backend();
    const store = await LocalStore.open(b);
    const a = await LocalDoc.open(store, b, "a", { flushMs: 1 });
    write(a, "cũ");
    await a.flush();
    const texts = new NoteTexts(store, b, { reloadDelayMs: 1 });
    b.loadDelays = [80]; // the first read is slow
    const first = texts.ensure(["a"]);
    await sleep(10);
    write(a, "mới");
    await a.flush(); // its read starts later and finishes first
    await first;
    await sleep(40);
    expect(texts.get("a")?.text).toBe("mới");
    texts.stop();
  });

  it("skips a note that does not decrypt, so its title is still searchable", async () => {
    const b = new Backend();
    const store = await LocalStore.open(b);
    b.updates.push({ id: b.nextId++, docId: "bad", blob: new Uint8Array(60) });
    const texts = new NoteTexts(store, b);
    await texts.ensure(["bad"]);
    expect(texts.get("bad")).toBeUndefined();
    texts.stop();
  });
});

import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import * as Y from "yjs";
import { isValidDocId } from "../src/index.ts";
import {
  MAX_PREVIEW,
  MAX_TITLE,
  addNote,
  allTags,
  deriveMeta,
  listNotes,
  newNoteId,
  noteText,
  removeIfEmpty,
  removeNote,
  setPinned,
  updateMeta,
  watchRemoval,
} from "../src/notes.ts";

/** Builds a note the way the editor (Tiptap + y-prosemirror) stores it. */
function tiptapDoc(build: (f: Y.XmlFragment) => void): Y.Doc {
  const doc = new Y.Doc();
  build(doc.getXmlFragment("default"));
  return doc;
}
function el(name: string, children: (Y.XmlElement | Y.XmlText)[]): Y.XmlElement {
  const e = new Y.XmlElement(name);
  e.insert(0, children);
  return e;
}
function txt(...parts: (string | [string, Record<string, unknown>])[]): Y.XmlText {
  const t = new Y.XmlText();
  t.applyDelta(parts.map((p) => (typeof p === "string" ? { insert: p } : { insert: p[0], attributes: p[1] })));
  return t;
}

const meta = (title: string, tags: string[] = []) => ({ title, preview: "", tags });

describe("noteText", () => {
  it("reads every block as a line, lists and checklists included, without formatting", () => {
    const doc = tiptapDoc((f) =>
      f.insert(0, [
        el("heading", [txt("Tiêu đề")]),
        el("paragraph", [txt("chữ ", ["đậm", { bold: true }], " thường")]),
        el("bulletList", [el("listItem", [el("paragraph", [txt("mục một")])]), el("listItem", [el("paragraph", [txt("mục hai")])])]),
        el("taskList", [el("taskItem", [el("paragraph", [txt("việc cần làm")])])]),
        el("paragraph", [txt("dòng 1"), el("hardBreak", []), txt("dòng 2")]),
        el("paragraph", []),
        el("codeBlock", [txt("let a = 1")]),
      ]),
    );
    expect(noteText(doc).split("\n")).toEqual([
      "Tiêu đề",
      "chữ đậm thường",
      "mục một",
      "mục hai",
      "việc cần làm",
      "dòng 1",
      "dòng 2",
      "",
      "let a = 1",
    ]);
  });

  it("is empty for a new note", () => {
    expect(noteText(new Y.Doc())).toBe("");
  });
});

describe("deriveMeta", () => {
  it("takes the first line with text as the title and the rest as the preview", () => {
    expect(deriveMeta("\n  \n  Đi chợ  \nmua rau\n\ncá")).toEqual({ title: "Đi chợ", preview: "mua rau cá", tags: [] });
    expect(deriveMeta("")).toEqual({ title: "", preview: "", tags: [] });
    expect(deriveMeta("   \n\t")).toEqual({ title: "", preview: "", tags: [] });
  });

  it("cuts a long title and preview", () => {
    const m = deriveMeta(`${"a".repeat(500)}\n${"b ".repeat(500)}`);
    expect(m.title.length).toBeLessThanOrEqual(MAX_TITLE);
    expect(m.title.endsWith("…")).toBe(true);
    expect(m.preview.length).toBeLessThanOrEqual(MAX_PREVIEW);
  });

  it("finds #tags in Vietnamese, once each, in lower case", () => {
    const m = deriveMeta("Việc #Nhà\nmua #nhà và #việc-gấp, #số_2 (#ngoặc)\n#1 a#b https://x.y/#neo #");
    expect(m.tags).toEqual(["nhà", "việc-gấp", "số_2", "ngoặc"]);
  });

  it("keeps combining marks in tags (Vietnamese typed decomposed, Hindi, Thai)", () => {
    expect(deriveMeta("#vie\u0302\u0323c #किताब #ภาษา").tags).toEqual(["việc", "किताब", "ภาษา"]);
  });

  it("keeps the title on one line within the limit, and tags unique and lower case, for any text", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 400 }), (s) => {
        const m = deriveMeta(s);
        expect(m.title).not.toMatch(/\n/);
        expect(m.title.length).toBeLessThanOrEqual(MAX_TITLE);
        expect(m.preview.length).toBeLessThanOrEqual(MAX_PREVIEW);
        expect(new Set(m.tags).size).toBe(m.tags.length);
        for (const t of m.tags) expect(t).toBe(t.toLocaleLowerCase("vi"));
      }),
      { numRuns: 300 },
    );
  });
});

describe("notes index", () => {
  it("makes note ids the store accepts, never the same twice", () => {
    const ids = new Set(Array.from({ length: 1000 }, newNoteId));
    expect(ids.size).toBe(1000);
    for (const id of ids) expect(isValidDocId(id)).toBe(true);
  });

  it("lists pinned notes first, then the most recently changed", () => {
    const index = new Y.Doc();
    addNote(index, "a", 1);
    addNote(index, "b", 2);
    addNote(index, "c", 3);
    updateMeta(index, "a", meta("A"), 10);
    setPinned(index, "b", true);
    expect(listNotes(index).map((n) => n.id)).toEqual(["b", "a", "c"]);
    expect(listNotes(index)[1]).toMatchObject({ id: "a", title: "A", pinned: false, createdAt: 1, updatedAt: 10 });
  });

  it("filters by tag and counts tags", () => {
    const index = new Y.Doc();
    addNote(index, "a", 1);
    addNote(index, "b", 2);
    updateMeta(index, "a", meta("A", ["nhà", "việc"]), 3);
    updateMeta(index, "b", meta("B", ["việc"]), 4);
    expect(listNotes(index, "nhà").map((n) => n.id)).toEqual(["a"]);
    expect(listNotes(index, "việc").map((n) => n.id)).toEqual(["b", "a"]);
    expect(allTags(listNotes(index))).toEqual([
      { tag: "việc", count: 2 },
      { tag: "nhà", count: 1 },
    ]);
  });

  it("writes nothing when the title, preview and tags did not change", () => {
    const index = new Y.Doc();
    addNote(index, "a", 1);
    expect(updateMeta(index, "a", meta("A", ["x"]), 2)).toBe(true);
    let writes = 0;
    index.on("update", () => writes++);
    expect(updateMeta(index, "a", meta("A", ["x"]), 3)).toBe(false);
    expect(writes).toBe(0);
    expect(listNotes(index)[0]!.updatedAt).toBe(2);
  });

  it("adds the entry if a note was edited before it was listed", () => {
    const index = new Y.Doc();
    expect(updateMeta(index, "inbox", meta("Cũ"), 5)).toBe(true);
    expect(listNotes(index)).toEqual([
      { id: "inbox", title: "Cũ", preview: "", tags: [], pinned: false, createdAt: 5, updatedAt: 5 },
    ]);
  });

  it("removes a note from the list", () => {
    const index = new Y.Doc();
    addNote(index, "a", 1);
    addNote(index, "b", 2);
    removeNote(index, "a");
    expect(listNotes(index).map((n) => n.id)).toEqual(["b"]);
  });

  it("keeps both changes when two windows change the same note at once", () => {
    const one = new Y.Doc();
    addNote(one, "a", 1);
    const two = new Y.Doc();
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    setPinned(one, "a", true);
    updateMeta(two, "a", meta("Tiêu đề mới"), 9);
    Y.applyUpdate(one, Y.encodeStateAsUpdate(two));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    for (const d of [one, two]) expect(listNotes(d)[0]).toMatchObject({ title: "Tiêu đề mới", pinned: true, updatedAt: 9 });
  });

  it("leaves a note on the list when the list already has its text from another window", () => {
    const index = new Y.Doc();
    addNote(index, "a", 1);
    addNote(index, "b", 1);
    updateMeta(index, "b", meta("Có chữ"), 2);
    expect(removeIfEmpty(index, "a")).toBe(true);
    expect(removeIfEmpty(index, "b")).toBe(false);
    expect(removeIfEmpty(index, "missing")).toBe(false);
    expect(listNotes(index).map((n) => n.id)).toEqual(["b"]);
  });

  it("puts a note back when one window removes it while another types its first words", () => {
    const one = new Y.Doc();
    addNote(one, "x", 1);
    const two = new Y.Doc();
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    // Window two keeps the entry of the note it has open; its text is "Hello".
    const stop = watchRemoval(two, "x", () => updateMeta(two, "x", meta("Hello"), 3));
    removeIfEmpty(one, "x"); // window one still sees the note empty
    updateMeta(two, "x", meta("Hello"), 2);
    Y.applyUpdate(one, Y.encodeStateAsUpdate(two));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    Y.applyUpdate(one, Y.encodeStateAsUpdate(two));
    for (const d of [one, two]) expect(listNotes(d).map((n) => n.title)).toEqual(["Hello"]);
    stop();
    removeNote(two, "x");
    expect(listNotes(two)).toEqual([]);
  });

  it("skips entries it cannot read instead of failing the whole list", () => {
    const index = new Y.Doc();
    addNote(index, "ok", 1);
    const notes = index.getMap("notes");
    notes.set("plain", "not a map");
    const odd = new Y.Map<unknown>();
    notes.set("odd", odd);
    odd.set("title", 42);
    odd.set("tags", "x");
    const list = listNotes(index);
    expect(list.map((n) => n.id).sort()).toEqual(["odd", "ok"]);
    expect(list.find((n) => n.id === "odd")).toMatchObject({ title: "", tags: [], pinned: false, updatedAt: 0 });
  });
});

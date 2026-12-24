/** Marks each #tag in sight, the same ones the list files the note under. Nothing is stored. */
import { Extension } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { findTags } from "@ghichu/local-store/notes";

/** The tags of one paragraph, heading… that starts at `pos`. */
function marksIn(block: Node, pos: number): Decoration[] {
  // One character for anything that is not text keeps the places in line with the document.
  const text = block.textBetween(0, block.content.size, undefined, "\n");
  return [...findTags(text)].map(({ at, length }) =>
    Decoration.inline(pos + 1 + at, pos + 1 + at + length, { class: "hashtag" }),
  );
}

export function markTags(doc: Node): DecorationSet {
  const marks: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return;
    marks.push(...marksIn(node, pos));
    return false;
  });
  return DecorationSet.create(doc, marks);
}

/** After an edit: only what it touched is read again, or typing in a very long note would lag. */
export function remarkTags(tr: Transaction, before: DecorationSet): DecorationSet {
  let from = Infinity;
  let to = -1;
  tr.mapping.maps.forEach((map, i) => {
    const later = tr.mapping.slice(i + 1);
    map.forEach((_oldStart, _oldEnd, start, end) => {
      from = Math.min(from, later.map(start, -1));
      to = Math.max(to, later.map(end, 1));
    });
  });
  let marks = before.map(tr.mapping, tr.doc);
  if (to < 0) return marks;
  // One further on each side: an edit at the very edge of a block, or that joined two.
  tr.doc.nodesBetween(Math.max(0, from - 1), Math.min(tr.doc.content.size, to + 1), (node, pos) => {
    if (!node.isTextblock) return;
    marks = marks.remove(marks.find(pos + 1, pos + 1 + node.content.size)).add(tr.doc, marksIn(node, pos));
    return false;
  });
  return marks;
}

const KEY = new PluginKey<DecorationSet>("tags");
export const TagMarks = Extension.create({
  name: "tagMarks",
  addProseMirrorPlugins: () => [
    new Plugin<DecorationSet>({
      key: KEY,
      state: {
        init: (_, state) => markTags(state.doc),
        apply: (tr, marks) => (tr.docChanged ? remarkTags(tr, marks) : marks),
      },
      props: { decorations: (state) => KEY.getState(state) },
    }),
  ],
});

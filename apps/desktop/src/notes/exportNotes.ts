/**
 * "Xuất ra .md": every note not in the trash, as one Markdown file each, into a new folder
 * inside the folder the user picks. The text is decrypted here, in memory; Rust only writes
 * the files (and makes their names).
 */
import { invoke } from "@tauri-apps/api/core";
import * as Y from "yjs";
import { yXmlFragmentToProsemirrorJSON } from "@tiptap/y-tiptap";
import type { Notebook } from "@ghichu/local-store/notebook";
import { listNotes } from "@ghichu/local-store/notes";
import { toMarkdown, type PMNode } from "@ghichu/local-store/markdown";
import { getStore } from "../local/store";

export interface Exported {
  dir: string;
  count: number;
  /** Notes that could not be read (left out). */
  failed: number;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "Ghi chú 2026-12-21 15h30" */
function folderName(d: Date): string {
  return `Ghi chú ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}h${pad(d.getMinutes())}`;
}

/** null when the user cancelled the folder picker. Throws an error code if writing failed. */
export async function exportNotes(nb: Notebook): Promise<Exported | null> {
  if (!(await invoke<boolean>("export_pick_folder"))) return null;
  // What was typed here in the last moment: into the store first.
  nb.syncAll(false);
  await nb.flushAll();
  const store = await getStore();
  const files: { title: string; markdown: string }[] = [];
  let failed = 0;
  for (const entry of listNotes(nb.index.doc)) {
    try {
      const loaded = await store.loadDoc(entry.id);
      const doc = new Y.Doc();
      doc.transact(() => {
        for (const u of [...(loaded.snapshot ? [loaded.snapshot] : []), ...loaded.updates]) Y.applyUpdate(doc, u);
      });
      const markdown = toMarkdown(yXmlFragmentToProsemirrorJSON(doc.getXmlFragment("default")) as PMNode);
      doc.destroy();
      if (markdown !== "") files.push({ title: entry.title, markdown });
    } catch {
      failed += 1;
    }
  }
  const out = await invoke<{ dir: string; count: number }>("export_write", { folder: folderName(new Date()), files });
  return { ...out, failed };
}

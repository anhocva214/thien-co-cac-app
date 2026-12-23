/** The Rust core's storage commands (src-tauri/src/lib.rs) as a LocalStore backend. */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { fromBase64, toBase64 } from "@ghichu/crypto";
import type { AppendedBlob, LoadedBlobs, StoreBackend, UpdateFeed } from "@ghichu/local-store";

interface LoadOut {
  snapshot: string | null;
  updates: { id: number; blob: string }[];
}

interface DocUpdated {
  docId: string;
  id: number;
  blob: string;
}

export const tauriBackend: StoreBackend = {
  async localKey() {
    return fromBase64(await invoke<string>("local_key"));
  },
  append(docId, blob) {
    return invoke<number>("store_append", { docId, blob: toBase64(blob) });
  },
  async load(docId): Promise<LoadedBlobs> {
    const out = await invoke<LoadOut>("store_load", { docId });
    return {
      snapshot: out.snapshot === null ? null : fromBase64(out.snapshot),
      updates: out.updates.map((u) => ({ id: u.id, blob: fromBase64(u.blob) })),
    };
  },
  async compact(docId, blob, uptoId) {
    await invoke("store_compact", { docId, blob: toBase64(blob), uptoId });
  },
  async purge(docId) {
    await invoke("store_purge", { docId });
  },
  async keyCheckGet() {
    const out = await invoke<string | null>("key_check_get");
    return out === null ? null : fromBase64(out);
  },
  async keyCheckSet(blob) {
    await invoke("key_check_set", { blob: toBase64(blob) });
  },
};

type Listener = (e: AppendedBlob) => void;
const listeners = new Set<Listener>();
let listening: Promise<unknown> | null = null;

/**
 * The `doc-updated` event the Rust core sends every window after each append. One Tauri
 * listener serves the whole window: syncing opens every note, and each would decode every blob.
 */
export const tauriFeed: UpdateFeed = {
  async subscribe(listener) {
    // Its own function each time, so the same one subscribed twice is still two.
    const own: Listener = (e) => listener(e);
    listeners.add(own);
    listening ??= listen<DocUpdated>("doc-updated", ({ payload }) => {
      const e = { docId: payload.docId, id: payload.id, blob: fromBase64(payload.blob) };
      for (const l of [...listeners]) {
        try {
          l(e);
        } catch {
          console.error("a doc-updated listener failed"); // the others still hear of it
        }
      }
    });
    try {
      await listening;
    } catch (e) {
      listening = null;
      listeners.delete(own);
      throw e;
    }
    return () => listeners.delete(own);
  },
};

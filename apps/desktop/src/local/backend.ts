/** The Rust core's storage commands (src-tauri/src/lib.rs) as a LocalStore backend. */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { fromBase64, toBase64 } from "@ghichu/crypto";
import type { LoadedBlobs, StoreBackend, UpdateFeed } from "@ghichu/local-store";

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

/** The `doc-updated` event the Rust core sends every window after each append. */
export const tauriFeed: UpdateFeed = {
  subscribe(listener) {
    return listen<DocUpdated>("doc-updated", ({ payload }) =>
      listener({ docId: payload.docId, id: payload.id, blob: fromBase64(payload.blob) }),
    );
  },
};

import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import sodium from "libsodium-wrappers";
import { LocalStore, LocalStoreError, type Bytes, type LoadedBlobs, type StoreBackend } from "../src/index.ts";

/** Same rules as the Rust store (apps/desktop/src-tauri/src/store.rs), in memory. */
class MemoryBackend implements StoreBackend {
  key: Bytes;
  nextId = 1;
  updates: { id: number; docId: string; blob: Bytes }[] = [];
  snapshots = new Map<string, { blob: Bytes; uptoId: number }>();
  keyCheck: Bytes | null = null;
  /** Lets a test write the key check "from another window" between get and set. */
  beforeKeyCheckSet: (() => void) | null = null;

  constructor(key?: Bytes) {
    this.key = key ?? sodium.randombytes_buf(32);
  }
  async localKey() {
    return this.key;
  }
  async append(docId: string, blob: Bytes) {
    const id = this.nextId++;
    this.updates.push({ id, docId, blob: blob.slice() });
    return id;
  }
  async load(docId: string): Promise<LoadedBlobs> {
    return {
      snapshot: this.snapshots.get(docId)?.blob ?? null,
      updates: this.updates.filter((u) => u.docId === docId).map((u) => ({ id: u.id, blob: u.blob })),
    };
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
    this.beforeKeyCheckSet?.();
    if (this.keyCheck) throw "key_check_exists";
    this.keyCheck = blob.slice();
  }
  /** Everything the backend holds, as one byte string, to search for plaintext. */
  allBytes(): Bytes {
    const parts = [...this.updates.map((u) => u.blob), ...[...this.snapshots.values()].map((s) => s.blob)];
    if (this.keyCheck) parts.push(this.keyCheck);
    return Uint8Array.from(parts.flatMap((p) => [...p]));
  }
}

const text = (s: string) => new TextEncoder().encode(s);

function contains(hay: Bytes, needle: Bytes): boolean {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(LocalStoreError);
    return (e as LocalStoreError).code;
  }
  return "no error";
}

describe("LocalStore", () => {
  it("round-trips updates and snapshots, and compaction keeps later updates", async () => {
    await sodium.ready;
    const backend = new MemoryBackend();
    const store = await LocalStore.open(backend);
    await store.appendUpdate("a", text("u1"));
    const u2 = await store.appendUpdate("a", text("u2"));
    await store.appendUpdate("b", text("other"));
    await store.appendUpdate("a", text("u3"));

    let a = await store.loadDoc("a");
    expect(a.snapshot).toBeNull();
    expect(a.updates.map((u) => new TextDecoder().decode(u))).toEqual(["u1", "u2", "u3"]);

    await store.compact("a", text("snap of u1+u2"), u2);
    a = await store.loadDoc("a");
    expect(new TextDecoder().decode(a.snapshot!)).toBe("snap of u1+u2");
    expect(a.updates.map((u) => new TextDecoder().decode(u))).toEqual(["u3"]);
    expect(a.lastId).toBeGreaterThan(u2);
    expect((await store.loadDoc("b")).updates).toHaveLength(1);
    expect(await store.loadDoc("empty")).toEqual({ snapshot: null, updates: [], lastId: 0 });
  });

  it("keeps no readable text in what the backend stores", async () => {
    await sodium.ready;
    const backend = new MemoryBackend();
    const store = await LocalStore.open(backend);
    const secret = text("Mật khẩu wifi nhà: hoa-sen-2026");
    const u = await store.appendUpdate("note1", secret);
    await store.appendUpdate("note1", text("ghi chú thứ hai"));
    await store.compact("note1", Uint8Array.from([...secret, ...text(" và snapshot")]), u);
    const all = backend.allBytes();
    for (const needle of ["hoa-sen-2026", "wifi", "ghi chú", "snapshot", "key check"]) {
      expect(contains(all, text(needle)), needle).toBe(false);
    }
  });

  it("refuses a wrong local key before reading or writing anything", async () => {
    await sodium.ready;
    const backend = new MemoryBackend();
    const store = await LocalStore.open(backend);
    await store.appendUpdate("a", text("hello"));
    const before = backend.updates.length;

    backend.key = sodium.randombytes_buf(32);
    expect(await code(LocalStore.open(backend))).toBe("wrong_key");
    expect(backend.updates.length).toBe(before);

    backend.key = new Uint8Array(31);
    expect(await code(LocalStore.open(backend))).toBe("key_invalid");
  });

  it("passes the platform's key errors through", async () => {
    await sodium.ready;
    const backend = new MemoryBackend();
    backend.localKey = async () => {
      throw "key_missing";
    };
    expect(await code(LocalStore.open(backend))).toBe("key_missing");
    backend.localKey = async () => {
      throw new Error("C:\\Users\\someone\\secret path");
    };
    expect(await code(LocalStore.open(backend))).toBe("storage_error");
  });

  it("accepts a key check another window wrote first, and only if it matches", async () => {
    await sodium.ready;
    const key = sodium.randombytes_buf(32);
    const backend = new MemoryBackend(key);
    const other = new MemoryBackend(key);
    await LocalStore.open(other);
    backend.beforeKeyCheckSet = () => {
      backend.keyCheck = other.keyCheck;
    };
    await expect(LocalStore.open(backend)).resolves.toBeInstanceOf(LocalStore);

    const stranger = new MemoryBackend();
    await LocalStore.open(stranger);
    const raced = new MemoryBackend();
    raced.beforeKeyCheckSet = () => {
      raced.keyCheck = stranger.keyCheck;
    };
    expect(await code(LocalStore.open(raced))).toBe("wrong_key");
  });

  it("fails loudly on a blob that was tampered with, moved, or relabelled", async () => {
    await sodium.ready;
    const backend = new MemoryBackend();
    const store = await LocalStore.open(backend);
    const id = await store.appendUpdate("a", text("x"));
    await store.appendUpdate("b", text("y"));

    // Flipped bit.
    const orig = backend.updates[0]!.blob.slice();
    backend.updates[0]!.blob[30]! ^= 1;
    expect(await code(store.loadDoc("a"))).toBe("corrupt");
    backend.updates[0]!.blob = orig;

    // Moved to another document.
    backend.updates[0]!.docId = "b";
    expect(await code(store.loadDoc("b"))).toBe("corrupt");
    backend.updates[0]!.docId = "a";

    // An update presented as a snapshot.
    backend.snapshots.set("a", { blob: orig, uptoId: id });
    expect(await code(store.loadDoc("a"))).toBe("corrupt");
    backend.snapshots.delete("a");

    // Truncated, and an unknown format version.
    backend.updates[0]!.blob = orig.subarray(0, 20);
    expect(await code(store.loadDoc("a"))).toBe("corrupt");
    backend.updates[0]!.blob = Uint8Array.from([2, ...orig.subarray(1)]);
    expect(await code(store.loadDoc("a"))).toBe("corrupt");
  });

  it("refuses bad document ids before calling the backend", async () => {
    await sodium.ready;
    const backend = new MemoryBackend();
    const store = await LocalStore.open(backend);
    for (const bad of ["", "a/b", "../x", "é", "x".repeat(65)]) {
      expect(await code(store.appendUpdate(bad, text("x"))), bad).toBe("invalid_doc_id");
      expect(await code(store.loadDoc(bad)), bad).toBe("invalid_doc_id");
    }
    expect(backend.updates).toHaveLength(0);
    expect(await code(store.compact("a", text("s"), 0))).toBe("unknown_update");
  });

  it("round-trips arbitrary bytes (property)", async () => {
    await sodium.ready;
    const store = await LocalStore.open(new MemoryBackend());
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ minLength: 0, maxLength: 2048 }), fc.stringMatching(/^[A-Za-z0-9_-]{1,64}$/), async (bytes, docId) => {
        await store.appendUpdate(docId, bytes);
        const loaded = await store.loadDoc(docId);
        expect(loaded.updates[loaded.updates.length - 1]).toEqual(bytes);
      }),
      { numRuns: 200 },
    );
  });
});

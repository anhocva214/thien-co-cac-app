/**
 * Encrypted local storage for notes, on top of a backend that only stores bytes (the
 * desktop's Rust core, or a fake in tests). The backend never sees plaintext.
 *
 * Every blob is XChaCha20-Poly1305 under the local key, with associated data binding it to
 * its kind (update, snapshot, key check) and its document id. A blob moved to another
 * document, or an update passed off as a snapshot, fails to decrypt.
 *
 * Blob layout: version (1 byte) || nonce (24) || ciphertext.
 *
 * Not covered, by design: someone who can write the database file can delete or replay
 * blobs of the same document. Yjs updates are idempotent and order-free, so a replay
 * changes nothing; a deletion loses those edits. Both need write access to the user's
 * profile, which already means full control of the account.
 */
import sodium from "libsodium-wrappers";

export type Bytes = Uint8Array;

export interface LoadedBlobs {
  snapshot: Bytes | null;
  /** In write order. */
  updates: { id: number; blob: Bytes }[];
}

/** What the platform provides. Error codes from it are passed through as LocalStoreError. */
export interface StoreBackend {
  localKey(): Promise<Bytes>;
  append(docId: string, blob: Bytes): Promise<number>;
  load(docId: string): Promise<LoadedBlobs>;
  compact(docId: string, blob: Bytes, uptoId: number): Promise<void>;
  /** Deletes every stored blob of the document, for good. */
  purge?(docId: string): Promise<void>;
  keyCheckGet(): Promise<Bytes | null>;
  keyCheckSet(blob: Bytes): Promise<void>;
}

/** An update some window just appended, as the backend announces it to every window. */
export interface AppendedBlob {
  docId: string;
  id: number;
  blob: Bytes;
}

/** Tells every window about each append, the appending window included. */
export interface UpdateFeed {
  /** Resolves once listening, so nothing appended after it resolves is missed. */
  subscribe(listener: (e: AppendedBlob) => void): Promise<() => void>;
}

export type LocalStoreErrorCode =
  | "wrong_key"
  | "corrupt"
  | "invalid_doc_id"
  | "key_check_exists"
  | (string & {});

export class LocalStoreError extends Error {
  readonly code: LocalStoreErrorCode;
  constructor(code: LocalStoreErrorCode) {
    super(code);
    this.name = "LocalStoreError";
    this.code = code;
  }
}

export interface LoadedDoc {
  snapshot: Bytes | null;
  updates: Bytes[];
  /** Id of the last update returned (0 if none): pass it to `compact`. */
  lastId: number;
}

type Kind = "update" | "snapshot" | "key-check";

const BLOB_VERSION = 1;
const DOMAIN = "ghichu/local/v1";
const KEY_CHECK_DOC = "-";
const KEY_CHECK_PLAINTEXT = new TextEncoder().encode("ghichu local key check v1");
const DOC_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const encoder = new TextEncoder();

export function isValidDocId(docId: string): boolean {
  return DOC_ID_RE.test(docId);
}

function checkDocId(docId: string): void {
  if (!isValidDocId(docId)) throw new LocalStoreError("invalid_doc_id");
}

function aad(kind: Kind, docId: string): Bytes {
  const parts = [encoder.encode(DOMAIN), encoder.encode(kind), encoder.encode(docId)];
  const out = new Uint8Array(parts.reduce((n, p) => n + 4 + p.length, 0));
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const p of parts) {
    view.setUint32(offset, p.length, false);
    out.set(p, offset + 4);
    offset += 4 + p.length;
  }
  return out;
}

function seal(key: Bytes, kind: Kind, docId: string, plaintext: Bytes): Bytes {
  const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, aad(kind, docId), null, nonce, key);
  const out = new Uint8Array(1 + nonce.length + ct.length);
  out[0] = BLOB_VERSION;
  out.set(nonce, 1);
  out.set(ct, 1 + nonce.length);
  return out;
}

function open(key: Bytes, kind: Kind, docId: string, blob: Bytes): Bytes {
  const n = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  if (blob.length < 1 + n + sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES || blob[0] !== BLOB_VERSION) {
    throw new LocalStoreError("corrupt");
  }
  try {
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, blob.subarray(1 + n), aad(kind, docId), blob.subarray(1, 1 + n), key);
  } catch {
    throw new LocalStoreError("corrupt");
  }
}

function asStoreError(e: unknown): LocalStoreError {
  if (e instanceof LocalStoreError) return e;
  // Tauri rejects with the code string the Rust side returned.
  return new LocalStoreError(typeof e === "string" && /^[a-z_]{1,40}$/.test(e) ? e : "storage_error");
}

async function call<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    throw asStoreError(e);
  }
}

export class LocalStore {
  private constructor(
    private readonly backend: StoreBackend,
    private readonly key: Bytes,
  ) {}

  /**
   * Gets the local key and checks it against the database before anything is read or
   * written. A wrong key fails here with `wrong_key`, so it can never write data that the
   * right key would then fail to read.
   */
  static async open(backend: StoreBackend): Promise<LocalStore> {
    await sodium.ready;
    const key = await call(() => backend.localKey());
    if (key.length !== sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES) throw new LocalStoreError("key_invalid");
    let check = await call(() => backend.keyCheckGet());
    if (check === null) {
      try {
        await call(() => backend.keyCheckSet(seal(key, "key-check", KEY_CHECK_DOC, KEY_CHECK_PLAINTEXT)));
      } catch (e) {
        // Another window wrote it first: verify against theirs like any other start.
        if (!(e instanceof LocalStoreError && e.code === "key_check_exists")) throw e;
      }
      check = await call(() => backend.keyCheckGet());
      if (check === null) throw new LocalStoreError("storage_error");
    }
    let plain: Bytes;
    try {
      plain = open(key, "key-check", KEY_CHECK_DOC, check);
    } catch {
      throw new LocalStoreError("wrong_key");
    }
    if (!sodium.memcmp(plain, KEY_CHECK_PLAINTEXT)) throw new LocalStoreError("wrong_key");
    return new LocalStore(backend, key);
  }

  async appendUpdate(docId: string, update: Bytes): Promise<number> {
    checkDocId(docId);
    return call(() => this.backend.append(docId, seal(this.key, "update", docId, update)));
  }

  /**
   * Fails with `corrupt` if any blob does not decrypt, rather than skipping it: a skipped
   * update would be dropped for good by the next compaction.
   */
  async loadDoc(docId: string): Promise<LoadedDoc> {
    checkDocId(docId);
    const raw = await call(() => this.backend.load(docId));
    return {
      snapshot: raw.snapshot === null ? null : open(this.key, "snapshot", docId, raw.snapshot),
      updates: raw.updates.map((u) => open(this.key, "update", docId, u.blob)),
      lastId: raw.updates.length ? raw.updates[raw.updates.length - 1]!.id : 0,
    };
  }

  /**
   * Stores `snapshot` as covering every update up to and including `uptoId`, and drops
   * those updates.
   *
   * `snapshot` must be built from a `loadDoc` result and `uptoId` must be that result's
   * `lastId`. Never pass an id returned by this window's own `appendUpdate`: another window
   * may have appended updates with smaller ids that this window has not merged yet, and they
   * would be dropped without being in the snapshot.
   */
  async compact(docId: string, snapshot: Bytes, uptoId: number): Promise<void> {
    checkDocId(docId);
    if (!Number.isSafeInteger(uptoId) || uptoId < 1) throw new LocalStoreError("unknown_update");
    await call(() => this.backend.compact(docId, seal(this.key, "snapshot", docId, snapshot), uptoId));
  }

  /** Deletes the document's data from the store, for good (the trash, after 30 days). */
  async purgeDoc(docId: string): Promise<void> {
    checkDocId(docId);
    const purge = this.backend.purge?.bind(this.backend);
    if (!purge) throw new LocalStoreError("storage_error");
    await call(() => purge(docId));
  }

  /**
   * A small value kept under `id`, encrypted like a document; each write replaces the last.
   * For one writer at a time (the sync position of a note), and never for a document's id.
   */
  async putRecord(id: string, value: Bytes): Promise<void> {
    const at = await this.appendUpdate(id, value);
    await this.compact(id, value, at);
  }

  async getRecord(id: string): Promise<Bytes | null> {
    const { snapshot, updates } = await this.loadDoc(id);
    return updates[updates.length - 1] ?? snapshot; // an update is left only if the app died inside putRecord
  }

  /**
   * Calls `onUpdate` with each update appended to `docId` from now on, by any window. A blob
   * that does not decrypt goes to `onCorrupt` instead and is not applied.
   */
  async watchDoc(
    feed: UpdateFeed,
    docId: string,
    onUpdate: (update: Bytes, id: number) => void,
    onCorrupt: (e: LocalStoreError) => void,
  ): Promise<() => void> {
    checkDocId(docId);
    return feed.subscribe((e) => {
      if (e.docId !== docId) return;
      let update: Bytes;
      try {
        update = open(this.key, "update", docId, e.blob);
      } catch (err) {
        onCorrupt(asStoreError(err));
        return;
      }
      onUpdate(update, e.id);
    });
  }
}

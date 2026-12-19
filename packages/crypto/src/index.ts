/**
 * End-to-end encryption primitives for notes.
 *
 * Only libsodium high-level constructions are used:
 * - XChaCha20-Poly1305 (AEAD) for note content, keyed by a per-note document key.
 * - Ed25519 detached signatures so the relay (and peers) can check who wrote an update
 *   without being able to read it.
 * - Sealed boxes (X25519) to hand a document key to another member.
 *
 * The header (protocol version, note id, snapshot id, clock, signer) is bound as AEAD
 * associated data and covered by the signature, so the server cannot move a ciphertext
 * to another note, replay it under another clock, or re-attribute it.
 */
import sodium from "libsodium-wrappers";

export const PROTOCOL_VERSION = 1;

const UPDATE_SIG_DOMAIN = "ghichu/update/v1";
const RELAY_AUTH_DOMAIN = "ghichu/relay-auth/v1";
const MAX_ID_LENGTH = 128;

export type Bytes = Uint8Array;

export interface KeyPair {
  publicKey: Bytes;
  privateKey: Bytes;
}

export interface UpdateHeader {
  version: number;
  noteId: string;
  snapshotId: string;
  /** Strictly increasing per signer per note; the relay rejects anything not newer. */
  clock: number;
  signerPublicKey: Bytes;
}

export interface SealedUpdate extends UpdateHeader {
  nonce: Bytes;
  ciphertext: Bytes;
  signature: Bytes;
}

export class CryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CryptoError";
  }
}

let readyPromise: Promise<void> | null = null;

/** Must be awaited once before any other function in this module is used. */
export function initCrypto(): Promise<void> {
  readyPromise ??= sodium.ready;
  return readyPromise;
}

export function generateSigningKeyPair(): KeyPair {
  const kp = sodium.crypto_sign_keypair();
  return { publicKey: kp.publicKey, privateKey: kp.privateKey };
}

export function generateBoxKeyPair(): KeyPair {
  const kp = sodium.crypto_box_keypair();
  return { publicKey: kp.publicKey, privateKey: kp.privateKey };
}

export function generateDocKey(): Bytes {
  return sodium.crypto_aead_xchacha20poly1305_ietf_keygen();
}

export function randomId(byteLength = 16): string {
  return toBase64(sodium.randombytes_buf(byteLength));
}

export function toBase64(bytes: Bytes): string {
  return sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING);
}

export function fromBase64(text: string): Bytes {
  try {
    return sodium.from_base64(text, sodium.base64_variants.URLSAFE_NO_PADDING);
  } catch {
    throw new CryptoError("invalid base64");
  }
}

export function bytesEqual(a: Bytes, b: Bytes): boolean {
  return a.length === b.length && sodium.memcmp(a, b);
}

const encoder = new TextEncoder();

/** Length-prefixed concatenation: unambiguous, and easy to reproduce in Rust later. */
function lengthPrefixed(parts: Bytes[]): Bytes {
  const total = parts.reduce((n, p) => n + 4 + p.length, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const part of parts) {
    view.setUint32(offset, part.length, false);
    offset += 4;
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u64(value: number): Bytes {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), false);
  return out;
}

function assertHeader(h: UpdateHeader): void {
  if (h.version !== PROTOCOL_VERSION) throw new CryptoError("unsupported protocol version");
  if (!h.noteId || h.noteId.length > MAX_ID_LENGTH) throw new CryptoError("invalid noteId");
  if (!h.snapshotId || h.snapshotId.length > MAX_ID_LENGTH) throw new CryptoError("invalid snapshotId");
  if (!Number.isSafeInteger(h.clock) || h.clock < 0) throw new CryptoError("invalid clock");
  if (h.signerPublicKey.length !== sodium.crypto_sign_PUBLICKEYBYTES) {
    throw new CryptoError("invalid signer public key");
  }
}

export function encodeHeader(h: UpdateHeader): Bytes {
  assertHeader(h);
  return lengthPrefixed([
    u64(h.version),
    encoder.encode(h.noteId),
    encoder.encode(h.snapshotId),
    u64(h.clock),
    h.signerPublicKey,
  ]);
}

function signedBytes(header: UpdateHeader, nonce: Bytes, ciphertext: Bytes): Bytes {
  return lengthPrefixed([encoder.encode(UPDATE_SIG_DOMAIN), encodeHeader(header), nonce, ciphertext]);
}

export function sealUpdate(
  plaintext: Bytes,
  header: Omit<UpdateHeader, "version" | "signerPublicKey">,
  docKey: Bytes,
  signer: KeyPair,
): SealedUpdate {
  const fullHeader: UpdateHeader = {
    version: PROTOCOL_VERSION,
    ...header,
    signerPublicKey: signer.publicKey,
  };
  const aad = encodeHeader(fullHeader);
  const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, aad, null, nonce, docKey);
  const signature = sodium.crypto_sign_detached(signedBytes(fullHeader, nonce, ciphertext), signer.privateKey);
  return { ...fullHeader, nonce, ciphertext, signature };
}

/** Checks authorship only (no key needed); this is what the relay can verify. */
export function verifyUpdateSignature(u: SealedUpdate): boolean {
  try {
    if (u.signature.length !== sodium.crypto_sign_BYTES) return false;
    return sodium.crypto_sign_verify_detached(u.signature, signedBytes(u, u.nonce, u.ciphertext), u.signerPublicKey);
  } catch {
    return false;
  }
}

/**
 * Verifies and decrypts an update. Throws CryptoError if the update belongs to another
 * note/snapshot, is not correctly signed, or was modified in any way.
 */
export function openUpdate(
  u: SealedUpdate,
  expected: { noteId: string; snapshotId: string },
  docKey: Bytes,
): Bytes {
  if (u.noteId !== expected.noteId || u.snapshotId !== expected.snapshotId) {
    throw new CryptoError("update does not belong to this note");
  }
  if (!verifyUpdateSignature(u)) throw new CryptoError("bad signature");
  try {
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, u.ciphertext, encodeHeader(u), u.nonce, docKey);
  } catch {
    throw new CryptoError("decryption failed");
  }
}

/** Encrypts a document key for one recipient (anonymous sender; authenticity comes later). */
export function wrapDocKey(docKey: Bytes, recipientBoxPublicKey: Bytes): Bytes {
  return sodium.crypto_box_seal(docKey, recipientBoxPublicKey);
}

export function unwrapDocKey(wrapped: Bytes, recipient: KeyPair): Bytes {
  try {
    return sodium.crypto_box_seal_open(wrapped, recipient.publicKey, recipient.privateKey);
  } catch {
    throw new CryptoError("cannot unwrap document key");
  }
}

function challengeBytes(challenge: Bytes): Bytes {
  return lengthPrefixed([encoder.encode(RELAY_AUTH_DOMAIN), challenge]);
}

/** Proves possession of the signing key to the relay. Domain-separated from update signatures. */
export function signChallenge(challenge: Bytes, signer: KeyPair): Bytes {
  return sodium.crypto_sign_detached(challengeBytes(challenge), signer.privateKey);
}

export function verifyChallenge(challenge: Bytes, signature: Bytes, publicKey: Bytes): boolean {
  try {
    if (signature.length !== sodium.crypto_sign_BYTES) return false;
    if (publicKey.length !== sodium.crypto_sign_PUBLICKEYBYTES) return false;
    return sodium.crypto_sign_verify_detached(signature, challengeBytes(challenge), publicKey);
  } catch {
    return false;
  }
}

export function randomChallenge(): Bytes {
  return sodium.randombytes_buf(32);
}

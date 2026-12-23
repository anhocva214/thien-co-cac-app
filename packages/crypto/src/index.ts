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
import { CryptoError } from "./errors.ts";

export { CryptoError };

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

/* ------------------------------------------------------------------------------------------
 * Account keys
 *
 * masterKey (32 random bytes) is the root secret of an account. It never leaves a client
 * in the clear. The server stores it twice, wrapped:
 *   - under a key derived from the OPAQUE export key (changes when the password changes),
 *   - under a key derived from the 24-word recovery phrase (never changes).
 * The account's identity keys are derived from masterKey, so any device that can unwrap
 * masterKey has them. Each device has its own signing key, certified by the identity key.
 * ---------------------------------------------------------------------------------------- */

const MASTER_WRAP_DOMAIN = "ghichu/master-wrap/v1";
const IDENTITY_SIGN_DOMAIN = "ghichu/identity-sign/v1";
const IDENTITY_BOX_DOMAIN = "ghichu/identity-box/v1";
const DEVICE_CERT_DOMAIN = "ghichu/device-cert/v1";
const ACCOUNT_PROOF_DOMAIN = "ghichu/account-proof/v1";
const PASSWORD_WRAP_DOMAIN = "ghichu/password-wrap/v1";
const RECOVERY_WRAP_DOMAIN = "ghichu/recovery-wrap/v1";

export type WrapPurpose = "password" | "recovery";

export interface AccountKeys {
  masterKey: Bytes;
  identitySign: KeyPair;
  identityBox: KeyPair;
}

function subkey(secret: Bytes, domain: string): Bytes {
  if (secret.length < 16 || secret.length > 64) throw new CryptoError("invalid key material");
  return sodium.crypto_generichash(32, encoder.encode(domain), secret);
}

/** Wrapping key from the OPAQUE export key (64 bytes, stable for a given password). */
export function passwordWrapKey(opaqueExportKey: Bytes): Bytes {
  return subkey(opaqueExportKey, PASSWORD_WRAP_DOMAIN);
}

/** Wrapping key from the 32 bytes of entropy behind the 24-word recovery phrase. */
export function recoveryWrapKey(recoveryEntropy: Bytes): Bytes {
  if (recoveryEntropy.length !== 32) throw new CryptoError("invalid recovery entropy");
  return subkey(recoveryEntropy, RECOVERY_WRAP_DOMAIN);
}

export function deriveAccountKeys(masterKey: Bytes): AccountKeys {
  if (masterKey.length !== 32) throw new CryptoError("invalid master key");
  const sign = sodium.crypto_sign_seed_keypair(subkey(masterKey, IDENTITY_SIGN_DOMAIN));
  const box = sodium.crypto_box_seed_keypair(subkey(masterKey, IDENTITY_BOX_DOMAIN));
  return {
    masterKey,
    identitySign: { publicKey: sign.publicKey, privateKey: sign.privateKey },
    identityBox: { publicKey: box.publicKey, privateKey: box.privateKey },
  };
}

const NOTE_ID_DOMAIN = "ghichu/note-id/v1";
const NOTE_KEY_DOMAIN = "ghichu/note-key/v1";

/**
 * The server-side id and the document key of one of the account's own notes, from its id on
 * the device. Derived, not random, for two reasons:
 * - Devices need no agreement: whichever device uploads a note first, the others find the
 *   same id and key. The server sees ids that say nothing about the note.
 * - The key does not come from the server. A key read back from the server's sealed copy could
 *   be one the server made itself (anyone can seal to a public key), and new text would then
 *   be encrypted for it.
 * One note's key tells nothing about another's, so a single key can be shared later.
 */
export function deriveNoteSecrets(masterKey: Bytes, localId: string): { noteId: string; docKey: Bytes } {
  if (masterKey.length !== 32) throw new CryptoError("invalid master key");
  if (!localId || localId.length > MAX_ID_LENGTH) throw new CryptoError("invalid noteId");
  const derive = (domain: string) =>
    sodium.crypto_generichash(32, lengthPrefixed([encoder.encode(domain), encoder.encode(localId)]), masterKey);
  return { noteId: toBase64(derive(NOTE_ID_DOMAIN).subarray(0, 24)), docKey: derive(NOTE_KEY_DOMAIN) };
}

export function generateMasterKey(): Bytes {
  return sodium.randombytes_buf(32);
}

function wrapAad(accountId: string, purpose: WrapPurpose): Bytes {
  if (!accountId || accountId.length > MAX_ID_LENGTH) throw new CryptoError("invalid accountId");
  return lengthPrefixed([encoder.encode(MASTER_WRAP_DOMAIN), encoder.encode(accountId), encoder.encode(purpose)]);
}

/**
 * Wraps masterKey for storage on the server. Bound to the account and the purpose, so the
 * server cannot hand one account's blob to another or swap the password and recovery blobs.
 * Output: nonce || ciphertext.
 */
export function wrapMasterKey(masterKey: Bytes, wrapKey: Bytes, accountId: string, purpose: WrapPurpose): Bytes {
  if (masterKey.length !== 32 || wrapKey.length !== 32) throw new CryptoError("invalid key");
  const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(masterKey, wrapAad(accountId, purpose), null, nonce, wrapKey);
  const out = new Uint8Array(nonce.length + ct.length);
  out.set(nonce, 0);
  out.set(ct, nonce.length);
  return out;
}

export function unwrapMasterKey(wrapped: Bytes, wrapKey: Bytes, accountId: string, purpose: WrapPurpose): Bytes {
  const n = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  if (wrapKey.length !== 32 || wrapped.length !== n + 32 + sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES) {
    throw new CryptoError("cannot unwrap master key");
  }
  try {
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null, wrapped.subarray(n), wrapAad(accountId, purpose), wrapped.subarray(0, n), wrapKey,
    );
  } catch {
    throw new CryptoError("cannot unwrap master key");
  }
}

/**
 * Unwraps and checks the result against the identity public keys the account published.
 * A wrong password, a wrong phrase or a substituted blob all end in CryptoError.
 */
export function openAccount(
  wrapped: Bytes,
  wrapKey: Bytes,
  accountId: string,
  purpose: WrapPurpose,
  published: { identitySignPublicKey: Bytes; identityBoxPublicKey: Bytes },
): AccountKeys {
  const keys = deriveAccountKeys(unwrapMasterKey(wrapped, wrapKey, accountId, purpose));
  if (
    !bytesEqual(keys.identitySign.publicKey, published.identitySignPublicKey) ||
    !bytesEqual(keys.identityBox.publicKey, published.identityBoxPublicKey)
  ) {
    throw new CryptoError("master key does not match the account");
  }
  return keys;
}

function deviceCertBytes(accountId: string, devicePublicKey: Bytes): Bytes {
  return lengthPrefixed([encoder.encode(DEVICE_CERT_DOMAIN), encoder.encode(accountId), devicePublicKey]);
}

/** The account vouches for one of its devices. Peers accept updates only from certified devices. */
export function certifyDevice(identitySign: KeyPair, accountId: string, devicePublicKey: Bytes): Bytes {
  if (devicePublicKey.length !== sodium.crypto_sign_PUBLICKEYBYTES) throw new CryptoError("invalid device key");
  return sodium.crypto_sign_detached(deviceCertBytes(accountId, devicePublicKey), identitySign.privateKey);
}

export function verifyDeviceCert(
  identitySignPublicKey: Bytes,
  accountId: string,
  devicePublicKey: Bytes,
  cert: Bytes,
): boolean {
  try {
    if (cert.length !== sodium.crypto_sign_BYTES) return false;
    if (identitySignPublicKey.length !== sodium.crypto_sign_PUBLICKEYBYTES) return false;
    if (devicePublicKey.length !== sodium.crypto_sign_PUBLICKEYBYTES) return false;
    return sodium.crypto_sign_verify_detached(cert, deviceCertBytes(accountId, devicePublicKey), identitySignPublicKey);
  } catch {
    return false;
  }
}

function accountProofBytes(challenge: Bytes, accountId: string, payload: Bytes[]): Bytes {
  return lengthPrefixed([encoder.encode(ACCOUNT_PROOF_DOMAIN), challenge, encoder.encode(accountId), ...payload]);
}

/**
 * Proves the caller holds the account's identity key, bound to a server challenge and to
 * the exact payload being installed (for example a new OPAQUE record and new wrapped key).
 * Used for password change and recovery, so a stolen session alone cannot lock the owner out.
 */
export function signAccountProof(identitySign: KeyPair, challenge: Bytes, accountId: string, payload: Bytes[]): Bytes {
  return sodium.crypto_sign_detached(accountProofBytes(challenge, accountId, payload), identitySign.privateKey);
}

export function verifyAccountProof(
  identitySignPublicKey: Bytes,
  challenge: Bytes,
  accountId: string,
  payload: Bytes[],
  signature: Bytes,
): boolean {
  try {
    if (signature.length !== sodium.crypto_sign_BYTES) return false;
    if (identitySignPublicKey.length !== sodium.crypto_sign_PUBLICKEYBYTES) return false;
    return sodium.crypto_sign_verify_detached(signature, accountProofBytes(challenge, accountId, payload), identitySignPublicKey);
  } catch {
    return false;
  }
}

export function randomBytes(n: number): Bytes {
  return sodium.randombytes_buf(n);
}

export { generateRecoveryPhrase, recoveryEntropyFromPhrase } from "./recovery.ts";

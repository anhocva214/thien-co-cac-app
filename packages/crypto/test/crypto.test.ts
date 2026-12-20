import { beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  CryptoError,
  fromBase64,
  generateBoxKeyPair,
  generateDocKey,
  generateSigningKeyPair,
  initCrypto,
  openUpdate,
  randomChallenge,
  sealUpdate,
  signChallenge,
  toBase64,
  unwrapDocKey,
  verifyChallenge,
  verifyUpdateSignature,
  wrapDocKey,
  type SealedUpdate,
} from "../src/index.ts";

const FC = { seed: 20261219, numRuns: 200 };

beforeAll(async () => {
  await initCrypto();
});

const idArb = fc.string({ unit: "grapheme-ascii", minLength: 1, maxLength: 64 });

function sample(): { u: SealedUpdate; key: Uint8Array; plaintext: Uint8Array } {
  const key = generateDocKey();
  const signer = generateSigningKeyPair();
  const plaintext = new TextEncoder().encode("bí mật của Anh");
  const u = sealUpdate(plaintext, { noteId: "note-a", snapshotId: "s1", clock: 5 }, key, signer);
  return { u, key, plaintext };
}

function flipByte(bytes: Uint8Array, index = 0): Uint8Array {
  const copy = bytes.slice();
  copy[index % copy.length]! ^= 0x01;
  return copy;
}

describe("sealUpdate / openUpdate", () => {
  it("decrypts to the original bytes for any input (property)", async () => {
    const key = generateDocKey();
    const signer = generateSigningKeyPair();
    await fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 4096 }),
        idArb,
        idArb,
        fc.nat({ max: Number.MAX_SAFE_INTEGER }),
        (plaintext, noteId, snapshotId, clock) => {
          const u = sealUpdate(plaintext, { noteId, snapshotId, clock }, key, signer);
          expect(verifyUpdateSignature(u)).toBe(true);
          expect(openUpdate(u, { noteId, snapshotId }, key)).toEqual(plaintext);
        },
      ),
      FC,
    );
  });

  it("does not contain the plaintext in the ciphertext", () => {
    const { u } = sample();
    expect(new TextDecoder().decode(u.ciphertext)).not.toContain("bí mật");
  });

  it("rejects an update moved to another note (server swap)", () => {
    const { u, key } = sample();
    expect(() => openUpdate(u, { noteId: "note-b", snapshotId: "s1" }, key)).toThrow(CryptoError);
    // Rewriting the header field to match is caught by signature + AEAD.
    const moved = { ...u, noteId: "note-b" };
    expect(verifyUpdateSignature(moved)).toBe(false);
    expect(() => openUpdate(moved, { noteId: "note-b", snapshotId: "s1" }, key)).toThrow(CryptoError);
  });

  it("rejects a changed clock (replay under a new clock)", () => {
    const { u, key } = sample();
    const replayed = { ...u, clock: u.clock + 1 };
    expect(verifyUpdateSignature(replayed)).toBe(false);
    expect(() => openUpdate(replayed, { noteId: "note-a", snapshotId: "s1" }, key)).toThrow(CryptoError);
  });

  it("rejects any modified ciphertext, nonce or signature byte (property)", async () => {
    const { u, key } = sample();
    await fc.assert(
      fc.property(fc.constantFrom("ciphertext", "nonce", "signature" as const), fc.nat(), (field, index) => {
        const tampered = { ...u, [field]: flipByte(u[field], index) };
        expect(() => openUpdate(tampered, { noteId: "note-a", snapshotId: "s1" }, key)).toThrow(CryptoError);
      }),
      FC,
    );
  });

  it("rejects re-attribution to another signer", () => {
    const { u, key } = sample();
    const other = generateSigningKeyPair();
    const reattributed = { ...u, signerPublicKey: other.publicKey };
    expect(verifyUpdateSignature(reattributed)).toBe(false);
    expect(() => openUpdate(reattributed, { noteId: "note-a", snapshotId: "s1" }, key)).toThrow(CryptoError);
  });

  it("cannot be decrypted with another document key", () => {
    const { u } = sample();
    expect(() => openUpdate(u, { noteId: "note-a", snapshotId: "s1" }, generateDocKey())).toThrow(CryptoError);
  });

  it("refuses invalid headers", () => {
    const key = generateDocKey();
    const signer = generateSigningKeyPair();
    const p = new Uint8Array([1]);
    expect(() => sealUpdate(p, { noteId: "", snapshotId: "s", clock: 1 }, key, signer)).toThrow(CryptoError);
    expect(() => sealUpdate(p, { noteId: "n", snapshotId: "s", clock: -1 }, key, signer)).toThrow(CryptoError);
    expect(() => sealUpdate(p, { noteId: "n", snapshotId: "s", clock: 1.5 }, key, signer)).toThrow(CryptoError);
    expect(() => sealUpdate(p, { noteId: "x".repeat(129), snapshotId: "s", clock: 1 }, key, signer)).toThrow(
      CryptoError,
    );
  });
});

describe("document key wrapping", () => {
  it("round-trips for the intended recipient only", () => {
    const docKey = generateDocKey();
    const alice = generateBoxKeyPair();
    const mallory = generateBoxKeyPair();
    const wrapped = wrapDocKey(docKey, alice.publicKey);
    expect(unwrapDocKey(wrapped, alice)).toEqual(docKey);
    expect(() => unwrapDocKey(wrapped, mallory)).toThrow(CryptoError);
    expect(() => unwrapDocKey(flipByte(wrapped, 40), alice)).toThrow(CryptoError);
  });
});

describe("relay challenge", () => {
  it("verifies only the right key and challenge", () => {
    const kp = generateSigningKeyPair();
    const challenge = randomChallenge();
    const sig = signChallenge(challenge, kp);
    expect(verifyChallenge(challenge, sig, kp.publicKey)).toBe(true);
    expect(verifyChallenge(randomChallenge(), sig, kp.publicKey)).toBe(false);
    expect(verifyChallenge(challenge, sig, generateSigningKeyPair().publicKey)).toBe(false);
    expect(verifyChallenge(challenge, new Uint8Array(3), kp.publicKey)).toBe(false);
  });

  it("is domain-separated from update signatures", () => {
    const kp = generateSigningKeyPair();
    const u = sealUpdate(new Uint8Array([1, 2]), { noteId: "n", snapshotId: "s", clock: 1 }, generateDocKey(), kp);
    // An update signature must never be accepted as a login proof.
    expect(verifyChallenge(u.ciphertext, u.signature, kp.publicKey)).toBe(false);
  });
});

describe("base64", () => {
  it("round-trips and rejects garbage", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 256 }), (b) => {
        expect(fromBase64(toBase64(b))).toEqual(b);
      }),
      FC,
    );
    expect(() => fromBase64("not base64 !!")).toThrow(CryptoError);
  });
});

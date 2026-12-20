import { beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  certifyDevice,
  CryptoError,
  deriveAccountKeys,
  generateMasterKey,
  generateRecoveryPhrase,
  generateSigningKeyPair,
  initCrypto,
  openAccount,
  passwordWrapKey,
  randomBytes,
  recoveryEntropyFromPhrase,
  recoveryWrapKey,
  signAccountProof,
  unwrapMasterKey,
  verifyAccountProof,
  verifyDeviceCert,
  wrapMasterKey,
  type WrapPurpose,
} from "../src/index.ts";

beforeAll(async () => {
  await initCrypto();
});

const bytes32 = fc.uint8Array({ minLength: 32, maxLength: 32 });
const accountIdArb = fc.stringMatching(/^[A-Za-z0-9_-]{8,40}$/);
const purposeArb = fc.constantFrom<WrapPurpose>("password", "recovery");

describe("master key wrapping", () => {
  it("round-trips for any key, account and purpose", async () => {
    await fc.assert(
      fc.property(bytes32, bytes32, accountIdArb, purposeArb, (master, wrapKey, accountId, purpose) => {
        const wrapped = wrapMasterKey(master, wrapKey, accountId, purpose);
        expect(unwrapMasterKey(wrapped, wrapKey, accountId, purpose)).toEqual(master);
      }),
      { numRuns: 200 },
    );
  });

  it("refuses a wrong key, another account, the other purpose, or any flipped byte", async () => {
    await fc.assert(
      fc.property(bytes32, bytes32, bytes32, accountIdArb, fc.nat(), (master, wrapKey, otherKey, accountId, pos) => {
        fc.pre(!otherKey.every((b, i) => b === wrapKey[i]));
        const wrapped = wrapMasterKey(master, wrapKey, accountId, "password");
        expect(() => unwrapMasterKey(wrapped, otherKey, accountId, "password")).toThrow(CryptoError);
        expect(() => unwrapMasterKey(wrapped, wrapKey, accountId + "x", "password")).toThrow(CryptoError);
        expect(() => unwrapMasterKey(wrapped, wrapKey, accountId, "recovery")).toThrow(CryptoError);
        const tampered = wrapped.slice();
        const i = pos % tampered.length;
        tampered[i] = (tampered[i] ?? 0) ^ 0x01;
        expect(() => unwrapMasterKey(tampered, wrapKey, accountId, "password")).toThrow(CryptoError);
      }),
      { numRuns: 200 },
    );
  });

  it("refuses truncated or padded blobs", () => {
    const wrapKey = randomBytes(32);
    const wrapped = wrapMasterKey(generateMasterKey(), wrapKey, "account-1", "password");
    expect(() => unwrapMasterKey(wrapped.subarray(1), wrapKey, "account-1", "password")).toThrow(CryptoError);
    const padded = new Uint8Array(wrapped.length + 1);
    padded.set(wrapped);
    expect(() => unwrapMasterKey(padded, wrapKey, "account-1", "password")).toThrow(CryptoError);
  });
});

describe("account keys", () => {
  it("derives the same identity keys from the same master key, different ones otherwise", () => {
    const m = generateMasterKey();
    const a = deriveAccountKeys(m);
    const b = deriveAccountKeys(m.slice());
    const c = deriveAccountKeys(generateMasterKey());
    expect(a.identitySign.publicKey).toEqual(b.identitySign.publicKey);
    expect(a.identityBox.publicKey).toEqual(b.identityBox.publicKey);
    expect(a.identitySign.publicKey).not.toEqual(c.identitySign.publicKey);
    expect(a.identityBox.publicKey).not.toEqual(c.identityBox.publicKey);
  });

  it("opens with the password and with the recovery phrase; both give the same account", () => {
    const keys = deriveAccountKeys(generateMasterKey());
    const published = { identitySignPublicKey: keys.identitySign.publicKey, identityBoxPublicKey: keys.identityBox.publicKey };
    const exportKey = randomBytes(64);
    const { phrase, entropy } = generateRecoveryPhrase();
    const byPassword = wrapMasterKey(keys.masterKey, passwordWrapKey(exportKey), "acc-12345", "password");
    const byRecovery = wrapMasterKey(keys.masterKey, recoveryWrapKey(entropy), "acc-12345", "recovery");

    const viaPassword = openAccount(byPassword, passwordWrapKey(exportKey), "acc-12345", "password", published);
    const viaPhrase = openAccount(byRecovery, recoveryWrapKey(recoveryEntropyFromPhrase(phrase)), "acc-12345", "recovery", published);
    expect(viaPassword.masterKey).toEqual(keys.masterKey);
    expect(viaPhrase.masterKey).toEqual(keys.masterKey);
  });

  it("rejects a wrong password, a wrong phrase, and a blob that does not match the published keys", () => {
    const keys = deriveAccountKeys(generateMasterKey());
    const published = { identitySignPublicKey: keys.identitySign.publicKey, identityBoxPublicKey: keys.identityBox.publicKey };
    const exportKey = randomBytes(64);
    const blob = wrapMasterKey(keys.masterKey, passwordWrapKey(exportKey), "acc-12345", "password");
    expect(() => openAccount(blob, passwordWrapKey(randomBytes(64)), "acc-12345", "password", published)).toThrow(CryptoError);

    const recBlob = wrapMasterKey(keys.masterKey, recoveryWrapKey(randomBytes(32)), "acc-12345", "recovery");
    const otherPhrase = generateRecoveryPhrase().phrase;
    expect(() =>
      openAccount(recBlob, recoveryWrapKey(recoveryEntropyFromPhrase(otherPhrase)), "acc-12345", "recovery", published),
    ).toThrow(CryptoError);

    // Someone who knows the wrap key installs a different master key: the published keys catch it.
    const swapped = wrapMasterKey(generateMasterKey(), passwordWrapKey(exportKey), "acc-12345", "password");
    expect(() => openAccount(swapped, passwordWrapKey(exportKey), "acc-12345", "password", published)).toThrow(CryptoError);
  });

  it("keeps the password and recovery wrap keys apart even for the same bytes", () => {
    const secret = randomBytes(32);
    expect(passwordWrapKey(secret)).not.toEqual(recoveryWrapKey(secret));
  });
});

describe("recovery phrase", () => {
  it("is 24 English words and round-trips to its entropy", () => {
    const { phrase, entropy } = generateRecoveryPhrase();
    expect(phrase.split(" ")).toHaveLength(24);
    expect(recoveryEntropyFromPhrase(phrase)).toEqual(entropy);
  });

  it("tolerates capitals, extra spaces and line breaks", () => {
    const { phrase, entropy } = generateRecoveryPhrase();
    const messy = "  " + phrase.toUpperCase().split(" ").join("  \n ") + " ";
    expect(recoveryEntropyFromPhrase(messy)).toEqual(entropy);
  });

  it("rejects unknown words, missing words and short phrases", () => {
    const words = generateRecoveryPhrase().phrase.split(" ");
    expect(() => recoveryEntropyFromPhrase([...words.slice(0, 23), "notaword"].join(" "))).toThrow(CryptoError);
    expect(() => recoveryEntropyFromPhrase(words.slice(0, 23).join(" "))).toThrow(CryptoError);
    expect(() => recoveryEntropyFromPhrase("")).toThrow(CryptoError);
    // A valid 12-word phrase carries only 128 bits: not accepted as an account phrase.
    expect(() =>
      recoveryEntropyFromPhrase("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"),
    ).toThrow(CryptoError);
  });
});

describe("device certificates", () => {
  it("accept the certified device only, for that account only", () => {
    const keys = deriveAccountKeys(generateMasterKey());
    const device = generateSigningKeyPair();
    const cert = certifyDevice(keys.identitySign, "acc-12345", device.publicKey);
    expect(verifyDeviceCert(keys.identitySign.publicKey, "acc-12345", device.publicKey, cert)).toBe(true);
    expect(verifyDeviceCert(keys.identitySign.publicKey, "acc-99999", device.publicKey, cert)).toBe(false);
    expect(verifyDeviceCert(keys.identitySign.publicKey, "acc-12345", generateSigningKeyPair().publicKey, cert)).toBe(false);
    const other = deriveAccountKeys(generateMasterKey());
    expect(verifyDeviceCert(other.identitySign.publicKey, "acc-12345", device.publicKey, cert)).toBe(false);
    expect(verifyDeviceCert(keys.identitySign.publicKey, "acc-12345", device.publicKey, cert.subarray(1))).toBe(false);
  });
});

describe("account proofs", () => {
  it("bind the challenge, the account and every payload part", () => {
    const keys = deriveAccountKeys(generateMasterKey());
    const challenge = randomBytes(32);
    const payload = [randomBytes(256), randomBytes(72)];
    const sig = signAccountProof(keys.identitySign, challenge, "acc-12345", payload);
    const pub = keys.identitySign.publicKey;
    expect(verifyAccountProof(pub, challenge, "acc-12345", payload, sig)).toBe(true);
    expect(verifyAccountProof(pub, randomBytes(32), "acc-12345", payload, sig)).toBe(false);
    expect(verifyAccountProof(pub, challenge, "acc-54321", payload, sig)).toBe(false);
    expect(verifyAccountProof(pub, challenge, "acc-12345", [payload[0]!, randomBytes(72)], sig)).toBe(false);
    expect(verifyAccountProof(pub, challenge, "acc-12345", [payload[0]!], sig)).toBe(false);
  });

  it("are not interchangeable with device certificates", () => {
    const keys = deriveAccountKeys(generateMasterKey());
    const device = generateSigningKeyPair();
    const cert = certifyDevice(keys.identitySign, "acc-12345", device.publicKey);
    expect(verifyAccountProof(keys.identitySign.publicKey, new Uint8Array(0), "acc-12345", [device.publicKey], cert)).toBe(false);
  });
});

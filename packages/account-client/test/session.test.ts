import { beforeAll, describe, expect, it } from "vitest";
import {
  deriveAccountKeys,
  generateMasterKey,
  generateRecoveryPhrase,
  generateSigningKeyPair,
  initCrypto,
  signChallenge,
  randomChallenge,
  verifyChallenge,
} from "@ghichu/crypto";
import { packSession, unpackSession, type StoredSession } from "../src/session.ts";

const SERVER = "https://ghichu.example.com";
let session: StoredSession;

beforeAll(async () => {
  await initCrypto();
  session = {
    server: SERVER,
    email: `${"a".repeat(242)}@example.com`, // 254 characters, the longest there is
    identity: {
      accountId: "00000000-0000-4000-8000-000000000001",
      deviceId: "00000000-0000-4000-8000-000000000002",
      sessionToken: "t".repeat(43),
      device: generateSigningKeyPair(),
      keys: deriveAccountKeys(generateMasterKey()),
    },
    unconfirmedPhrase: generateRecoveryPhrase().phrase,
  };
});

describe("the stored session", () => {
  it("comes back whole, and still signs as the same device", () => {
    const back = unpackSession(packSession(session), SERVER)!;
    expect(back).toEqual(session);
    const challenge = randomChallenge();
    expect(verifyChallenge(challenge, signChallenge(challenge, back.identity.device), session.identity.device.publicKey)).toBe(true);
  });

  it("fits what the key store takes", () => {
    expect(new TextEncoder().encode(packSession(session)).length).toBeLessThan(2048);
  });

  it("keeps no words once they are confirmed", () => {
    const { unconfirmedPhrase: _, ...confirmed } = session;
    expect(packSession(confirmed)).not.toContain("words");
    expect(unpackSession(packSession(confirmed), SERVER)).toEqual(confirmed);
  });

  it("is not used with another server", () => {
    expect(unpackSession(packSession(session), "https://other.example.com")).toBeNull();
  });

  it("is refused, not half read, when damaged", () => {
    const o = JSON.parse(packSession(session)) as Record<string, unknown>;
    for (const text of ["", "null", "[]", "{", '"x"', JSON.stringify({ ...o, v: 2 })]) expect(unpackSession(text, SERVER)).toBeNull();
    for (const k of ["email", "account", "device", "token", "key", "master"]) {
      expect(unpackSession(JSON.stringify({ ...o, [k]: undefined }), SERVER)).toBeNull();
      expect(unpackSession(JSON.stringify({ ...o, [k]: 5 }), SERVER)).toBeNull();
    }
    for (const k of ["key", "master"]) {
      expect(unpackSession(JSON.stringify({ ...o, [k]: String(o[k]).slice(0, 20) }), SERVER)).toBeNull();
      expect(unpackSession(JSON.stringify({ ...o, [k]: "!!" }), SERVER)).toBeNull();
    }
  });
});

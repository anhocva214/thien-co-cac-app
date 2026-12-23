/** The signed-in session as one short text, for the OS key store (Windows allows 2560 bytes). */
import { deriveAccountKeys, fromBase64, toBase64 } from "@ghichu/crypto";
import type { DeviceIdentity } from "./index.ts";

export interface StoredSession {
  /** Address of the server it belongs to. */
  server: string;
  email: string;
  identity: DeviceIdentity;
  /**
   * The 24 words, only until the user has confirmed keeping them: they exist nowhere else, so
   * closing the app in between must not lose them.
   */
  unconfirmedPhrase?: string;
}

const VERSION = 1;
const SIGNING_KEY_BYTES = 64;

/** Needs `initCrypto()` first, like everything in @ghichu/crypto. */
export function packSession(s: StoredSession): string {
  const { identity: i } = s;
  return JSON.stringify({
    v: VERSION,
    server: s.server,
    email: s.email,
    account: i.accountId,
    device: i.deviceId,
    token: i.sessionToken,
    key: toBase64(i.device.privateKey),
    master: toBase64(i.keys.masterKey),
    ...(s.unconfirmedPhrase ? { words: s.unconfirmedPhrase } : {}),
  });
}

/** Null if the text is not a session for `server`: signing in again replaces it. */
export function unpackSession(text: string, server: string): StoredSession | null {
  try {
    const o = JSON.parse(text) as Record<string, unknown> | null;
    if (!o || o.v !== VERSION || o.server !== server) return null;
    const field = (name: string): string => {
      const v = o[name];
      if (typeof v !== "string" || v === "") throw new Error(name);
      return v;
    };
    const privateKey = fromBase64(field("key"));
    if (privateKey.length !== SIGNING_KEY_BYTES) return null;
    return {
      server,
      email: field("email"),
      identity: {
        accountId: field("account"),
        deviceId: field("device"),
        sessionToken: field("token"),
        // libsodium's private signing key ends with the public one.
        device: { privateKey, publicKey: privateKey.slice(32) },
        keys: deriveAccountKeys(fromBase64(field("master"))),
      },
      ...(o.words !== undefined ? { unconfirmedPhrase: field("words") } : {}),
    };
  } catch {
    return null;
  }
}

import { afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import * as opaque from "@serenity-kit/opaque";
import sodium from "libsodium-wrappers";
import {
  deriveAccountKeys,
  fromBase64,
  generateMasterKey,
  generateSigningKeyPair,
  initCrypto,
  signAccountProof,
  toBase64,
  verifyDeviceCert,
} from "@ghichu/crypto";
import { startTestServer, type TestServer } from "@ghichu/relay/testing";
import { AccountApiError, AccountClient, type DeviceIdentity } from "../src/index.ts";

let server: TestServer;
let api: AccountClient;
const PASSWORD = "mật khẩu đủ dài 123";
let n = 0;
const email = () => `user${++n}-${Date.now()}@test.local`;

beforeAll(async () => {
  await initCrypto();
  await opaque.ready;
});
beforeEach(async () => {
  server = await startTestServer(inject("pgUrl"));
  api = new AccountClient(server.url);
});
afterEach(async () => {
  await server.close();
});

async function raw(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AccountApiError) return e.code;
    throw e;
  }
  return "no error";
}

const sameKeys = (a: DeviceIdentity, b: DeviceIdentity) => {
  expect(toBase64(a.keys.masterKey)).toBe(toBase64(b.keys.masterKey));
  expect(toBase64(a.keys.identityBox.publicKey)).toBe(toBase64(b.keys.identityBox.publicKey));
};

describe("sign-up and login", () => {
  it("a second device logs in with the password and gets the same account keys", async () => {
    const e = email();
    const first = await api.register(e, PASSWORD, "Máy Windows");
    expect(first.recoveryPhrase.split(" ")).toHaveLength(24);
    const second = await api.login(e.toUpperCase(), PASSWORD, "Điện thoại");
    expect(second.accountId).toBe(first.accountId);
    expect(second.deviceId).not.toBe(first.deviceId);
    sameKeys(first, second);

    const devices = await api.devices(second.sessionToken);
    expect(devices.map((d) => d.name)).toEqual(["Máy Windows", "Điện thoại"]);
    for (const d of devices) {
      expect(verifyDeviceCert(first.keys.identitySign.publicKey, first.accountId, fromBase64(d.signPub), fromBase64(d.cert))).toBe(true);
    }
    expect(devices.find((d) => d.current)?.deviceId).toBe(second.deviceId);
  });

  it("refuses emails outside the allow-list, duplicates, and short passwords", async () => {
    expect(await code(api.register("blocked@test.local", PASSWORD, "x"))).toBe("not_allowed");
    const e = email();
    await api.register(e, PASSWORD, "x");
    expect(await code(api.register(e, PASSWORD, "x"))).toBe("unavailable");
    expect(await code(api.register(email(), "ngắn", "x"))).toBe("weak_password");
  });

  it("fails the same way for a wrong password and an unknown email", async () => {
    const e = email();
    await api.register(e, PASSWORD, "x");
    expect(await code(api.login(e, "mật khẩu sai hoàn toàn", "x"))).toBe("invalid_credentials");
    expect(await code(api.login(email(), PASSWORD, "x"))).toBe("invalid_credentials");
  });

  it("answers login and recovery requests for unknown emails exactly like for real ones", async () => {
    const e = email();
    await api.register(e, PASSWORD, "x");
    const loginShape = async (address: string) => {
      const { startLoginRequest } = opaque.client.startLogin({ password: PASSWORD });
      const r = await raw("POST", "/v1/login/start", { email: address, startLoginRequest });
      return { status: r.status, keys: Object.keys(r.body).sort(), len: r.body.loginResponse.length };
    };
    expect(await loginShape(email())).toEqual(await loginShape(e));

    const recoveryShape = async (address: string) => {
      const { registrationRequest } = opaque.client.startRegistration({ password: PASSWORD });
      const r = await raw("POST", "/v1/recovery/start", { email: address, registrationRequest });
      return {
        status: r.status,
        shape: Object.fromEntries(Object.entries(r.body).map(([k, v]) => [k, k === "accountId" ? /^[0-9a-f-]{36}$/.test(String(v)) : String(v).length])),
      };
    };
    expect(await recoveryShape(email())).toEqual(await recoveryShape(e));
    // The decoy is stable, so asking twice does not reveal that it is made up.
    const unknown = email();
    const a = await raw("POST", "/v1/recovery/start", { email: unknown, registrationRequest: opaque.client.startRegistration({ password: "x".repeat(10) }).registrationRequest });
    const b = await raw("POST", "/v1/recovery/start", { email: unknown, registrationRequest: opaque.client.startRegistration({ password: "x".repeat(10) }).registrationRequest });
    expect(a.body.accountId).toBe(b.body.accountId);
    expect(a.body.masterByRecovery).toBe(b.body.masterByRecovery);
    // Real identity keys are valid curve points; a made-up one must be too, or a single
    // request tells an unknown email apart (random 32 bytes are invalid about 94% of the time).
    for (const address of [unknown, email(), email(), email()]) {
      const r = await raw("POST", "/v1/recovery/start", { email: address, registrationRequest: opaque.client.startRegistration({ password: PASSWORD }).registrationRequest });
      expect(() => sodium.crypto_sign_ed25519_pk_to_curve25519(fromBase64(r.body.identitySignPub))).not.toThrow();
    }

    // Replaying one login request: the OPRF answer (first 32 bytes) is stable for a real
    // account, so it must be stable for an unknown email too, or the replay reveals it.
    const oprfAnswers = async (address: string) => {
      const { startLoginRequest } = opaque.client.startLogin({ password: PASSWORD });
      const first = async () => {
        const r = await raw("POST", "/v1/login/start", { email: address, startLoginRequest });
        return Buffer.from(r.body.loginResponse, "base64url").subarray(0, 32).toString("hex");
      };
      return [await first(), await first()];
    };
    const [r1, r2] = await oprfAnswers(e);
    expect(r1).toBe(r2);
    const [u1, u2] = await oprfAnswers(email());
    expect(u1).toBe(u2);
  });

  it("limits login attempts per email, known or not", async () => {
    const target = email();
    const attempt = () => {
      const { startLoginRequest } = opaque.client.startLogin({ password: PASSWORD });
      return raw("POST", "/v1/login/start", { email: target, startLoginRequest });
    };
    for (let i = 0; i < 10; i++) expect((await attempt()).status).toBe(200);
    const blocked = await attempt();
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({ error: "rate_limited" });
  });

  it("limits per (email, IP) so a stranger cannot lock someone out, with a shared cap per email and a cap per IP", async () => {
    const proxied = await startTestServer(inject("pgUrl"), { trustProxy: 1 });
    try {
      const post = async (ip: string, path: string, body: unknown) =>
        (await fetch(`${proxied.url}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": ip },
          body: JSON.stringify(body),
        })).status;
      const login = (ip: string, address: string) =>
        post(ip, "/v1/login/start", { email: address, startLoginRequest: opaque.client.startLogin({ password: PASSWORD }).startLoginRequest });
      const recovery = (ip: string, address: string) =>
        post(ip, "/v1/recovery/start", { email: address, registrationRequest: opaque.client.startRegistration({ password: PASSWORD }).registrationRequest });

      // Login: 10 per pair; the victim's own IP still gets in while a stranger is blocked.
      const victim = email();
      for (let i = 0; i < 10; i++) expect(await login("198.51.100.1", victim)).toBe(200);
      expect(await login("198.51.100.1", victim)).toBe(429);
      expect(await login("198.51.100.2", victim)).toBe(200);
      // Shared cap: 100 attempts per email, whatever the IPs (11 used so far).
      for (let i = 0; i < 89; i++) expect(await login(`203.0.113.${1 + Math.floor(i / 10)}`, victim)).toBe(200);
      expect(await login("192.0.2.99", victim)).toBe(429);
      // Per IP: 30 attempts across any emails.
      for (let i = 0; i < 30; i++) expect(await login("192.0.2.50", email())).toBe(200);
      expect(await login("192.0.2.50", email())).toBe(429);

      // Recovery: 5 per pair, 20 per email, 10 per IP.
      const target = email();
      for (let i = 0; i < 5; i++) expect(await recovery("198.51.100.10", target)).toBe(200);
      expect(await recovery("198.51.100.10", target)).toBe(429);
      for (let i = 0; i < 15; i++) expect(await recovery(`198.51.100.${11 + Math.floor(i / 5)}`, target)).toBe(200);
      expect(await recovery("198.51.100.99", target)).toBe(429);
      for (let i = 0; i < 10; i++) expect(await recovery("192.0.2.60", email())).toBe(200);
      expect(await recovery("192.0.2.60", email())).toBe(429);

      // One IPv6 host owns a whole /64: changing the last 64 bits does not reset any limit.
      const v6victim = email();
      for (let i = 0; i < 10; i++) expect(await login(`2001:db8:5:5::${(i + 1).toString(16)}`, v6victim)).toBe(200);
      expect(await login("2001:db8:5:5:abcd::1", v6victim)).toBe(429);
      expect(await login("2001:db8:5:6::1", v6victim)).toBe(200);
    } finally {
      await proxied.close();
    }
  });

  it("uses a login ticket only once", async () => {
    const e = email();
    const owner = await api.register(e, PASSWORD, "x");
    const { clientLoginState, startLoginRequest } = opaque.client.startLogin({ password: PASSWORD });
    const start = await raw("POST", "/v1/login/start", { email: e, startLoginRequest });
    const res = opaque.client.finishLogin({ clientLoginState, loginResponse: start.body.loginResponse, password: PASSWORD, keyStretching: "memory-constrained" })!;
    const fin = await raw("POST", "/v1/login/finish", { loginId: start.body.loginId, finishLoginRequest: res.finishLoginRequest });
    expect(fin.status).toBe(200);
    const dev = generateSigningKeyPair();
    const { certifyDevice } = await import("@ghichu/crypto");
    const device = { signPub: toBase64(dev.publicKey), cert: toBase64(certifyDevice(owner.keys.identitySign, owner.accountId, dev.publicKey)), name: "x" };
    expect((await raw("POST", "/v1/devices", { ticket: fin.body.ticket, device })).status).toBe(201);
    expect((await raw("POST", "/v1/devices", { ticket: fin.body.ticket, device })).body).toEqual({ error: "expired" });
    // Replaying the login finish does not work either.
    expect((await raw("POST", "/v1/login/finish", { loginId: start.body.loginId, finishLoginRequest: res.finishLoginRequest })).body).toEqual({ error: "expired" });
  });

  it("rejects a device that the account did not certify", async () => {
    const e = email();
    const { clientRegistrationState, registrationRequest } = opaque.client.startRegistration({ password: PASSWORD });
    const start = await raw("POST", "/v1/register/start", { email: e, registrationRequest });
    const done = opaque.client.finishRegistration({ clientRegistrationState, registrationResponse: start.body.registrationResponse, password: PASSWORD, keyStretching: "memory-constrained" });
    const keys = deriveAccountKeys(generateMasterKey());
    const dev = generateSigningKeyPair();
    const r = await raw("POST", "/v1/register/finish", {
      registrationId: start.body.registrationId,
      registrationRecord: done.registrationRecord,
      identitySignPub: toBase64(keys.identitySign.publicKey),
      identityBoxPub: toBase64(keys.identityBox.publicKey),
      masterByPassword: toBase64(new Uint8Array(72)),
      masterByRecovery: toBase64(new Uint8Array(72)),
      device: { signPub: toBase64(dev.publicKey), cert: toBase64(new Uint8Array(64)), name: "giả" },
    });
    expect(r).toEqual({ status: 400, body: { error: "bad_request" } });
  });

  it("rejects malformed bodies: unknown fields, wrong types, oversized", async () => {
    expect((await raw("POST", "/v1/login/start", { email: "a@b.vn", startLoginRequest: "AAAA", extra: 1 })).status).toBe(400);
    expect((await raw("POST", "/v1/login/start", { email: 5, startLoginRequest: "AAAA" })).status).toBe(400);
    expect((await raw("POST", "/v1/login/start", "{not json")).status).toBe(400);
    expect((await raw("POST", "/v1/login/start", { email: "a@b.vn", startLoginRequest: "A".repeat(20_000) })).status).toBe(413);
    expect((await raw("GET", "/v1/devices")).status).toBe(401);
    expect((await raw("GET", "/v1/devices", undefined, "x".repeat(43))).status).toBe(401);
  });
});

describe("password change and recovery", () => {
  it("changes the password from a signed-in device and signs other devices out", async () => {
    const e = email();
    const a = await api.register(e, PASSWORD, "A");
    const b = await api.login(e, PASSWORD, "B");
    await api.changePassword(a, "mật khẩu mới cũng dài");
    expect((await raw("GET", "/v1/devices", undefined, b.sessionToken)).status).toBe(401);
    expect((await raw("GET", "/v1/devices", undefined, a.sessionToken)).status).toBe(200);
    expect(await code(api.login(e, PASSWORD, "x"))).toBe("invalid_credentials");
    sameKeys(a, await api.login(e, "mật khẩu mới cũng dài", "C"));
  });

  it("a stolen session token alone cannot replace the password", async () => {
    const victim = await api.register(email(), PASSWORD, "A");
    const { clientRegistrationState, registrationRequest } = opaque.client.startRegistration({ password: "kẻ gian đặt mật khẩu" });
    const start = await raw("POST", "/v1/password/start", { registrationRequest }, victim.sessionToken);
    const done = opaque.client.finishRegistration({ clientRegistrationState, registrationResponse: start.body.registrationResponse, password: "kẻ gian đặt mật khẩu", keyStretching: "memory-constrained" });
    const attackerKeys = deriveAccountKeys(generateMasterKey());
    const blob = new Uint8Array(72);
    const proof = signAccountProof(attackerKeys.identitySign, fromBase64(start.body.challenge), victim.accountId, [new TextEncoder().encode(done.registrationRecord), blob]);
    const r = await raw("POST", "/v1/password/finish", {
      changeId: start.body.changeId, registrationRecord: done.registrationRecord, masterByPassword: toBase64(blob), proof: toBase64(proof),
    }, victim.sessionToken);
    expect(r).toEqual({ status: 401, body: { error: "invalid_credentials" } });
    await api.login((await api.account(victim.sessionToken)).email, PASSWORD, "vẫn vào được");
  });

  it("recovers with the 24 words: new password works, same keys, every old session ends", async () => {
    const e = email();
    const a = await api.register(e, PASSWORD, "A");
    const b = await api.login(e, PASSWORD, "B");
    const messy = `  ${a.recoveryPhrase.toUpperCase().replace(/ /g, "\n")} `;
    const r = await api.recover(e, messy, "mật khẩu sau khi khôi phục", "Máy mới");
    sameKeys(a, r);
    for (const old of [a, b]) expect((await raw("GET", "/v1/devices", undefined, old.sessionToken)).status).toBe(401);
    expect(await code(api.login(e, PASSWORD, "x"))).toBe("invalid_credentials");
    sameKeys(a, await api.login(e, "mật khẩu sau khi khôi phục", "x"));
  });

  it("refuses a wrong phrase, a phrase for an unknown email, and a malformed phrase", async () => {
    const e = email();
    const a = await api.register(e, PASSWORD, "A");
    const other = await api.register(email(), PASSWORD, "B");
    expect(await code(api.recover(e, other.recoveryPhrase, "mật khẩu mới dài dài", "x"))).toBe("invalid_credentials");
    expect(await code(api.recover(email(), a.recoveryPhrase, "mật khẩu mới dài dài", "x"))).toBe("invalid_credentials");
    expect(await code(api.recover(e, "một hai ba", "mật khẩu mới dài dài", "x"))).toBe("invalid_phrase");
    await api.login(e, PASSWORD, "vẫn như cũ");
  });
});

describe("devices and sessions", () => {
  it("revoking a device ends its session; other accounts' devices cannot be revoked", async () => {
    const e = email();
    const a = await api.register(e, PASSWORD, "A");
    const b = await api.login(e, PASSWORD, "B");
    const stranger = await api.register(email(), PASSWORD, "S");
    expect(await code(api.revokeDevice(stranger.sessionToken, b.deviceId))).toBe("not_found");
    await api.revokeDevice(a.sessionToken, b.deviceId);
    expect((await raw("GET", "/v1/devices", undefined, b.sessionToken)).status).toBe(401);
    expect((await api.devices(a.sessionToken)).find((d) => d.deviceId === b.deviceId)?.revoked).toBe(true);
    expect(await code(api.revokeDevice(a.sessionToken, b.deviceId))).toBe("not_found");
    // An id that only looks like a UUID is a clean not_found, not a database error.
    expect(await raw("DELETE", "/v1/devices/" + "-".repeat(36), undefined, a.sessionToken)).toEqual({ status: 404, body: { error: "not_found" } });
  });

  it("tells devices still signed in from those whose session ended", async () => {
    const e = email();
    const a = await api.register(e, PASSWORD, "A");
    const b = await api.login(e, PASSWORD, "B");
    const c = await api.login(e, PASSWORD, "C");
    const expired = await api.login(e, PASSWORD, "D");
    await api.logout(c.sessionToken);
    await server.db.query("UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE device_id = $1", [expired.deviceId]);
    const signedIn = async (token: string) => (await api.devices(token)).filter((d) => d.signedIn).map((d) => d.name);
    expect(await signedIn(a.sessionToken)).toEqual(["A", "B"]);
    await api.changePassword(a, "mật khẩu khác hẳn");
    expect(await signedIn(a.sessionToken)).toEqual(["A"]);
    expect((await api.devices(a.sessionToken)).map((d) => d.deviceId)).toContain(b.deviceId);
  });

  it("logout ends only that session", async () => {
    const e = email();
    const a = await api.register(e, PASSWORD, "A");
    const b = await api.login(e, PASSWORD, "B");
    await api.logout(a.sessionToken);
    expect((await raw("GET", "/v1/devices", undefined, a.sessionToken)).status).toBe(401);
    expect((await raw("GET", "/v1/devices", undefined, b.sessionToken)).status).toBe(200);
  });
});

describe("what the server keeps", () => {
  it("stores no password, no master key and no recovery phrase; logs hold no email or token", async () => {
    const e = email();
    const a = await api.register(e, PASSWORD, "A");
    await api.login(e, PASSWORD, "B");
    const dump = await server.dumpAll();
    const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
    expect(dump).not.toContain(PASSWORD);
    expect(dump).not.toContain(hex(a.keys.masterKey));
    expect(dump).not.toContain(hex(a.keys.identitySign.privateKey.subarray(0, 32)));
    expect(dump).not.toContain(a.recoveryPhrase.split(" ").slice(0, 3).join(" "));
    expect(dump).not.toContain(a.sessionToken);
    expect(dump).not.toContain(hex(Buffer.from(a.sessionToken, "base64url")));
    const logs = server.logs.join("\n");
    expect(logs).not.toContain(e);
    expect(logs).not.toContain(a.sessionToken);
  });
});

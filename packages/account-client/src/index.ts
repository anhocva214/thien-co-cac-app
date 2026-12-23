/**
 * Client for the account API. All key work happens here, on the user's device:
 * the password goes only into OPAQUE (never over the network), the master key is created
 * and opened locally, and the server only ever receives wrapped keys and public keys.
 */
import * as opaque from "@serenity-kit/opaque";
import {
  certifyDevice,
  CryptoError,
  deriveAccountKeys,
  fromBase64,
  generateMasterKey,
  generateRecoveryPhrase,
  generateSigningKeyPair,
  initCrypto,
  openAccount,
  passwordWrapKey,
  recoveryEntropyFromPhrase,
  recoveryWrapKey,
  signAccountProof,
  toBase64,
  wrapMasterKey,
  type AccountKeys,
  type KeyPair,
} from "@ghichu/crypto";

/**
 * Fixed forever for existing accounts: OPAQUE key stretching (argon2id, RFC 9106 second
 * recommendation, 64 MiB). Changing it makes every existing password fail.
 */
const KEY_STRETCHING = "memory-constrained" as const;
export const MIN_PASSWORD_LENGTH = 10;

export class AccountApiError extends Error {
  constructor(
    readonly code: string,
    readonly status = 0,
  ) {
    super(code);
    this.name = "AccountApiError";
  }
}

/** What a device keeps after signing in (store it in the OS key store). */
export interface DeviceIdentity {
  accountId: string;
  deviceId: string;
  sessionToken: string;
  device: KeyPair;
  keys: AccountKeys;
}

export interface DeviceInfo {
  deviceId: string;
  name: string;
  signPub: string;
  cert: string;
  createdAt: string;
  lastSeenAt: string;
  revoked: boolean;
  /** Has a session that still works. Signing in again makes a new device; the old one stays listed. */
  signedIn: boolean;
  current: boolean;
}

export interface AccountClientOptions {
  fetch?: typeof fetch;
  /**
   * Expected OPAQUE server public key. When set, sign-up, login and recovery fail if the
   * server proves a different key (protects against a server swapped behind our back).
   */
  serverPublicKey?: string;
  /** How long one request may take before it counts as no network. */
  timeoutMs?: number;
}

const TIMEOUT_MS = 30_000;

const enc = (s: string) => new TextEncoder().encode(s);

/** OPAQUE strings are base64; accept both alphabets. */
function opaqueBytes(s: string): Uint8Array {
  return fromBase64(s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
}

function checkPassword(password: string): void {
  if (typeof password !== "string" || [...password].length < MIN_PASSWORD_LENGTH) {
    throw new AccountApiError("weak_password");
  }
}

export class AccountClient {
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly baseUrl: string,
    private readonly options: AccountClientOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? fetch;
  }

  private async ready(): Promise<void> {
    await initCrypto();
    await opaque.ready;
  }

  private async call<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? TIMEOUT_MS),
      });
    } catch {
      throw new AccountApiError("network");
    }
    if (res.status === 204) return undefined as T;
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const code = typeof data === "object" && data && typeof (data as { error?: unknown }).error === "string"
        ? (data as { error: string }).error
        : `http_${res.status}`;
      throw new AccountApiError(code, res.status);
    }
    return data as T;
  }

  private checkServerKey(serverStaticPublicKey: string): void {
    if (this.options.serverPublicKey && serverStaticPublicKey !== this.options.serverPublicKey) {
      throw new AccountApiError("server_key_mismatch");
    }
  }

  private newDevice(keys: AccountKeys, accountId: string, name: string) {
    const device = generateSigningKeyPair();
    const cert = certifyDevice(keys.identitySign, accountId, device.publicKey);
    return { device, cert, input: { signPub: toBase64(device.publicKey), cert: toBase64(cert), name } };
  }

  /** Creates the account. Show `recoveryPhrase` to the user once; it is not stored anywhere. */
  async register(email: string, password: string, deviceName: string): Promise<DeviceIdentity & { recoveryPhrase: string }> {
    checkPassword(password);
    await this.ready();
    const { clientRegistrationState, registrationRequest } = opaque.client.startRegistration({ password });
    const start = await this.call<{ registrationId: string; accountId: string; registrationResponse: string }>(
      "POST", "/v1/register/start", { email, registrationRequest },
    );
    const done = opaque.client.finishRegistration({
      clientRegistrationState, registrationResponse: start.registrationResponse, password, keyStretching: KEY_STRETCHING,
    });
    this.checkServerKey(done.serverStaticPublicKey);
    const accountId = start.accountId;
    const keys = deriveAccountKeys(generateMasterKey());
    const recovery = generateRecoveryPhrase();
    const { device, input } = this.newDevice(keys, accountId, deviceName);
    const grant = await this.call<{ accountId: string; deviceId: string; sessionToken: string }>("POST", "/v1/register/finish", {
      registrationId: start.registrationId,
      registrationRecord: done.registrationRecord,
      identitySignPub: toBase64(keys.identitySign.publicKey),
      identityBoxPub: toBase64(keys.identityBox.publicKey),
      masterByPassword: toBase64(wrapMasterKey(keys.masterKey, passwordWrapKey(opaqueBytes(done.exportKey)), accountId, "password")),
      masterByRecovery: toBase64(wrapMasterKey(keys.masterKey, recoveryWrapKey(recovery.entropy), accountId, "recovery")),
      device: input,
    });
    return { ...grant, device, keys, recoveryPhrase: recovery.phrase };
  }

  /** Signs this device in. A wrong password and an unknown email fail the same way. */
  async login(email: string, password: string, deviceName: string): Promise<DeviceIdentity> {
    await this.ready();
    const { clientLoginState, startLoginRequest } = opaque.client.startLogin({ password });
    const start = await this.call<{ loginId: string; loginResponse: string }>("POST", "/v1/login/start", { email, startLoginRequest });
    const result = opaque.client.finishLogin({
      clientLoginState, loginResponse: start.loginResponse, password, keyStretching: KEY_STRETCHING,
    });
    if (!result) throw new AccountApiError("invalid_credentials", 401);
    this.checkServerKey(result.serverStaticPublicKey);
    const fin = await this.call<{
      accountId: string; identitySignPub: string; identityBoxPub: string; masterByPassword: string; ticket: string;
    }>("POST", "/v1/login/finish", { loginId: start.loginId, finishLoginRequest: result.finishLoginRequest });
    let keys: AccountKeys;
    try {
      keys = openAccount(fromBase64(fin.masterByPassword), passwordWrapKey(opaqueBytes(result.exportKey)), fin.accountId, "password", {
        identitySignPublicKey: fromBase64(fin.identitySignPub),
        identityBoxPublicKey: fromBase64(fin.identityBoxPub),
      });
    } catch (e) {
      if (e instanceof CryptoError) throw new AccountApiError("account_integrity");
      throw e;
    }
    const { device, input } = this.newDevice(keys, fin.accountId, deviceName);
    const grant = await this.call<{ accountId: string; deviceId: string; sessionToken: string }>(
      "POST", "/v1/devices", { ticket: fin.ticket, device: input },
    );
    return { ...grant, device, keys };
  }

  /** Forgotten password: the 24 words open the account, a new password replaces the old one. */
  async recover(email: string, phrase: string, newPassword: string, deviceName: string): Promise<DeviceIdentity> {
    checkPassword(newPassword);
    let entropy: Uint8Array;
    try {
      entropy = recoveryEntropyFromPhrase(phrase);
    } catch {
      throw new AccountApiError("invalid_phrase");
    }
    await this.ready();
    const { clientRegistrationState, registrationRequest } = opaque.client.startRegistration({ password: newPassword });
    const start = await this.call<{
      recoveryId: string; accountId: string; identitySignPub: string; identityBoxPub: string;
      masterByRecovery: string; registrationResponse: string; challenge: string;
    }>("POST", "/v1/recovery/start", { email, registrationRequest });
    let keys: AccountKeys;
    try {
      keys = openAccount(fromBase64(start.masterByRecovery), recoveryWrapKey(entropy), start.accountId, "recovery", {
        identitySignPublicKey: fromBase64(start.identitySignPub),
        identityBoxPublicKey: fromBase64(start.identityBoxPub),
      });
    } catch (e) {
      // Wrong phrase, or no such account (the server answered with a decoy).
      if (e instanceof CryptoError) throw new AccountApiError("invalid_credentials", 401);
      throw e;
    }
    const done = opaque.client.finishRegistration({
      clientRegistrationState, registrationResponse: start.registrationResponse, password: newPassword, keyStretching: KEY_STRETCHING,
    });
    this.checkServerKey(done.serverStaticPublicKey);
    const byPassword = wrapMasterKey(keys.masterKey, passwordWrapKey(opaqueBytes(done.exportKey)), start.accountId, "password");
    const { device, cert, input } = this.newDevice(keys, start.accountId, deviceName);
    const proof = signAccountProof(keys.identitySign, fromBase64(start.challenge), start.accountId, [
      enc(done.registrationRecord), byPassword, device.publicKey, cert,
    ]);
    const grant = await this.call<{ accountId: string; deviceId: string; sessionToken: string }>("POST", "/v1/recovery/finish", {
      recoveryId: start.recoveryId,
      registrationRecord: done.registrationRecord,
      masterByPassword: toBase64(byPassword),
      proof: toBase64(proof),
      device: input,
    });
    return { ...grant, device, keys };
  }

  /** From a signed-in device. Other devices are signed out; this one stays signed in. */
  async changePassword(me: DeviceIdentity, newPassword: string): Promise<void> {
    checkPassword(newPassword);
    await this.ready();
    const { clientRegistrationState, registrationRequest } = opaque.client.startRegistration({ password: newPassword });
    const start = await this.call<{ changeId: string; registrationResponse: string; challenge: string }>(
      "POST", "/v1/password/start", { registrationRequest }, me.sessionToken,
    );
    const done = opaque.client.finishRegistration({
      clientRegistrationState, registrationResponse: start.registrationResponse, password: newPassword, keyStretching: KEY_STRETCHING,
    });
    this.checkServerKey(done.serverStaticPublicKey);
    const byPassword = wrapMasterKey(me.keys.masterKey, passwordWrapKey(opaqueBytes(done.exportKey)), me.accountId, "password");
    const proof = signAccountProof(me.keys.identitySign, fromBase64(start.challenge), me.accountId, [
      enc(done.registrationRecord), byPassword,
    ]);
    await this.call("POST", "/v1/password/finish", {
      changeId: start.changeId,
      registrationRecord: done.registrationRecord,
      masterByPassword: toBase64(byPassword),
      proof: toBase64(proof),
    }, me.sessionToken);
  }

  async devices(sessionToken: string): Promise<DeviceInfo[]> {
    return (await this.call<{ devices: DeviceInfo[] }>("GET", "/v1/devices", undefined, sessionToken)).devices;
  }

  async revokeDevice(sessionToken: string, deviceId: string): Promise<void> {
    await this.call("DELETE", `/v1/devices/${encodeURIComponent(deviceId)}`, undefined, sessionToken);
  }

  async logout(sessionToken: string): Promise<void> {
    await this.call("POST", "/v1/logout", undefined, sessionToken);
  }

  async account(sessionToken: string): Promise<{ accountId: string; email: string; identitySignPub: string; identityBoxPub: string }> {
    return this.call("GET", "/v1/account", undefined, sessionToken);
  }
}

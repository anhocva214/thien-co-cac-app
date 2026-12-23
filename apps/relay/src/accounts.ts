/**
 * Accounts, devices and sessions.
 *
 * Passwords never reach the server: sign-up and login use OPAQUE (RFC 9807), so the server
 * keeps a registration record it cannot turn back into the password. The account's master
 * key reaches the server only wrapped (by the password-derived key and by the 24-word
 * recovery phrase); the server stores and returns the blobs but cannot open them.
 *
 * Answers that would tell an outsider whether an email has an account (login, recovery)
 * are the same for unknown emails. Sign-up is limited to an allow-list in this phase.
 */
import * as opaque from "@serenity-kit/opaque";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { deriveAccountKeys, fromBase64, toBase64, verifyAccountProof, verifyDeviceCert } from "@ghichu/crypto";
import { pgCode, withTx, type Db, type Tx } from "./db.ts";
import { ipLimitKey, TtlStore, WindowLimiter } from "./limits.ts";

export type AccountErrorCode =
  | "bad_request"
  | "not_allowed"
  | "unavailable"
  | "invalid_credentials"
  | "expired"
  | "rate_limited"
  | "busy"
  | "unauthenticated"
  | "not_found";

const STATUS: Record<AccountErrorCode, number> = {
  bad_request: 400,
  not_allowed: 403,
  unavailable: 409,
  invalid_credentials: 401,
  expired: 410,
  rate_limited: 429,
  busy: 503,
  unauthenticated: 401,
  not_found: 404,
};

export class AccountError extends Error {
  readonly status: number;
  constructor(readonly code: AccountErrorCode) {
    super(code);
    this.name = "AccountError";
    this.status = STATUS[code];
  }
}

export interface DeviceInput {
  signPub: string;
  cert: string;
  name: string;
}

export interface Session {
  accountId: string;
  deviceId: string;
  devicePub: Uint8Array;
  tokenHash: Buffer;
}

export interface SessionGrant {
  accountId: string;
  deviceId: string;
  sessionToken: string;
}

export interface AccountsConfig {
  db: Db;
  /** OPAQUE server setup (secret). Losing it invalidates every password; keep a backup. */
  opaqueServerSetup: string;
  isEmailAllowed: (normalizedEmail: string) => boolean;
  sessionTtlDays?: number;
  /** Sign-ups allowed per IP per 15 minutes (default 10). */
  registerPerIpLimit?: number;
  /** Called after a device is revoked so open sync connections can be closed. */
  onDeviceRevoked?: (deviceId: string) => void;
  /** Called after sessions end (logout, password change, recovery) with their devices. */
  onSessionsEnded?: (deviceIds: string[]) => void;
  now?: () => number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@.]{2,63}$/;
const MINUTE = 60_000;

export function normalizeEmail(raw: string): string | null {
  const e = raw.trim().toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : null;
}

function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

function b64(text: unknown, exactBytes?: number): Uint8Array {
  if (typeof text !== "string") throw new AccountError("bad_request");
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(text);
  } catch {
    throw new AccountError("bad_request");
  }
  if (exactBytes !== undefined && bytes.length !== exactBytes) throw new AccountError("bad_request");
  return bytes;
}

function enc(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function deviceName(name: unknown): string {
  if (typeof name !== "string") throw new AccountError("bad_request");
  const n = name.trim();
  if (n.length < 1 || n.length > 64) throw new AccountError("bad_request");
  return n;
}

/** Library errors on malformed OPAQUE messages become a plain bad request. */
function opaqueCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch {
    throw new AccountError("bad_request");
  }
}

export class Accounts {
  private readonly db: Db;
  private readonly setup: string;
  private readonly fakeKey: Buffer;
  private readonly now: () => number;
  private readonly sessionTtlMs: number;

  private readonly registrations = new TtlStore<{ email: string; accountId: string }>(5 * MINUTE);
  private readonly logins = new TtlStore<{ accountId: string | null; state: string }>(2 * MINUTE);
  private readonly tickets = new TtlStore<{ accountId: string }>(2 * MINUTE);
  private readonly passwordChanges = new TtlStore<{ accountId: string; challenge: Uint8Array }>(5 * MINUTE);
  private readonly recoveries = new TtlStore<{ accountId: string | null; challenge: Uint8Array }>(5 * MINUTE);

  // OPAQUE does not tell the server about a wrong password (the client finds out locally),
  // so these count attempts, not failures. The tight limit is per (email, IP), so one
  // stranger cannot lock someone out; the looser cap per email still stops a guessing
  // run spread over many IPs. Checked in order IP, pair, email: a blocked pair does not
  // use up the email's shared cap.
  private readonly loginPerIp = new WindowLimiter(30, 15 * MINUTE);
  private readonly loginPerEmailIp = new WindowLimiter(10, 15 * MINUTE);
  private readonly loginPerEmail = new WindowLimiter(100, 15 * MINUTE);
  private readonly recoveryPerIp = new WindowLimiter(10, 15 * MINUTE);
  private readonly recoveryPerEmailIp = new WindowLimiter(5, 15 * MINUTE);
  private readonly recoveryPerEmail = new WindowLimiter(20, 15 * MINUTE);
  private readonly registerPerIp: WindowLimiter;

  constructor(private readonly config: AccountsConfig) {
    this.registerPerIp = new WindowLimiter(config.registerPerIpLimit ?? 10, 15 * MINUTE);
    this.db = config.db;
    this.setup = config.opaqueServerSetup;
    this.now = config.now ?? Date.now;
    this.sessionTtlMs = (config.sessionTtlDays ?? 30) * 24 * 60 * MINUTE;
    // Key for deterministic decoy answers to unknown emails; derived from the secret setup.
    this.fakeKey = createHash("sha256").update("ghichu/decoy/v1").update(this.setup).digest();
  }

  /* ---------------------------------------------------------------- sign-up */

  async registerStart(rawEmail: string, registrationRequest: string, clientIp: string) {
    const ip = ipLimitKey(clientIp);
    if (!this.registerPerIp.hit(ip)) throw new AccountError("rate_limited");
    const email = normalizeEmail(rawEmail);
    if (!email) throw new AccountError("bad_request");
    if (!this.config.isEmailAllowed(email)) throw new AccountError("not_allowed");
    const existing = await this.db.query("SELECT 1 FROM accounts WHERE email_norm = $1", [email]);
    if (existing.rowCount) throw new AccountError("unavailable");

    const accountId = randomUUID();
    const { registrationResponse } = opaqueCall(() =>
      opaque.server.createRegistrationResponse({ serverSetup: this.setup, userIdentifier: accountId, registrationRequest }),
    );
    const registrationId = randomBytes(24).toString("base64url");
    if (!this.registrations.put(registrationId, { email, accountId })) throw new AccountError("busy");
    return { registrationId, accountId, registrationResponse };
  }

  async registerFinish(input: {
    registrationId: string;
    registrationRecord: string;
    identitySignPub: string;
    identityBoxPub: string;
    masterByPassword: string;
    masterByRecovery: string;
    device: DeviceInput;
  }): Promise<SessionGrant> {
    const pending = this.registrations.take(input.registrationId);
    if (!pending) throw new AccountError("expired");
    const signPub = b64(input.identitySignPub, 32);
    const boxPub = b64(input.identityBoxPub, 32);
    const byPassword = b64(input.masterByPassword, 72);
    const byRecovery = b64(input.masterByRecovery, 72);
    const device = this.checkDevice(input.device, pending.accountId, signPub);
    if (typeof input.registrationRecord !== "string" || input.registrationRecord.length > 1024) {
      throw new AccountError("bad_request");
    }
    try {
      return await withTx(this.db, async (tx) => {
        await tx.query(
          `INSERT INTO accounts (id, email_norm, opaque_record, identity_sign_pub, identity_box_pub, master_by_password, master_by_recovery)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [pending.accountId, pending.email, input.registrationRecord, signPub, boxPub, byPassword, byRecovery],
        );
        return this.createDeviceSession(tx, pending.accountId, device);
      });
    } catch (e) {
      if (pgCode(e) === "23505") throw new AccountError("unavailable"); // email or device key taken
      throw e;
    }
  }

  /* ---------------------------------------------------------------- login */

  async loginStart(rawEmail: string, startLoginRequest: string, clientIp: string) {
    const ip = ipLimitKey(clientIp);
    if (!this.loginPerIp.hit(ip)) throw new AccountError("rate_limited");
    const email = normalizeEmail(rawEmail);
    if (!email) throw new AccountError("bad_request");
    if (!this.loginPerEmailIp.hit(`${email}|${ip}`)) throw new AccountError("rate_limited");
    if (!this.loginPerEmail.hit(email)) throw new AccountError("rate_limited");

    const row = (
      await this.db.query<{ id: string; opaque_record: string }>(
        "SELECT id, opaque_record FROM accounts WHERE email_norm = $1",
        [email],
      )
    ).rows[0];
    // Unknown email: OPAQUE answers with a decoy indistinguishable from a real response.
    const { loginResponse, serverLoginState } = opaqueCall(() =>
      opaque.server.startLogin({
        serverSetup: this.setup,
        userIdentifier: row?.id ?? this.decoyId(email),
        registrationRecord: row?.opaque_record ?? null,
        startLoginRequest,
      }),
    );
    const loginId = randomBytes(24).toString("base64url");
    if (!this.logins.put(loginId, { accountId: row?.id ?? null, state: serverLoginState })) {
      throw new AccountError("busy");
    }
    return { loginId, loginResponse };
  }

  async loginFinish(loginId: string, finishLoginRequest: string) {
    const pending = this.logins.take(loginId);
    if (!pending) throw new AccountError("expired");
    try {
      opaque.server.finishLogin({ finishLoginRequest, serverLoginState: pending.state });
    } catch {
      throw new AccountError("invalid_credentials");
    }
    if (!pending.accountId) throw new AccountError("invalid_credentials");
    const row = (
      await this.db.query<{ identity_sign_pub: Buffer; identity_box_pub: Buffer; master_by_password: Buffer }>(
        "SELECT identity_sign_pub, identity_box_pub, master_by_password FROM accounts WHERE id = $1",
        [pending.accountId],
      )
    ).rows[0];
    if (!row) throw new AccountError("invalid_credentials");
    const ticket = randomBytes(32).toString("base64url");
    if (!this.tickets.put(ticket, { accountId: pending.accountId })) throw new AccountError("busy");
    return {
      accountId: pending.accountId,
      identitySignPub: toBase64(row.identity_sign_pub),
      identityBoxPub: toBase64(row.identity_box_pub),
      masterByPassword: toBase64(row.master_by_password),
      ticket,
    };
  }

  /** Second half of login: the client has opened its master key and certified a new device. */
  async addDevice(ticket: string, input: DeviceInput): Promise<SessionGrant> {
    const pending = this.tickets.take(ticket);
    if (!pending) throw new AccountError("expired");
    const identity = await this.identityPub(pending.accountId);
    const device = this.checkDevice(input, pending.accountId, identity);
    return this.insertDevice(pending.accountId, device);
  }

  /* ---------------------------------------------------------------- sessions and devices */

  async authenticate(token: unknown): Promise<Session | null> {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const tokenHash = hashToken(token);
    const row = (
      await this.db.query<{ account_id: string; device_id: string; sign_pub: Buffer; expires_at: Date }>(
        `SELECT d.account_id, d.id AS device_id, d.sign_pub, s.expires_at
           FROM sessions s JOIN devices d ON d.id = s.device_id
          WHERE s.token_hash = $1 AND s.expires_at > now() AND d.revoked_at IS NULL`,
        [tokenHash],
      )
    ).rows[0];
    if (!row) return null;
    // Sliding expiry, written at most about once a day per session.
    if (row.expires_at.getTime() - this.now() < this.sessionTtlMs - 24 * 60 * MINUTE) {
      await this.db.query(
        "UPDATE sessions SET expires_at = $2 WHERE token_hash = $1",
        [tokenHash, new Date(this.now() + this.sessionTtlMs)],
      );
      await this.db.query("UPDATE devices SET last_seen_at = now() WHERE id = $1", [row.device_id]);
    }
    return { accountId: row.account_id, deviceId: row.device_id, devicePub: new Uint8Array(row.sign_pub), tokenHash };
  }

  async listDevices(session: Session) {
    const rows = (
      await this.db.query<{ id: string; name: string; sign_pub: Buffer; cert: Buffer; created_at: Date; last_seen_at: Date; revoked_at: Date | null; signed_in: boolean }>(
        `SELECT id, name, sign_pub, cert, created_at, last_seen_at, revoked_at,
                revoked_at IS NULL AND EXISTS (SELECT 1 FROM sessions s WHERE s.device_id = devices.id AND s.expires_at > now()) AS signed_in
           FROM devices WHERE account_id = $1 ORDER BY created_at`,
        [session.accountId],
      )
    ).rows;
    return rows.map((r) => ({
      deviceId: r.id,
      name: r.name,
      signPub: toBase64(r.sign_pub),
      cert: toBase64(r.cert),
      createdAt: r.created_at.toISOString(),
      lastSeenAt: r.last_seen_at.toISOString(),
      revoked: r.revoked_at !== null,
      signedIn: r.signed_in,
      current: r.id === session.deviceId,
    }));
  }

  async revokeDevice(session: Session, deviceId: string): Promise<void> {
    if (!UUID_RE.test(deviceId)) throw new AccountError("not_found");
    const done = await withTx(this.db, async (tx) => {
      const r = await tx.query(
        "UPDATE devices SET revoked_at = now() WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL",
        [deviceId, session.accountId],
      );
      if (!r.rowCount) return false;
      await tx.query("DELETE FROM sessions WHERE device_id = $1", [deviceId]);
      return true;
    });
    if (!done) throw new AccountError("not_found");
    this.config.onDeviceRevoked?.(deviceId);
  }

  async logout(session: Session): Promise<void> {
    const r = await this.db.query<{ device_id: string }>(
      "DELETE FROM sessions WHERE token_hash = $1 RETURNING device_id",
      [session.tokenHash],
    );
    this.sessionsEnded(r.rows);
  }

  async account(session: Session) {
    const row = (
      await this.db.query<{ email_norm: string; identity_sign_pub: Buffer; identity_box_pub: Buffer }>(
        "SELECT email_norm, identity_sign_pub, identity_box_pub FROM accounts WHERE id = $1",
        [session.accountId],
      )
    ).rows[0];
    if (!row) throw new AccountError("unauthenticated");
    return {
      accountId: session.accountId,
      email: row.email_norm,
      identitySignPub: toBase64(row.identity_sign_pub),
      identityBoxPub: toBase64(row.identity_box_pub),
    };
  }

  /* ---------------------------------------------------------------- password change */

  async passwordStart(session: Session, registrationRequest: string) {
    const { registrationResponse } = opaqueCall(() =>
      opaque.server.createRegistrationResponse({ serverSetup: this.setup, userIdentifier: session.accountId, registrationRequest }),
    );
    const challenge = randomBytes(32);
    const changeId = randomBytes(24).toString("base64url");
    if (!this.passwordChanges.put(changeId, { accountId: session.accountId, challenge })) throw new AccountError("busy");
    return { changeId, registrationResponse, challenge: toBase64(challenge) };
  }

  /**
   * Requires a proof made with the account identity key, so a stolen session token alone
   * cannot replace the password (it would need the master key too). Other sessions end.
   */
  async passwordFinish(
    session: Session,
    input: { changeId: string; registrationRecord: string; masterByPassword: string; proof: string },
  ): Promise<void> {
    const pending = this.passwordChanges.take(input.changeId);
    if (!pending || pending.accountId !== session.accountId) throw new AccountError("expired");
    const byPassword = b64(input.masterByPassword, 72);
    const proof = b64(input.proof, 64);
    if (typeof input.registrationRecord !== "string" || input.registrationRecord.length > 1024) {
      throw new AccountError("bad_request");
    }
    const identity = await this.identityPub(session.accountId);
    const ok = verifyAccountProof(identity, pending.challenge, session.accountId, [enc(input.registrationRecord), byPassword], proof);
    if (!ok) throw new AccountError("invalid_credentials");
    const ended = await withTx(this.db, async (tx) => {
      await tx.query(
        "UPDATE accounts SET opaque_record = $2, master_by_password = $3, updated_at = now() WHERE id = $1",
        [session.accountId, input.registrationRecord, byPassword],
      );
      const r = await tx.query<{ device_id: string }>(
        `DELETE FROM sessions WHERE token_hash <> $2
            AND device_id IN (SELECT id FROM devices WHERE account_id = $1) RETURNING device_id`,
        [session.accountId, session.tokenHash],
      );
      return r.rows;
    });
    this.sessionsEnded(ended);
  }

  /* ---------------------------------------------------------------- recovery (24 words) */

  async recoveryStart(rawEmail: string, registrationRequest: string, clientIp: string) {
    const ip = ipLimitKey(clientIp);
    if (!this.recoveryPerIp.hit(ip)) throw new AccountError("rate_limited");
    const email = normalizeEmail(rawEmail);
    if (!email) throw new AccountError("bad_request");
    if (!this.recoveryPerEmailIp.hit(`${email}|${ip}`)) throw new AccountError("rate_limited");
    if (!this.recoveryPerEmail.hit(email)) throw new AccountError("rate_limited");

    const row = (
      await this.db.query<{ id: string; identity_sign_pub: Buffer; identity_box_pub: Buffer; master_by_recovery: Buffer }>(
        "SELECT id, identity_sign_pub, identity_box_pub, master_by_recovery FROM accounts WHERE email_norm = $1",
        [email],
      )
    ).rows[0];
    // The wrapped key is safe to hand out (it needs the 256-bit phrase); for unknown emails
    // a stable decoy of the same shape is returned so the answer reveals nothing.
    const data = row
      ? {
          accountId: row.id,
          identitySignPub: toBase64(row.identity_sign_pub),
          identityBoxPub: toBase64(row.identity_box_pub),
          masterByRecovery: toBase64(row.master_by_recovery),
        }
      : this.decoyRecovery(email);
    const { registrationResponse } = opaqueCall(() =>
      opaque.server.createRegistrationResponse({ serverSetup: this.setup, userIdentifier: data.accountId, registrationRequest }),
    );
    const challenge = randomBytes(32);
    const recoveryId = randomBytes(24).toString("base64url");
    if (!this.recoveries.put(recoveryId, { accountId: row?.id ?? null, challenge })) throw new AccountError("busy");
    return { recoveryId, ...data, registrationResponse, challenge: toBase64(challenge) };
  }

  /** Sets a new password from the recovery phrase; every existing session of the account ends. */
  async recoveryFinish(input: {
    recoveryId: string;
    registrationRecord: string;
    masterByPassword: string;
    proof: string;
    device: DeviceInput;
  }): Promise<SessionGrant> {
    const pending = this.recoveries.take(input.recoveryId);
    if (!pending) throw new AccountError("expired");
    const byPassword = b64(input.masterByPassword, 72);
    const proof = b64(input.proof, 64);
    if (typeof input.registrationRecord !== "string" || input.registrationRecord.length > 1024) {
      throw new AccountError("bad_request");
    }
    if (!pending.accountId) throw new AccountError("invalid_credentials");
    const accountId = pending.accountId;
    const identity = await this.identityPub(accountId);
    const device = this.checkDevice(input.device, accountId, identity);
    const ok = verifyAccountProof(
      identity,
      pending.challenge,
      accountId,
      [enc(input.registrationRecord), byPassword, device.signPub, device.cert],
      proof,
    );
    if (!ok) throw new AccountError("invalid_credentials");
    try {
      const { created, ended } = await withTx(this.db, async (tx) => {
        await tx.query(
          "UPDATE accounts SET opaque_record = $2, master_by_password = $3, updated_at = now() WHERE id = $1",
          [accountId, input.registrationRecord, byPassword],
        );
        const r = await tx.query<{ device_id: string }>(
          "DELETE FROM sessions WHERE device_id IN (SELECT id FROM devices WHERE account_id = $1) RETURNING device_id",
          [accountId],
        );
        return { created: await this.createDeviceSession(tx, accountId, device), ended: r.rows };
      });
      this.sessionsEnded(ended);
      return created;
    } catch (e) {
      if (pgCode(e) === "23505") throw new AccountError("unavailable");
      throw e;
    }
  }

  /* ---------------------------------------------------------------- helpers */

  private checkDevice(input: DeviceInput | undefined, accountId: string, identitySignPub: Uint8Array) {
    if (typeof input !== "object" || input === null) throw new AccountError("bad_request");
    const signPub = b64(input.signPub, 32);
    const cert = b64(input.cert, 64);
    const name = deviceName(input.name);
    if (!verifyDeviceCert(identitySignPub, accountId, signPub, cert)) throw new AccountError("bad_request");
    return { signPub, cert, name };
  }

  private async identityPub(accountId: string): Promise<Uint8Array> {
    const row = (
      await this.db.query<{ identity_sign_pub: Buffer }>("SELECT identity_sign_pub FROM accounts WHERE id = $1", [accountId])
    ).rows[0];
    if (!row) throw new AccountError("invalid_credentials");
    return new Uint8Array(row.identity_sign_pub);
  }

  private async insertDevice(accountId: string, device: { signPub: Uint8Array; cert: Uint8Array; name: string }) {
    try {
      return await withTx(this.db, (tx) => this.createDeviceSession(tx, accountId, device));
    } catch (e) {
      if (pgCode(e) === "23505") throw new AccountError("unavailable"); // device key already registered
      throw e;
    }
  }

  private async createDeviceSession(
    tx: Tx,
    accountId: string,
    device: { signPub: Uint8Array; cert: Uint8Array; name: string },
  ): Promise<SessionGrant> {
    const deviceId = randomUUID();
    await tx.query("INSERT INTO devices (id, account_id, sign_pub, cert, name) VALUES ($1, $2, $3, $4, $5)", [
      deviceId,
      accountId,
      device.signPub,
      device.cert,
      device.name,
    ]);
    const sessionToken = randomBytes(32).toString("base64url");
    await tx.query("INSERT INTO sessions (token_hash, device_id, expires_at) VALUES ($1, $2, $3)", [
      hashToken(sessionToken),
      deviceId,
      new Date(this.now() + this.sessionTtlMs),
    ]);
    return { accountId, deviceId, sessionToken };
  }

  private sessionsEnded(rows: { device_id: string }[]): void {
    if (rows.length) this.config.onSessionsEnded?.([...new Set(rows.map((r) => r.device_id))]);
  }

  private decoyBytes(email: string, label: string, n: number): Buffer {
    const out = Buffer.alloc(n);
    let filled = 0;
    for (let i = 0; filled < n; i++) {
      const block = createHmac("sha256", this.fakeKey).update(`${label}|${i}|${email}`).digest();
      filled += block.copy(out, filled);
    }
    return out;
  }

  private decoyId(email: string): string {
    const b = this.decoyBytes(email, "id", 16);
    b[6] = (b[6]! & 0x0f) | 0x40; // shaped like a v4 UUID, as real ids are
    b[8] = (b[8]! & 0x3f) | 0x80;
    const h = b.toString("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  private decoyRecovery(email: string) {
    // Derived exactly like real identity keys, so they are valid points like real ones.
    const keys = deriveAccountKeys(new Uint8Array(this.decoyBytes(email, "identity", 32)));
    return {
      accountId: this.decoyId(email),
      identitySignPub: toBase64(keys.identitySign.publicKey),
      identityBoxPub: toBase64(keys.identityBox.publicKey),
      masterByRecovery: toBase64(this.decoyBytes(email, "master", 72)),
    };
  }
}

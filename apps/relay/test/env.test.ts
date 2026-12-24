import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { Accounts } from "../src/accounts.ts";
import { dbConfigFromEnv } from "../src/env.ts";
import { buildHttp } from "../src/http.ts";
import { ipLimitKey } from "../src/limits.ts";

describe("client IP", () => {
  const ipSeen = async (remoteAddress: string, forwarded?: string) => {
    let seen = "";
    const accounts = { loginStart: async (_email: string, _request: string, ip: string) => ((seen = ip), {}) };
    const app = buildHttp(accounts as unknown as Accounts, { log: () => {} });
    await app.inject({
      method: "POST",
      url: "/v1/login/start",
      remoteAddress,
      headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded },
      payload: { email: "a@example.com", startLoginRequest: "abc" },
    });
    await app.close();
    return seen;
  };

  it("is the one a proxy on this machine reports, not one the client made up before it", async () => {
    expect(await ipSeen("127.0.0.1", "203.0.113.7")).toBe("203.0.113.7");
    expect(await ipSeen("::1", "198.51.100.1, 203.0.113.7")).toBe("203.0.113.7");
    expect(await ipSeen("127.0.0.1")).toBe("127.0.0.1");
  });

  it("ignores the header from any other machine", async () => {
    expect(await ipSeen("203.0.113.7", "198.51.100.1")).toBe("203.0.113.7");
    expect(await ipSeen("172.17.0.1", "198.51.100.1")).toBe("172.17.0.1");
  });
});

describe("database settings", () => {
  const keys = ["DATABASE_URL", "DB_SCHEMA", "DB_CA_FILE", "DB_TLS_SERVERNAME"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const dir = mkdtempSync(join(tmpdir(), "ghichu-env-"));
  const caFile = join(dir, "ca.pem");
  writeFileSync(caFile, "-----BEGIN CERTIFICATE-----\nMA==\n-----END CERTIFICATE-----\n");
  const set = (env: Partial<Record<(typeof keys)[number], string>>) => {
    for (const k of keys) delete process.env[k];
    Object.assign(process.env, { DB_SCHEMA: "staging", ...env });
  };
  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("pins the certificate and the name in it for a remote database", () => {
    set({ DATABASE_URL: "postgres://u:p@203.0.113.7:5432/db", DB_CA_FILE: caFile, DB_TLS_SERVERNAME: "V1" });
    const c = dbConfigFromEnv();
    expect(c.ssl).toMatchObject({ rejectUnauthorized: true, servername: "V1" });
    expect(String((c.ssl as { ca: string }).ca)).toContain("BEGIN CERTIFICATE");
  });

  it("refuses a remote database without a pinned certificate, or ssl parameters in the URL", () => {
    set({ DATABASE_URL: "postgres://u:p@203.0.113.7:5432/db" });
    expect(() => dbConfigFromEnv()).toThrow(/DB_CA_FILE/);
    // pg copies query parameters over the config: ?host= would reach another server
    // without TLS, ?options= would pick another schema.
    for (const q of ["?sslmode=no-verify", "?host=203.0.113.5", "?options=-c%20search_path%3Dpublic", "?application_name=x"]) {
      set({ DATABASE_URL: `postgres://u:p@localhost:5432/db${q}`, DB_CA_FILE: caFile });
      expect(() => dbConfigFromEnv()).toThrow(/query parameters/);
    }
  });

  it("never puts the password in an error", () => {
    set({ DATABASE_URL: "postgres://u:hunter2-secret@203.0.113.7:5432/db?sslmode=require" });
    let message = "no error";
    try {
      dbConfigFromEnv();
    } catch (e) {
      message = String(e);
    }
    expect(message).toMatch(/query parameters/);
    expect(message).not.toContain("hunter2-secret");
  });

  it("allows a local database without TLS", () => {
    set({ DATABASE_URL: "postgres://u:p@127.0.0.1:5432/db" });
    expect(dbConfigFromEnv().ssl).toBeUndefined();
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));
});

describe("rate-limit key of a client IP", () => {
  it("is the address for IPv4, also when IPv4-mapped", () => {
    expect(ipLimitKey("203.0.113.7")).toBe("203.0.113.7");
    expect(ipLimitKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(ipLimitKey("::ffff:cb00:7107")).toBe("203.0.113.7");
    expect(ipLimitKey("0:0:0:0:0:FFFF:203.0.113.7")).toBe("203.0.113.7");
  });

  it("is the /64 for IPv6, however the address is written", () => {
    const k = "2001:db8:aa:1::/64";
    for (const ip of ["2001:db8:aa:1::1", "2001:0db8:00aa:0001:ffff:1:2:3", "2001:DB8:AA:1:0:0:0:9", "2001:db8:aa:1::5%eth0"]) {
      expect(ipLimitKey(ip)).toBe(k);
    }
    expect(ipLimitKey("2001:db8:aa:2::1")).not.toBe(k);
    expect(ipLimitKey("::1")).toBe("0:0:0:0::/64");
    expect(ipLimitKey("2001:db8::")).toBe("2001:db8:0:0::/64");
    expect(ipLimitKey("1::2:3:4:5:6.7.8.9")).toBe("1:0:2:3::/64");
    expect(ipLimitKey("64:ff9b::203.0.113.7")).toBe("64:ff9b:0:0::/64");
  });
});

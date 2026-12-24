/**
 * Configuration from environment variables. Secrets are read here and never logged.
 *
 *   DATABASE_URL         postgres://user:password@host:5432/db           (required)
 *   DB_SCHEMA            environment schema, e.g. staging or production   (required)
 *   DB_CA_FILE           PEM of the database server certificate/CA; TLS is required and
 *                        the certificate is verified. Required unless the database is local.
 *   DB_TLS_SERVERNAME    name in that certificate when it does not match the host, e.g. a
 *                        self-signed certificate made for "V1" on a server reached by IP.
 *                        Put no query parameters in DATABASE_URL: pg would let them override
 *                        the host, the schema and these TLS checks.
 *   OPAQUE_SERVER_SETUP  output of `npm run opaque:setup` (secret, keep a backup)
 *   ALLOWED_EMAILS       comma-separated emails allowed to sign up          (required)
 *   HOST / PORT          listen address, default 127.0.0.1:8787
 */
import { readFileSync } from "node:fs";
import type { DbConfig } from "./db.ts";
import { normalizeEmail } from "./accounts.ts";

function required(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) throw new Error(`missing environment variable ${name}`);
  return v.trim();
}

export function dbConfigFromEnv(): DbConfig {
  const connectionString = required("DATABASE_URL");
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("DATABASE_URL is not a valid URL");
  }
  // Never echo the URL: it holds the password. pg copies every query parameter over the
  // config (?host= changes the server, ?options= the schema, ?sslmode= the TLS checks), so
  // none is accepted: the host checked below is then the host pg connects to.
  if (url.search !== "" || url.hash !== "") {
    throw new Error("DATABASE_URL must not carry query parameters (ssl, host, options…); use DB_CA_FILE and DB_TLS_SERVERNAME");
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  const ca = process.env.DB_CA_FILE?.trim();
  if (!ca && !local) throw new Error("DB_CA_FILE is required for a database that is not on this machine");
  const servername = process.env.DB_TLS_SERVERNAME?.trim();
  return {
    connectionString,
    schema: required("DB_SCHEMA"),
    max: 10,
    ssl: ca ? { ca: readFileSync(ca, "utf8"), rejectUnauthorized: true, ...(servername ? { servername } : {}) } : undefined,
  };
}

export function serverEnv() {
  const allowed = new Set(
    required("ALLOWED_EMAILS")
      .split(",")
      .map((e) => normalizeEmail(e))
      .filter((e): e is string => e !== null),
  );
  if (allowed.size === 0) throw new Error("ALLOWED_EMAILS has no valid email");
  const port = Number(process.env.PORT ?? 8787);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error("invalid PORT");
  return {
    opaqueServerSetup: required("OPAQUE_SERVER_SETUP"),
    isEmailAllowed: (email: string) => allowed.has(email),
    host: process.env.HOST?.trim() || "127.0.0.1",
    port,
  };
}

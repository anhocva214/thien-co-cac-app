/**
 * Test helper: a real server on a fresh random schema of the local test PostgreSQL
 * (see vitest.global-setup.ts). Never point this at the VPS database.
 */
import * as opaque from "@serenity-kit/opaque";
import { randomBytes } from "node:crypto";
import { createDb, type Db } from "./db.ts";
import { migrate } from "./migrate.ts";
import { startServer, type RunningServer } from "./server.ts";

export interface TestServer extends RunningServer {
  db: Db;
  schema: string;
  opaqueServerSetup: string;
  logs: string[];
  /** Every row of every table as JSON text, to prove what the server keeps. */
  dumpAll(): Promise<string>;
}

export async function startTestServer(
  pgUrl: string,
  options: {
    isEmailAllowed?: (email: string) => boolean;
    /** Read the client IP from X-Forwarded-For (one proxy), to test per-IP limits. */
    trustProxy?: number;
    /** Reuse an existing schema and setup, to simulate a restart that keeps the data. */
    restartOf?: { schema: string; opaqueServerSetup: string };
  } = {},
): Promise<TestServer> {
  // No query string: pg would let ?host= point the "local" URL at another server.
  if (!/^postgres(?:ql)?:\/\/[^@/?#]+@127\.0\.0\.1:\d+\/[A-Za-z0-9_]+$/.test(pgUrl)) {
    throw new Error("test server only runs against the local test database");
  }
  await opaque.ready;
  const schema = options.restartOf?.schema ?? `t_${randomBytes(8).toString("hex")}`;
  const opaqueServerSetup = options.restartOf?.opaqueServerSetup ?? opaque.server.createSetup();
  const db = createDb({ connectionString: pgUrl, schema, max: 5 });
  await migrate(db, schema);
  const logs: string[] = [];
  const server = await startServer({
    db,
    opaqueServerSetup,
    isEmailAllowed: options.isEmailAllowed ?? ((e) => !e.startsWith("blocked")),
    // Tests create many accounts from one IP; every other limit stays at its real value.
    registerPerIpLimit: 10_000,
    trustProxy: options.trustProxy ?? false,
    log: (line) => logs.push(line),
  });
  return {
    ...server,
    db,
    schema,
    opaqueServerSetup,
    logs,
    async dumpAll() {
      const tables = ["accounts", "devices", "sessions", "notes", "note_members", "note_updates", "signer_clocks"];
      const parts: string[] = [];
      for (const t of tables) {
        const r = await db.query<{ j: unknown }>(`SELECT row_to_json(x) AS j FROM ${t} x`);
        parts.push(JSON.stringify(r.rows.map((row) => row.j)));
      }
      return parts.join("\n");
    },
    async close() {
      await server.close();
      await db.end();
    },
  };
}

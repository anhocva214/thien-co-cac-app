/**
 * PostgreSQL access. One schema per environment inside the same database (staging,
 * production), selected with search_path so queries never name a schema.
 */
import pg from "pg";

export const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export interface DbConfig {
  connectionString: string;
  schema: string;
  /** Pool size. The VPS database is shared with other projects: keep this small. */
  max?: number;
  ssl?: pg.PoolConfig["ssl"];
}

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createDb(config: DbConfig): Db {
  if (!SCHEMA_RE.test(config.schema)) throw new Error("invalid schema name");
  const pool = new pg.Pool({
    connectionString: config.connectionString,
    max: config.max ?? 10,
    ssl: config.ssl,
    // search_path selects the environment; statement_timeout stops a stuck query from
    // holding a pooled connection forever.
    options: `-c search_path=${config.schema} -c statement_timeout=15000`,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
  });
  // An idle client losing its connection must not crash the process.
  pool.on("error", () => {});
  return pool;
}

export async function withTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** bigint columns come back as strings; every value we store fits a JS safe integer. */
export function toInt(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(n)) throw new Error("integer out of range");
  return n;
}

/** Postgres error code for unique_violation / foreign_key_violation. */
export function pgCode(e: unknown): string | undefined {
  return typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : undefined;
}

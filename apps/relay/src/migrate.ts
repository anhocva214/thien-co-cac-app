/**
 * Forward-only SQL migrations: migrations/NNN_name.sql applied in order, each in its own
 * transaction, recorded in <schema>.schema_migrations. An advisory lock keeps two deploys
 * from migrating the same schema at once.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SCHEMA_RE, type Db } from "./db.ts";

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const FILE_RE = /^\d{3}_[a-z0-9_]+\.sql$/;

function migrationFiles(dir: string): string[] {
  return readdirSync(dir).filter((f) => FILE_RE.test(f)).sort();
}

/** Migrations not yet applied to the schema (all of them if the schema is new). Read-only. */
export async function pendingMigrations(db: Db, schema: string, dir = MIGRATIONS_DIR): Promise<string[]> {
  if (!SCHEMA_RE.test(schema)) throw new Error("invalid schema name");
  const exists = await db.query("SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'schema_migrations'", [schema]);
  const done = new Set<string>();
  if (exists.rowCount) {
    for (const r of (await db.query<{ name: string }>(`SELECT name FROM ${schema}.schema_migrations`)).rows) done.add(r.name);
  }
  return migrationFiles(dir).filter((f) => !done.has(f));
}

export async function migrate(db: Db, schema: string, dir = MIGRATIONS_DIR): Promise<string[]> {
  if (!SCHEMA_RE.test(schema)) throw new Error("invalid schema name");
  const files = migrationFiles(dir);
  const client = await db.connect();
  const lockKey = `ghichu-migrate:${schema}`;
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [lockKey]);
    // schema is validated above; identifiers cannot be bound as parameters.
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${schema}.schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const done = new Set(
      (await client.query<{ name: string }>(`SELECT name FROM ${schema}.schema_migrations`)).rows.map((r) => r.name),
    );
    const applied: string[] = [];
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = readFileSync(join(dir, file), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(`SET LOCAL search_path TO ${schema}`);
        await client.query(sql);
        await client.query(`INSERT INTO ${schema}.schema_migrations (name) VALUES ($1)`, [file]);
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`migration ${file} failed: ${(e as Error).message}`);
      }
      applied.push(file);
    }
    return applied;
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lockKey]).catch(() => {});
    client.release();
  }
}

import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createDb, type Db } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";

let admin: Db;
const schema = () => `t_${randomBytes(6).toString("hex")}`;

beforeAll(() => {
  admin = createDb({ connectionString: inject("pgUrl"), schema: "public", max: 4 });
});
afterAll(async () => {
  await admin.end();
});

async function tablesIn(s: string): Promise<string[]> {
  const r = await admin.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY 1",
    [s],
  );
  return r.rows.map((x) => x.table_name);
}

describe("migrations", () => {
  it("creates every table inside the chosen schema only, and is idempotent", async () => {
    const s = schema();
    const db = createDb({ connectionString: inject("pgUrl"), schema: s, max: 2 });
    try {
      expect(await migrate(db, s)).toEqual(["001_init.sql"]);
      expect(await tablesIn(s)).toEqual([
        "accounts", "devices", "note_members", "note_updates", "notes", "schema_migrations", "sessions", "signer_clocks",
      ]);
      expect(await tablesIn("public")).not.toContain("accounts");
      expect(await migrate(db, s)).toEqual([]);
    } finally {
      await db.end();
    }
  });

  it("keeps two environments apart in the same database", async () => {
    const staging = schema();
    const production = schema();
    const a = createDb({ connectionString: inject("pgUrl"), schema: staging, max: 2 });
    const b = createDb({ connectionString: inject("pgUrl"), schema: production, max: 2 });
    try {
      await migrate(a, staging);
      await migrate(b, production);
      await a.query("INSERT INTO accounts (id, email_norm, opaque_record, identity_sign_pub, identity_box_pub, master_by_password, master_by_recovery) VALUES (gen_random_uuid(), 'a@x.vn', 'r', $1, $1, $2, $2)", [randomBytes(32), randomBytes(72)]);
      expect((await a.query("SELECT count(*)::int n FROM accounts")).rows[0].n).toBe(1);
      expect((await b.query("SELECT count(*)::int n FROM accounts")).rows[0].n).toBe(0);
    } finally {
      await a.end();
      await b.end();
    }
  });

  it("runs once when two deploys migrate at the same time", async () => {
    const s = schema();
    const a = createDb({ connectionString: inject("pgUrl"), schema: s, max: 2 });
    const b = createDb({ connectionString: inject("pgUrl"), schema: s, max: 2 });
    try {
      const [ra, rb] = await Promise.all([migrate(a, s), migrate(b, s)]);
      expect([...ra, ...rb]).toEqual(["001_init.sql"]);
    } finally {
      await a.end();
      await b.end();
    }
  });

  it("rolls back a failing migration completely and reports which one failed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghichu-mig-"));
    writeFileSync(join(dir, "001_ok.sql"), "CREATE TABLE kept (id int);");
    writeFileSync(join(dir, "002_bad.sql"), "CREATE TABLE half (id int); SELECT * FROM missing_table;");
    const s = schema();
    const db = createDb({ connectionString: inject("pgUrl"), schema: s, max: 2 });
    try {
      await expect(migrate(db, s, dir)).rejects.toThrow(/002_bad\.sql/);
      expect(await tablesIn(s)).toEqual(["kept", "schema_migrations"]);
    } finally {
      await db.end();
    }
  });

  it("refuses schema names that are not plain identifiers", async () => {
    expect(() => createDb({ connectionString: inject("pgUrl"), schema: "x; DROP TABLE y" })).toThrow();
    await expect(migrate(admin, "public; DROP SCHEMA public")).rejects.toThrow("invalid schema name");
  });
});

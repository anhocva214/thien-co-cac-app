/** Deploy step: applies pending migrations to DB_SCHEMA. Prints file names only. */
import { createDb } from "./db.ts";
import { dbConfigFromEnv } from "./env.ts";
import { migrate } from "./migrate.ts";

const config = dbConfigFromEnv();
const db = createDb({ ...config, max: 1 });
try {
  const applied = await migrate(db, config.schema);
  console.log(applied.length ? `applied to "${config.schema}": ${applied.join(", ")}` : `"${config.schema}" is up to date`);
} finally {
  await db.end();
}

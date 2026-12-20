import { createDb } from "./db.ts";
import { dbConfigFromEnv, serverEnv } from "./env.ts";
import { pendingMigrations } from "./migrate.ts";
import { startServer } from "./server.ts";

const log = (line: string) => console.log(`[server] ${new Date().toISOString()} ${line}`);

const dbConfig = dbConfigFromEnv();
const env = serverEnv();
const db = createDb(dbConfig);

// Names and emails are Unicode (Vietnamese); a non-UTF8 database would reject them.
const encoding = (await db.query<{ server_encoding: string }>("SHOW server_encoding")).rows[0]?.server_encoding;
if (encoding !== "UTF8") {
  console.error(`[server] database encoding is ${encoding}, expected UTF8`);
  await db.end();
  process.exit(1);
}

// Refuse to serve on an outdated schema; migrations run as a separate deploy step.
const pending = await pendingMigrations(db, dbConfig.schema);
if (pending.length > 0) {
  console.error(`[server] schema "${dbConfig.schema}" has pending migrations: ${pending.join(", ")} (run npm run migrate)`);
  await db.end();
  process.exit(1);
}

const server = await startServer({ db, ...env, log });
log(`listening on ${server.url} (schema ${dbConfig.schema})`);

const shutdown = () => {
  void server
    .close()
    .then(() => db.end())
    .then(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

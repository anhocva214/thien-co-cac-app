import { startRelay } from "./relay.ts";

const port = Number(process.env.PORT ?? 8787);
// Loopback only: this spike relay has no TLS and keeps data in memory.
const relay = await startRelay({
  port,
  host: "127.0.0.1",
  log: (line) => console.log(`[relay] ${new Date().toISOString()} ${line}`),
});
console.log(`[relay] listening on ws://127.0.0.1:${relay.port}`);

const shutdown = () => {
  void relay.close().then(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

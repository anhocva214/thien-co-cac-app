/**
 * The sync server: HTTP account API and the WebSocket sync endpoint on one port.
 */
import * as opaque from "@serenity-kit/opaque";
import { initCrypto } from "@ghichu/crypto";
import { Accounts } from "./accounts.ts";
import type { Db } from "./db.ts";
import { buildHttp } from "./http.ts";
import { attachSync, type SyncServer } from "./relay.ts";
import { NoteStore } from "./store.ts";

export const SYNC_PATH = "/v1/sync";

export interface ServerConfig {
  db: Db;
  opaqueServerSetup: string;
  isEmailAllowed: (normalizedEmail: string) => boolean;
  host?: string;
  port?: number;
  /** Behind a reverse proxy only: proxy count or addresses (rate limits use the client IP). */
  trustProxy?: false | number | string;
  registerPerIpLimit?: number;
  log?: (line: string) => void;
}

export interface RunningServer {
  port: number;
  /** http://host:port */
  url: string;
  /** ws://host:port/v1/sync */
  syncUrl: string;
  close(): Promise<void>;
}

export async function startServer(config: ServerConfig): Promise<RunningServer> {
  await initCrypto();
  await opaque.ready;
  try {
    opaque.server.getPublicKey(config.opaqueServerSetup);
  } catch {
    // Fail fast: starting with a wrong setup would lock every user out.
    throw new Error("invalid OPAQUE server setup");
  }
  const log = config.log ?? (() => {});
  let sync: SyncServer | null = null;
  const accounts = new Accounts({
    db: config.db,
    opaqueServerSetup: config.opaqueServerSetup,
    isEmailAllowed: config.isEmailAllowed,
    registerPerIpLimit: config.registerPerIpLimit,
    onDeviceRevoked: (deviceId) => sync?.closeDevice(deviceId, "revoked"),
    onSessionsEnded: (deviceIds) => {
      for (const id of deviceIds) sync?.closeDevice(id, "signed_out");
    },
  });
  const app = buildHttp(accounts, { trustProxy: config.trustProxy ?? false, log });
  sync = attachSync(app.server, SYNC_PATH, {
    store: new NoteStore(config.db),
    authenticate: (token) => accounts.authenticate(token),
    log,
  });
  const host = config.host ?? "127.0.0.1";
  await app.listen({ host, port: config.port ?? 0 });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    url: `http://${host}:${port}`,
    syncUrl: `ws://${host}:${port}${SYNC_PATH}`,
    close: async () => {
      sync?.close();
      await app.close();
    },
  };
}

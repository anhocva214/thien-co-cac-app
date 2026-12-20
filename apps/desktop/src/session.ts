/**
 * Spike-only setup (replaced in phase 2): two devices of one account ("Máy A", "Máy B")
 * in one window, each signed in on its own, with its own device key, Y.Doc and socket.
 *
 * The account comes from VITE_SPIKE_EMAIL / VITE_SPIKE_PASSWORD (the email must be in the
 * server's ALLOWED_EMAILS). The first run signs up, later runs log in.
 */
import * as Y from "yjs";
import { fromBase64, generateDocKey, initCrypto, randomId, toBase64, unwrapDocKey, wrapDocKey } from "@ghichu/crypto";
import { AccountApiError, AccountClient, type DeviceIdentity } from "@ghichu/account-client";
import { NoteSync, RelayClient } from "@ghichu/sync-client";

export const SERVER_URL: string = import.meta.env.VITE_SERVER_URL ?? "http://127.0.0.1:8787";
export const RELAY_URL = `${SERVER_URL.replace(/^http/, "ws")}/v1/sync`;
const SNAPSHOT_ID = "snap-0001";

export interface DeviceSession {
  name: string;
  client: RelayClient;
  doc: Y.Doc;
  sync: NoteSync;
  integrityErrors: number;
  /** Last reason the relay (or the size limit) refused our edits; null when fine. */
  rejected: string | null;
}

export interface SpikeSession {
  noteId: string;
  devices: DeviceSession[];
}

async function signIn(api: AccountClient, name: string): Promise<DeviceIdentity> {
  const email = import.meta.env.VITE_SPIKE_EMAIL;
  const password = import.meta.env.VITE_SPIKE_PASSWORD;
  if (!email || !password) throw new Error("set VITE_SPIKE_EMAIL and VITE_SPIKE_PASSWORD");
  try {
    return await api.login(email, password, name);
  } catch (e) {
    if (!(e instanceof AccountApiError) || e.code !== "invalid_credentials") throw e;
    return api.register(email, password, name);
  }
}

async function openDevice(name: string, me: DeviceIdentity, noteId: string, docKey: Uint8Array): Promise<DeviceSession> {
  const client = new RelayClient(RELAY_URL, me.device, { sessionToken: me.sessionToken });
  await client.connect();
  const doc = new Y.Doc();
  const session: DeviceSession = {
    name,
    client,
    doc,
    sync: null as unknown as NoteSync,
    integrityErrors: 0,
    rejected: null,
  };
  session.sync = new NoteSync(client, doc, {
    noteId,
    snapshotId: SNAPSHOT_ID,
    docKey,
    signer: me.device,
    onIntegrityError: () => {
      session.integrityErrors += 1;
    },
    onRejected: (code) => {
      session.rejected = code;
    },
  });
  await session.sync.start();
  return session;
}

async function create(): Promise<SpikeSession> {
  await initCrypto();
  const api = new AccountClient(SERVER_URL);
  const a = await signIn(api, "Máy A");
  const b = await signIn(api, "Máy B");

  const noteId = randomId();
  const docKey = generateDocKey();
  const owner = new RelayClient(RELAY_URL, a.device, { sessionToken: a.sessionToken });
  await owner.connect();
  await owner.request({ t: "create", noteId, wrappedKey: toBase64(wrapDocKey(docKey, a.keys.identityBox.publicKey)) });
  // Device B finds the note through the account and opens its key, as a new device would.
  const listing = await owner.request({ t: "list" });
  owner.disconnect();
  const summary = listing.t === "notes" ? listing.notes.find((x) => x.noteId === noteId) : undefined;
  if (!summary) throw new Error("note not listed");
  const keyForB = unwrapDocKey(fromBase64(summary.wrappedKey), b.keys.identityBox);

  return { noteId, devices: [await openDevice("Máy A", a, noteId, docKey), await openDevice("Máy B", b, noteId, keyForB)] };
}

let sessionPromise: Promise<SpikeSession> | null = null;

/** One session per page load (React StrictMode runs effects twice in dev). */
export function getSpikeSession(): Promise<SpikeSession> {
  sessionPromise ??= create().catch((e) => {
    sessionPromise = null;
    throw e;
  });
  return sessionPromise;
}

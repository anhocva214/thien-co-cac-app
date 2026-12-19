/**
 * Spike-only setup: two simulated devices ("Máy A" owner, "Máy B" invited editor) in one
 * window, each with its own identity, Y.Doc and WebSocket to the relay.
 *
 * The document key reaches B through a sealed box, as it will in phase 4. What the spike
 * does NOT do yet: accounts, persistence, and delivering the wrapped key via the server.
 */
import * as Y from "yjs";
import {
  generateBoxKeyPair,
  generateDocKey,
  generateSigningKeyPair,
  initCrypto,
  randomId,
  toBase64,
  unwrapDocKey,
  wrapDocKey,
  type KeyPair,
} from "@ghichu/crypto";
import { NoteSync, RelayClient } from "@ghichu/sync-client";

export const RELAY_URL: string = import.meta.env.VITE_RELAY_URL ?? "ws://127.0.0.1:8787";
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

async function openDevice(name: string, kp: KeyPair, noteId: string, docKey: Uint8Array): Promise<DeviceSession> {
  const client = new RelayClient(RELAY_URL, kp);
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
    signer: kp,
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
  const noteId = randomId();
  const aKp = generateSigningKeyPair();
  const bKp = generateSigningKeyPair();
  const bBox = generateBoxKeyPair();
  const docKey = generateDocKey();

  const owner = new RelayClient(RELAY_URL, aKp);
  await owner.connect();
  await owner.request({ t: "create", noteId });
  await owner.request({ t: "grant", noteId, member: toBase64(bKp.publicKey), role: "editor" });
  owner.disconnect();

  const keyForB = unwrapDocKey(wrapDocKey(docKey, bBox.publicKey), bBox);
  const a = await openDevice("Máy A", aKp, noteId, docKey);
  const b = await openDevice("Máy B", bKp, noteId, keyForB);
  return { noteId, devices: [a, b] };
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

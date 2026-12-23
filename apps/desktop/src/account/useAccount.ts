/**
 * The account signed in on this machine, and the sync engine that runs while there is one.
 * Main window only. The session (keys and token) lives in the OS key store, never in the page's
 * own storage; without one the app works offline as before.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AccountApiError, AccountClient, type DeviceIdentity, type DeviceInfo } from "@ghichu/account-client";
import { packSession, unpackSession, type StoredSession } from "@ghichu/account-client/session";
import { initCrypto } from "@ghichu/crypto";
import type { Notebook } from "@ghichu/local-store/notebook";
import { listNotes, listTrash } from "@ghichu/local-store/notes";
import { SyncEngine, hasUndecided, readOwner, writeOwner, type EndReason, type SyncStatus } from "@ghichu/sync-engine";
import { tauriFeed } from "../local/backend";
import { getStore } from "../local/store";
import { SERVER_URL, SYNC_URL } from "./config";

/** Typing goes out in well under this: only a sync that takes longer is worth showing. */
const SHOW_SYNCING_MS = 1000;

export interface Account {
  phase: "loading" | "out" | "in";
  email: string | null;
  /** The 24 words, until the user has shown they kept them. */
  words: string | null;
  status: SyncStatus | null;
  /** Why this machine was signed out, if it was not the user. */
  ended: EndReason | null;
  /** The key store refused the session: signing in again will be needed after a restart. */
  notKept: boolean;
  /** Notes here belong to another account; signing in takes them along, if the user agrees. */
  mergeFrom: string | null;
  answerMerge: (yes: boolean) => void;
  register: (email: string, password: string) => Promise<void>;
  login: (email: string, password: string) => Promise<void>;
  recover: (email: string, words: string, password: string) => Promise<void>;
  confirmWords: () => void;
  changePassword: (password: string) => Promise<void>;
  devices: () => Promise<DeviceInfo[]>;
  revoke: (deviceId: string) => Promise<void>;
  signOut: () => Promise<void>;
  retry: () => void;
}

const api = new AccountClient(SERVER_URL, { fetch: (...args) => fetch(...args) });
/** Key stretching blocks the page for a moment: let "Đang xử lý…" show first. */
const painted = () => new Promise((r) => setTimeout(r, 50));

async function deviceName(): Promise<string> {
  const name = await invoke<string | null>("device_name").catch(() => null);
  return (name ?? "Thiết bị khác").slice(0, 64);
}

const keep = (s: StoredSession): Promise<boolean> =>
  invoke("session_set", { value: packSession(s) }).then(
    () => true,
    () => false,
  );

/** `nb`: the open notebook, or null while it opens and in windows that do not sync. */
export function useAccount(nb: Notebook | null): Account {
  const [phase, setPhase] = useState<Account["phase"]>("loading");
  const [session, setSession] = useState<StoredSession | null>(null);
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [ended, setEnded] = useState<EndReason | null>(null);
  const [notKept, setNotKept] = useState(false);
  const [merge, setMerge] = useState<{ from: string; answer: (yes: boolean) => void } | null>(null);
  /** Words not yet confirmed when the server ended the session: shown until they are. */
  const [leftWords, setLeftWords] = useState<string | null>(null);
  const engine = useRef<SyncEngine | null>(null);

  useEffect(() => {
    if (!nb) return;
    let gone = false;
    void (async () => {
      await initCrypto();
      const text = await invoke<string | null>("session_get").catch(() => null);
      if (gone) return;
      const found = text === null ? null : unpackSession(text, SERVER_URL);
      setSession(found);
      setPhase(found ? "in" : "out");
    })();
    return () => {
      gone = true;
    };
  }, [nb]);

  // The engine runs for as long as this machine is signed in, whatever window is in sight.
  const identity = session?.identity ?? null;
  const unconfirmed = useRef<string | null>(null);
  unconfirmed.current = session?.unconfirmedPhrase ?? null;
  useEffect(() => {
    if (!identity) return;
    let gone = false;
    let running: SyncEngine | null = null;
    let show: ReturnType<typeof setTimeout> | undefined;
    const onStatus = (s: SyncStatus) => {
      if (gone) return;
      clearTimeout(show);
      if (s.state === "ended" && s.ended !== "outdated") {
        // The server will not take this session again: forget it and its keys, but not the
        // only copy of the 24 words (confirmWords forgets them).
        if (unconfirmed.current) setLeftWords(unconfirmed.current);
        else void invoke("session_clear").catch(() => {});
        setEnded(s.ended ?? null);
        setSession(null);
        setPhase("out");
        return;
      }
      if (s.state === "syncing") show = setTimeout(() => setStatus(s), SHOW_SYNCING_MS);
      else setStatus(s);
    };
    void getStore()
      .then((store) => SyncEngine.start({ store, feed: tauriFeed, url: SYNC_URL, identity, onStatus }))
      .then(
        (e) => {
          if (gone) return e.stop();
          running = engine.current = e;
        },
        // The list itself does not open; the app already says so.
        () => {},
      );
    const nudge = () => running?.reconnectNow();
    const onVisible = () => {
      if (document.visibilityState === "visible") nudge();
    };
    window.addEventListener("online", nudge);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      gone = true;
      clearTimeout(show);
      window.removeEventListener("online", nudge);
      document.removeEventListener("visibilitychange", onVisible);
      engine.current = null;
      setStatus(null);
      void running?.stop();
    };
  }, [identity]);

  /**
   * Notes on this machine that were synced with another account would join the new one: ask
   * before anything is sent. Signing in again with the same email needs no question.
   */
  const mayBring = useCallback(
    async (email: string): Promise<boolean> => {
      // Not knowing whose notes these are is not the same as nobody's: a failure stops here.
      const store = await getStore();
      const owner = await readOwner(store);
      const index = nb?.index.doc;
      const hasNotes = (index !== undefined && (listNotes(index).length > 0 || listTrash(index).length > 0)) || (await hasUndecided(store));
      if (!owner || !hasNotes || owner.email.toLowerCase() === email.toLowerCase()) return true;
      const yes = await new Promise<boolean>((answer) => setMerge({ from: owner.email, answer }));
      setMerge(null);
      return yes;
    },
    [nb],
  );

  const enter = useCallback(
    async (rawEmail: string, signIn: (email: string) => Promise<DeviceIdentity & { recoveryPhrase?: string }>) => {
      const email = rawEmail.trim();
      if (!(await mayBring(email))) return;
      await painted();
      const { recoveryPhrase, ...who } = await signIn(email);
      const next: StoredSession = {
        server: SERVER_URL,
        email,
        identity: who,
        ...(recoveryPhrase ? { unconfirmedPhrase: recoveryPhrase } : {}),
      };
      setNotKept(!(await keep(next)));
      await writeOwner(await getStore(), { accountId: who.accountId, email }).catch(() => {});
      setEnded(null);
      setSession(next);
      setPhase("in");
    },
    [mayBring],
  );

  const register = useCallback(
    (email: string, password: string) => enter(email, async (e) => api.register(e, password, await deviceName())),
    [enter],
  );
  const login = useCallback(
    (email: string, password: string) => enter(email, async (e) => api.login(e, password, await deviceName())),
    [enter],
  );
  const recover = useCallback(
    (email: string, words: string, password: string) =>
      enter(email, async (e) => api.recover(e, words, password, await deviceName())),
    [enter],
  );

  const confirmWords = useCallback(() => {
    if (!session) {
      setLeftWords(null);
      return void invoke("session_clear").catch(() => {});
    }
    const { unconfirmedPhrase: _, ...confirmed } = session;
    void keep(confirmed).then((ok) => setNotKept(!ok));
    setSession(confirmed);
  }, [session]);

  const token = identity?.sessionToken;
  const need = useCallback((): string => {
    if (!token) throw new AccountApiError("unauthenticated", 401);
    return token;
  }, [token]);

  const changePassword = useCallback(
    async (password: string) => {
      if (!identity) throw new AccountApiError("unauthenticated", 401);
      await painted();
      await api.changePassword(identity, password);
    },
    [identity],
  );
  const devices = useCallback(async () => api.devices(need()), [need]);
  const revoke = useCallback(async (id: string) => api.revokeDevice(need(), id), [need]);
  const signOut = useCallback(async () => {
    const t = token;
    // The keys go first: they must not stay because the server could not be reached.
    await invoke("session_clear");
    setSession(null);
    setEnded(null);
    setPhase("out");
    if (t) await api.logout(t).catch(() => {});
  }, [token]);
  const retry = useCallback(() => engine.current?.reconnectNow(), []);

  return useMemo(
    () => ({
      phase,
      email: session?.email ?? null,
      words: session?.unconfirmedPhrase ?? leftWords,
      status,
      ended,
      notKept,
      mergeFrom: merge?.from ?? null,
      answerMerge: (yes: boolean) => merge?.answer(yes),
      register,
      login,
      recover,
      confirmWords,
      changePassword,
      devices,
      revoke,
      signOut,
      retry,
    }),
    [phase, session, leftWords, status, ended, notKept, merge, register, login, recover, confirmWords, changePassword, devices, revoke, signOut, retry],
  );
}

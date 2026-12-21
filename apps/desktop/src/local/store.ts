/** The window's one LocalStore, and how its errors are shown. */
import { LocalStore, LocalStoreError } from "@ghichu/local-store";
import { tauriBackend } from "./backend";

let storePromise: Promise<LocalStore> | null = null;

/** One store per window (React StrictMode runs effects twice in dev). */
export function getStore(): Promise<LocalStore> {
  storePromise ??= LocalStore.open(tauriBackend).catch((e: unknown) => {
    storePromise = null;
    throw e;
  });
  return storePromise;
}

export const codeOf = (e: unknown) => (e instanceof LocalStoreError ? e.code : "storage_error");

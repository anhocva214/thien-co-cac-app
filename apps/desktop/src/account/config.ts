/**
 * The sync server: the real one, or during development the one on this machine
 * (`npm run relay:staging`). The pages may only reach the addresses in `connect-src`
 * (src-tauri/tauri.conf.json, `csp` and `devCsp`): change them together.
 */
export const SERVER_URL: string = import.meta.env.DEV
  ? "http://127.0.0.1:8787"
  : "https://thiencocac-relay.anhocoder.com";
export const SYNC_URL = `${SERVER_URL.replace(/^http/, "ws")}/v1/sync`;

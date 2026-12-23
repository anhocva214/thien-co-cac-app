/**
 * The sync server. The pages may only reach the addresses in `connect-src`
 * (src-tauri/tauri.conf.json): change both together.
 */
export const SERVER_URL: string = "http://127.0.0.1:8787";
export const SYNC_URL = `${SERVER_URL.replace(/^http/, "ws")}/v1/sync`;

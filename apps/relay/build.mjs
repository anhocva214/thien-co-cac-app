/**
 * Bundles the server and its command-line tools into dist/, one self-contained file each,
 * so production needs neither node_modules nor tsx. migrations/ must sit next to dist/.
 */
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

await build({
  absWorkingDir: fileURLToPath(new URL(".", import.meta.url)),
  entryPoints: ["src/main.ts", "src/migrate-cli.ts", "src/opaque-setup-cli.ts"],
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node26",
  format: "esm",
  // pg's optional native driver is not installed; pg falls back to JavaScript without it.
  external: ["pg-native"],
  // CommonJS packages (fastify, pg, ws) call require() for Node's own modules.
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  logLevel: "info",
});

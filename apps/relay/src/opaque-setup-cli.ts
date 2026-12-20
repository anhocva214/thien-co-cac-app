/**
 * Generates a new OPAQUE server setup (secret). Run once per environment and store the
 * output in the secret store with a backup. Replacing it later invalidates every password.
 */
import * as opaque from "@serenity-kit/opaque";

await opaque.ready;
process.stdout.write(opaque.server.createSetup() + "\n");

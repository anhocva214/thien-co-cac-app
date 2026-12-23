import { createServer, type AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { AccountClient } from "../src/index.ts";

it("gives up on a server that takes the request and never answers", async () => {
  const silent = createServer(() => {});
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
  const api = new AccountClient(`http://127.0.0.1:${(silent.address() as AddressInfo).port}`, { timeoutMs: 100 });
  try {
    await expect(api.devices("t".repeat(43))).rejects.toMatchObject({ code: "network" });
  } finally {
    silent.close();
  }
}, 5000);

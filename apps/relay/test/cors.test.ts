import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import { startTestServer, type TestServer } from "../src/testing.ts";

let server: TestServer;
beforeEach(async () => {
  server = await startTestServer(inject("pgUrl"));
});
afterEach(async () => {
  await server.close();
});

const preflight = (origin: string, method = "POST") =>
  fetch(`${server.url}/v1/login/start`, {
    method: "OPTIONS",
    headers: {
      origin,
      "access-control-request-method": method,
      "access-control-request-headers": "content-type,authorization",
    },
  });

describe("calls from the app's own pages", () => {
  // Tauri serves the app from these on Windows and Android, on macOS and iOS, and in development.
  it.each(["http://tauri.localhost", "tauri://localhost", "http://localhost:1420"])("lets %s call the API", async (origin) => {
    const pre = await preflight(origin, "DELETE");
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe(origin);
    expect(pre.headers.get("access-control-allow-methods")).toBe("GET, POST, DELETE");
    expect(pre.headers.get("access-control-allow-headers")).toBe("authorization, content-type");
    expect(pre.headers.get("vary")).toContain("Origin");

    // Errors must be readable too, or the app could not tell a wrong password from no network.
    const res = await fetch(`${server.url}/v1/account`, { headers: { origin } });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe(origin);
  });

  it("tells other websites nothing", async () => {
    for (const origin of ["https://evil.example", "http://tauri.localhost.evil.example", "http://localhost:3000", "null"]) {
      const pre = await preflight(origin);
      expect(pre.headers.get("access-control-allow-origin")).toBeNull();
      const res = await fetch(`${server.url}/healthz`, { headers: { origin } });
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  it("never allows cookies or other ambient credentials", async () => {
    expect((await preflight("http://tauri.localhost")).headers.get("access-control-allow-credentials")).toBeNull();
  });
});

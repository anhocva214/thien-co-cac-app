/**
 * HTTP API for accounts (JSON). Every body is validated by schema before it reaches the
 * handlers; errors leave as short codes, never as internal messages.
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { AccountError, type Accounts, type Session } from "./accounts.ts";

// OPAQUE messages and our keys are base64 (url-safe, no padding) strings.
const b64 = (max: number) => ({ type: "string", pattern: "^[A-Za-z0-9_+/=-]+$", minLength: 1, maxLength: max });
const id = { type: "string", pattern: "^[A-Za-z0-9_-]{16,64}$" };
const email = { type: "string", minLength: 3, maxLength: 254 };
const device = {
  type: "object",
  additionalProperties: false,
  required: ["signPub", "cert", "name"],
  properties: { signPub: b64(64), cert: b64(128), name: { type: "string", minLength: 1, maxLength: 64 } },
};
function body(properties: Record<string, unknown>) {
  return { body: { type: "object", additionalProperties: false, required: Object.keys(properties), properties } };
}

export interface HttpOptions {
  /** Off, the number of proxies in front, or their addresses (see env.ts). */
  trustProxy: false | number | string;
  log: (line: string) => void;
}

/**
 * Where the app's own pages come from: Tauri on Windows and Android, on macOS and iOS, and the
 * development server. Only these may read answers from a page. Sessions travel in a header the
 * app sets itself, never in cookies, so no origin gets credentials.
 */
const APP_ORIGINS = new Set(["http://tauri.localhost", "tauri://localhost", "http://localhost:1420"]);

declare module "fastify" {
  interface FastifyRequest {
    session?: Session;
  }
}

export function buildHttp(accounts: Accounts, options: HttpOptions): FastifyInstance {
  const hops = options.trustProxy;
  // A count means: trust that many proxies nearest to us (how proxy-addr reads a number).
  const trustProxy = typeof hops === "number" ? (_addr: string, i: number) => i < hops : hops;
  const app = Fastify({ logger: false, bodyLimit: 16 * 1024, trustProxy });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AccountError) return reply.status(err.status).send({ error: err.code });
    const e = err as { validation?: unknown; statusCode?: number; code?: string };
    if (e.validation || e.statusCode === 400 || e.statusCode === 413 || e.statusCode === 415) {
      return reply.status(e.statusCode === 413 ? 413 : 400).send({ error: "bad_request" });
    }
    options.log(`internal error on http request (${e.code ?? "unknown"})`);
    return reply.status(500).send({ error: "internal" });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: "not_found" }));

  app.addHook("onRequest", async (req, reply) => {
    const origin = req.headers.origin;
    reply.header("Vary", "Origin");
    if (origin === undefined || !APP_ORIGINS.has(origin)) return;
    reply.header("Access-Control-Allow-Origin", origin);
    if (req.method !== "OPTIONS") return;
    return reply
      .header("Access-Control-Allow-Methods", "GET, POST, DELETE")
      .header("Access-Control-Allow-Headers", "authorization, content-type")
      .header("Access-Control-Max-Age", "600")
      .status(204)
      .send();
  });

  const requireSession = async (req: FastifyRequest) => {
    const header = req.headers.authorization;
    const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : undefined;
    const session = await accounts.authenticate(token);
    if (!session) throw new AccountError("unauthenticated");
    req.session = session;
  };
  const authed = { preHandler: requireSession };
  const sessionOf = (req: FastifyRequest): Session => req.session!;

  app.get("/healthz", async () => ({ ok: true }));

  app.post("/v1/register/start", { schema: body({ email, registrationRequest: b64(512) }) }, async (req) => {
    const b = req.body as { email: string; registrationRequest: string };
    return accounts.registerStart(b.email, b.registrationRequest, req.ip);
  });

  app.post(
    "/v1/register/finish",
    {
      schema: body({
        registrationId: id,
        registrationRecord: b64(1024),
        identitySignPub: b64(64),
        identityBoxPub: b64(64),
        masterByPassword: b64(128),
        masterByRecovery: b64(128),
        device,
      }),
    },
    async (req, reply) => reply.status(201).send(await accounts.registerFinish(req.body as never)),
  );

  app.post("/v1/login/start", { schema: body({ email, startLoginRequest: b64(512) }) }, async (req) => {
    const b = req.body as { email: string; startLoginRequest: string };
    return accounts.loginStart(b.email, b.startLoginRequest, req.ip);
  });

  app.post("/v1/login/finish", { schema: body({ loginId: id, finishLoginRequest: b64(512) }) }, async (req) => {
    const b = req.body as { loginId: string; finishLoginRequest: string };
    return accounts.loginFinish(b.loginId, b.finishLoginRequest);
  });

  app.post("/v1/devices", { schema: body({ ticket: id, device }) }, async (req, reply) => {
    const b = req.body as { ticket: string; device: never };
    return reply.status(201).send(await accounts.addDevice(b.ticket, b.device));
  });

  app.get("/v1/account", authed, async (req) => accounts.account(sessionOf(req)));

  app.get("/v1/devices", authed, async (req) => ({ devices: await accounts.listDevices(sessionOf(req)) }));

  app.delete(
    "/v1/devices/:deviceId",
    {
      ...authed,
      schema: { params: { type: "object", required: ["deviceId"], properties: { deviceId: { type: "string", maxLength: 64 } } } },
    },
    async (req, reply) => {
      await accounts.revokeDevice(sessionOf(req), (req.params as { deviceId: string }).deviceId);
      return reply.status(204).send();
    },
  );

  app.post("/v1/logout", authed, async (req, reply) => {
    await accounts.logout(sessionOf(req));
    return reply.status(204).send();
  });

  app.post("/v1/password/start", { ...authed, schema: body({ registrationRequest: b64(512) }) }, async (req) =>
    accounts.passwordStart(sessionOf(req), (req.body as { registrationRequest: string }).registrationRequest),
  );

  app.post(
    "/v1/password/finish",
    { ...authed, schema: body({ changeId: id, registrationRecord: b64(1024), masterByPassword: b64(128), proof: b64(128) }) },
    async (req, reply) => {
      await accounts.passwordFinish(sessionOf(req), req.body as never);
      return reply.status(204).send();
    },
  );

  app.post("/v1/recovery/start", { schema: body({ email, registrationRequest: b64(512) }) }, async (req) => {
    const b = req.body as { email: string; registrationRequest: string };
    return accounts.recoveryStart(b.email, b.registrationRequest, req.ip);
  });

  app.post(
    "/v1/recovery/finish",
    { schema: body({ recoveryId: id, registrationRecord: b64(1024), masterByPassword: b64(128), proof: b64(128), device }) },
    async (req, reply) => reply.status(201).send(await accounts.recoveryFinish(req.body as never)),
  );

  return app;
}

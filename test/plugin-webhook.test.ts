import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/gateway-api.js", () => ({
  sendSms: vi.fn().mockResolvedValue({ id: "mock", state: "sent" }),
}));

import plugin from "../index.js";
import { sendSms } from "../src/gateway-api.js";

const sendSmsMock = sendSms as ReturnType<typeof vi.fn>;

function stubRuntimeChannel(options?: {
  dispatchReject?: Error;
  sessionRecordError?: Error;
}) {
  return {
    routing: {
      resolveAgentRoute: vi.fn().mockReturnValue({
        agentId: "agent",
        sessionKey: "session-key",
        accountId: "default",
        mainSessionKey: "main-session",
        matchedBy: "default",
      }),
    },
    reply: {
      resolveEnvelopeFormatOptions: vi.fn().mockReturnValue({}),
      formatAgentEnvelope: vi.fn().mockReturnValue("[envelope] body"),
      finalizeInboundContext: vi.fn((ctx: Record<string, unknown>) => ({
        ...ctx,
        SessionKey: "session-key",
      })),
      createReplyDispatcherWithTyping: vi.fn(({ deliver, onError }: any) => ({
        dispatcher: {
          async __exerciseDeliver() {
            await deliver("");
            await deliver({ text: "  " });
            await deliver("reply text");
            sendSmsMock.mockRejectedValueOnce(new Error("network down"));
            try {
              await deliver("fail me");
            } catch {
              /* deliver rethrows */
            }
            onError(new Error("pipe"), { kind: "test" });
          },
        },
        replyOptions: {},
        markDispatchIdle: vi.fn(),
      })),
      dispatchReplyFromConfig: options?.dispatchReject
        ? vi.fn().mockRejectedValue(options.dispatchReject)
        : vi.fn(async ({ dispatcher }: any) => {
            if (dispatcher?.__exerciseDeliver) {
              await dispatcher.__exerciseDeliver();
            }
            return { queuedFinal: false };
          }),
    },
    session: {
      resolveStorePath: vi.fn().mockReturnValue("/tmp/session-store"),
      recordInboundSession: vi.fn(async (params: any) => {
        if (options?.sessionRecordError) {
          params.onRecordError?.(options.sessionRecordError);
        }
      }),
    },
  };
}

function createRes() {
  const chunks: unknown[] = [];
  const res = {
    writeHead: vi.fn(),
    end: vi.fn((body?: unknown) => {
      chunks.push(body);
    }),
    get bodyText() {
      return String(chunks[0] ?? "");
    },
    get json() {
      try {
        return JSON.parse(this.bodyText);
      } catch {
        return null;
      }
    },
  };
  return res as unknown as ServerResponse & {
    bodyText: string;
    json: Record<string, unknown>;
  };
}

const SECRET = "s3cret";

function createReq(params: {
  method: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: string | null;
  failRead?: boolean;
}): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage;
  req.method = params.method;
  req.url = params.url ?? "/sms-gateway/webhook";
  req.headers = params.headers ?? { "x-webhook-secret": SECRET };
  (req as any).socket = { remoteAddress: "127.0.0.1" };

  setImmediate(() => {
    if (params.failRead) {
      req.emit("error", new Error("read fail"));
      return;
    }
    if (params.body != null) {
      req.emit("data", Buffer.from(params.body, "utf-8"));
    }
    req.emit("end");
  });

  return req;
}

describe("plugin HTTP webhook", () => {
  const current = vi.fn();
  let routes: Array<{ path: string; handler: Function; auth?: string; match?: string }> = [];
  let lastApi: {
    logger: { error: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
    runtime: { channel: ReturnType<typeof stubRuntimeChannel> };
  };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    routes = [];
    current.mockReset();
    vi.restoreAllMocks();
    sendSmsMock.mockReset();
    sendSmsMock.mockResolvedValue({ id: "mock", state: "sent" });
  });

  async function setupRegister(
    webhookSecret: string | null = SECRET,
    runtimeOpts?: { dispatchReject?: Error; sessionRecordError?: Error },
    configApi?: Record<string, unknown>,
  ) {
    current.mockReturnValue({
      channels: {
        "sms-gateway": webhookSecret
          ? {
              webhookSecret,
              cloud: { baseUrl: "https://x", username: "u", password: "p" },
            }
          : { cloud: { baseUrl: "https://x", username: "u", password: "p" } },
      },
    });
    routes = [];
    const channel = stubRuntimeChannel(runtimeOpts);
    const api = {
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
      runtime: {
        config: configApi ?? { current },
        channel,
      },
      registerChannel: vi.fn(),
      registerHttpRoute: vi.fn((p: { path: string; handler: Function; auth?: string; match?: string }) => {
        routes.push(p);
      }),
    };
    lastApi = api as any;
    await (plugin as any).register(api);
    expect(routes.length).toBeGreaterThanOrEqual(1);
    return routes[0]!.handler;
  }

  it("registers both webhook paths with plugin auth and exact match", async () => {
    await setupRegister();
    expect(routes.map((r) => ({ path: r.path, auth: r.auth, match: r.match }))).toEqual([
      { path: "/sms-gateway/webhook", auth: "plugin", match: "exact" },
      { path: "/webhook/sms", auth: "plugin", match: "exact" },
    ]);
    expect(routes[0]!.handler).toBe(routes[1]!.handler);
  });

  it("returns 405 for GET even without a configured secret, and logs the hit", async () => {
    const handler = await setupRegister(null);
    const res = createRes();
    await handler(createReq({ method: "GET", headers: {} }), res);
    expect(res.writeHead).toHaveBeenCalledWith(405, expect.any(Object));
    expect((lastApi.logger as any).info).toHaveBeenCalledWith(
      expect.stringContaining("webhook hit: GET /sms-gateway/webhook"),
    );
  });

  it("fails closed with 401 when no webhook secret is configured", async () => {
    const handler = await setupRegister(null);
    const res = createRes();
    await handler(
      createReq({
        method: "POST",
        headers: {},
        body: JSON.stringify({ sender: "+15551234567", message: "hi" }),
      }),
      res,
    );
    expect(res.writeHead).toHaveBeenCalledWith(401, expect.any(Object));
    expect(res.json).toEqual({ error: "unauthorized" });
    expect(lastApi.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("webhookSecret is not configured"),
    );
    expect(lastApi.runtime.channel.reply.dispatchReplyFromConfig).not.toHaveBeenCalled();
  });

  it("returns 401 when the secret is missing from the request", async () => {
    const handler = await setupRegister();
    const res = createRes();
    await handler(
      createReq({
        method: "POST",
        headers: {},
        body: JSON.stringify({ sender: "+15551234567", message: "hi" }),
      }),
      res,
    );
    expect(res.writeHead).toHaveBeenCalledWith(401, expect.any(Object));
  });

  it("accepts the secret as a ?token= query parameter and redacts it in logs", async () => {
    const handler = await setupRegister();
    const res = createRes();
    await handler(
      createReq({
        method: "POST",
        url: `/sms-gateway/webhook?token=${SECRET}`,
        headers: {},
        body: JSON.stringify({ sender: "+15551234567", message: "hi" }),
      }),
      res,
    );
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
    const logged = JSON.stringify((lastApi.logger as any).info.mock.calls);
    expect(logged).toContain("token=REDACTED");
    expect(logged).not.toContain(SECRET);
  });

  it("rejects a wrong ?token= value", async () => {
    const handler = await setupRegister();
    const res = createRes();
    await handler(
      createReq({
        method: "POST",
        url: "/sms-gateway/webhook?token=nope",
        headers: {},
        body: JSON.stringify({ sender: "+15551234567", message: "hi" }),
      }),
      res,
    );
    expect(res.writeHead).toHaveBeenCalledWith(401, expect.any(Object));
  });

  it("falls back to legacy loadConfig and formatInboundEnvelope on older SDKs", async () => {
    const loadConfig = vi.fn().mockResolvedValue({
      channels: { "sms-gateway": { webhookSecret: SECRET, cloud: { baseUrl: "https://x", username: "u", password: "p" } } },
    });
    const handler = await setupRegister(SECRET, undefined, { loadConfig });
    const reply = lastApi.runtime.channel.reply as any;
    reply.formatInboundEnvelope = reply.formatAgentEnvelope;
    delete reply.formatAgentEnvelope;
    const res = createRes();
    await handler(
      createReq({ method: "POST", body: JSON.stringify({ sender: "+15551234567", message: "legacy" }) }),
      res,
    );
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
    await new Promise<void>((r) => setImmediate(r));
    expect(loadConfig).toHaveBeenCalled();
    expect(reply.formatInboundEnvelope).toHaveBeenCalled();
    expect(reply.dispatchReplyFromConfig).toHaveBeenCalled();
  });

  it("rejects non-POST with 405", async () => {
    const handler = await setupRegister();
    const res = createRes();
    await handler(createReq({ method: "GET" }), res);
    expect(res.writeHead).toHaveBeenCalledWith(
      405,
      expect.objectContaining({ "Content-Type": "application/json" }),
    );
    expect(res.json).toEqual({ error: "method not allowed" });
  });

  it("returns 401 when webhook secret is set but header wrong", async () => {
    const handler = await setupRegister("secret");
    const res = createRes();
    await handler(
      createReq({
        method: "POST",
        headers: { "x-webhook-secret": "wrong" },
        body: JSON.stringify({ sender: "+15551234567", message: "hi" }),
      }),
      res,
    );
    expect(res.writeHead).toHaveBeenCalledWith(401, expect.any(Object));
    expect(res.json).toEqual({ error: "unauthorized" });
  });

  it("accepts Bearer token for webhook secret", async () => {
    const handler = await setupRegister("secret");
    const res = createRes();
    await handler(
      createReq({
        method: "POST",
        headers: { authorization: "Bearer secret" },
        body: JSON.stringify({ sender: "+15551234567", message: "hi" }),
      }),
      res,
    );
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
    expect(res.json.ok).toBe(true);
  });

  it("returns 400 when body read fails", async () => {
    const handler = await setupRegister();
    const res = createRes();
    await handler(createReq({ method: "POST", failRead: true }), res);
    expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
    expect(res.json).toEqual({ error: "bad request" });
  });

  it("returns 400 for invalid JSON", async () => {
    const handler = await setupRegister();
    const res = createRes();
    await handler(createReq({ method: "POST", body: "not-json" }), res);
    expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
    expect(res.json).toEqual({ error: "invalid json" });
  });

  it("returns 400 when payload missing phone or message", async () => {
    const handler = await setupRegister();
    const res = createRes();
    await handler(
      createReq({ method: "POST", body: JSON.stringify({ sender: "+1" }) }),
      res,
    );
    expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
    expect(res.json.error).toBe("missing phoneNumber or message");
  });

  it("returns 200 for valid inbound payload and runs dispatch", async () => {
    const handler = await setupRegister();
    const res = createRes();
    await handler(
      createReq({
        method: "POST",
        body: JSON.stringify({
          sender: "+15551234567",
          message: "hello gateway",
        }),
      }),
      res,
    );
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
    expect(res.json.ok).toBe(true);
    expect(res.json.received).toBeDefined();
    await new Promise<void>((r) => setImmediate(r));
    expect(
      lastApi.runtime.channel.reply.dispatchReplyFromConfig,
    ).toHaveBeenCalled();
    expect(sendSmsMock).toHaveBeenCalledTimes(2);
    expect(sendSmsMock).toHaveBeenLastCalledWith(
      expect.any(Object),
      "+15551234567",
      "fail me",
    );
  });

  it("logs when async dispatchSmsInbound rejects", async () => {
    const handler = await setupRegister(SECRET, {
      dispatchReject: new Error("boom"),
    });
    const res = createRes();
    await handler(
      createReq({
        method: "POST",
        body: JSON.stringify({
          sender: "+15551234567",
          message: "x",
        }),
      }),
      res,
    );
    await new Promise<void>((r) => setImmediate(r));
    expect(lastApi.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("dispatch failed"),
    );
  });

  it("logs only to the plugin logger, never to console, when one exists", async () => {
    const handler = await setupRegister();
    const res = createRes();
    await handler(
      createReq({
        method: "POST",
        body: JSON.stringify({ sender: "+15551234567", message: "secret plans for dinner" }),
      }),
      res,
    );
    await new Promise<void>((r) => setImmediate(r));
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
    expect(lastApi.runtime.channel.reply.dispatchReplyFromConfig).toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
    expect(console.info).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
    // debug lines go to logger.debug, so they follow the gateway log level
    expect((lastApi.logger as any).debug).toHaveBeenCalledWith(
      expect.stringContaining("raw body"),
    );
  });

  it("keeps message text and full numbers out of info, warn and error lines", async () => {
    const handler = await setupRegister();
    const res = createRes();
    await handler(
      createReq({
        method: "POST",
        body: JSON.stringify({ sender: "+15551234567", message: "secret plans for dinner" }),
      }),
      res,
    );
    await new Promise<void>((r) => setImmediate(r));
    const logger = lastApi.logger as any;
    const nonDebug = JSON.stringify([
      logger.info.mock.calls,
      logger.warn.mock.calls,
      logger.error.mock.calls,
    ]);
    expect(nonDebug).not.toContain("secret plans");
    expect(nonDebug).not.toContain("reply text"); // outbound reply text
    expect(nonDebug).not.toContain("5551234567");
    expect(nonDebug).toContain("inbound SMS from ***4567 (23 chars)");
    expect(nonDebug).toContain("delivering reply SMS to ***4567 (10 chars)");
    expect(nonDebug).toContain("dispatchSmsInbound start — from=***4567");
  });

  it("masks a phone number inside the session key", async () => {
    const handler = await setupRegister();
    lastApi.runtime.channel.routing.resolveAgentRoute.mockReturnValue({
      agentId: "agent",
      sessionKey: "agent:main:sms-gateway:direct:+15551234567",
      accountId: "default",
      mainSessionKey: "main-session",
      matchedBy: "default",
    });
    const res = createRes();
    await handler(
      createReq({ method: "POST", body: JSON.stringify({ sender: "+15551234567", message: "hi" }) }),
      res,
    );
    await new Promise<void>((r) => setImmediate(r));
    const info = JSON.stringify((lastApi.logger as any).info.mock.calls);
    expect(info).toContain("session=agent:main:sms-gateway:direct:***4567");
    expect(info).not.toContain("5551234567");
  });

  it("falls back to console only when there is no plugin logger", async () => {
    current.mockReturnValue({ channels: { "sms-gateway": { webhookSecret: SECRET } } });
    routes = [];
    await (plugin as any).register({
      logger: undefined,
      runtime: { config: { current }, channel: stubRuntimeChannel() },
      registerChannel: vi.fn(),
      registerHttpRoute: vi.fn((p: any) => routes.push(p)),
    });
    expect(console.info).toHaveBeenCalledWith(
      expect.stringMatching(/^\[\d{4}-.*\] \[sms-gateway\] registered webhooks/),
    );
  });

  it("invokes onRecordError when session meta update fails", async () => {
    const handler = await setupRegister(SECRET, {
      sessionRecordError: new Error("meta fail"),
    });
    const res = createRes();
    await handler(
      createReq({
        method: "POST",
        body: JSON.stringify({
          sender: "+15551234567",
          message: "y",
        }),
      }),
      res,
    );
    await new Promise<void>((r) => setImmediate(r));
    expect(lastApi.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("session meta update failed"),
    );
  });
});

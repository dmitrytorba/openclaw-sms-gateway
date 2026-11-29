import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk/plugin-entry";
import { normalizeE164 } from "openclaw/plugin-sdk/text-utility-runtime";
import { smsGatewayPlugin, resolveGatewayConfig } from "./src/channel.js";
import { setSmsGatewayRuntime, getRuntime, recordSmsActivity } from "./src/runtime.js";
import { sendSms } from "./src/gateway-api.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { parseWebhookPayload } from "./src/webhook-payload.js";
import {
  WEBHOOK_PATHS,
  extractWebhookSecret,
  redactWebhookUrl,
  webhookSecretMatches,
} from "./src/webhook-auth.js";
import { maskPhone, maskPhonesIn } from "./src/log-redact.js";

type LogLevel = "info" | "warn" | "error" | "debug";
let pluginLogger: Partial<Record<LogLevel, (msg: string) => void>> | null = null;

/**
 * Write one log line. With a plugin logger (always, inside the gateway) the
 * line goes there only, so debug follows the gateway log level and nothing is
 * written twice. Console is only the fallback when there is no plugin logger.
 * Info, warn and error lines must not hold full phone numbers or message text
 * (mask with maskPhone); full text may appear in debug lines only.
 */
function log(level: LogLevel, msg: string) {
  if (pluginLogger) {
    pluginLogger[level]?.(`[sms-gateway] ${msg}`);
    return;
  }
  const line = `[${new Date().toISOString()}] [sms-gateway] ${msg}`;
  console[level === "debug" ? "log" : level](line);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

function jsonResponse(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Current config snapshot. OpenClaw 2026.11 replaced `runtime.config.loadConfig()`
 * with `runtime.config.current()`; keep the old call for older gateways.
 */
async function loadCurrentConfig(api: OpenClawPluginApi): Promise<any> {
  const config = api.runtime.config as any;
  if (typeof config.current === "function") return config.current();
  return await config.loadConfig();
}

const plugin = {
  id: "sms-gateway",
  name: "SMS Gateway",
  description: "Two-way SMS channel via Android SMS Gateway",
  configSchema: emptyPluginConfigSchema(),

  register(api: OpenClawPluginApi) {
    pluginLogger = api.logger as any;
    setSmsGatewayRuntime(api.runtime);
    api.registerChannel({ plugin: smsGatewayPlugin });

    const webhookHandler = async (req: IncomingMessage, res: ServerResponse) => {
        log("info", `webhook hit: ${req.method} ${redactWebhookUrl(req.url)} from ${req.socket?.remoteAddress}`);

        if (req.method !== "POST") {
          log("warn", `rejected non-POST: ${req.method}`);
          jsonResponse(res, 405, { error: "method not allowed" });
          return;
        }

        const cfg = await loadCurrentConfig(api);
        const gatewayCfg = resolveGatewayConfig(cfg);
        log("debug", `gateway mode: ${gatewayCfg.mode}`);

        // The route uses plugin auth (no gateway token), and it is reachable from
        // the internet through the tunnel, so the shared secret is the only gate.
        // Without one configured, fail closed rather than accept anyone's SMS.
        if (!gatewayCfg.webhookSecret) {
          log("warn", "channels.sms-gateway.webhookSecret is not configured — rejecting webhook");
          jsonResponse(res, 401, { error: "unauthorized" });
          return;
        }
        if (!webhookSecretMatches(extractWebhookSecret(req), gatewayCfg.webhookSecret)) {
          log("warn", "webhook secret mismatch — rejecting");
          jsonResponse(res, 401, { error: "unauthorized" });
          return;
        }

        let body: string;
        try {
          body = await readBody(req);
        } catch (err) {
          log("error", `failed reading request body: ${err}`);
          jsonResponse(res, 400, { error: "bad request" });
          return;
        }

        log("debug", `raw body (${body.length} bytes): ${body.slice(0, 500)}`);

        let parsed: any;
        try {
          parsed = JSON.parse(body);
        } catch (err) {
          log("error", `JSON parse failed: ${err}`);
          jsonResponse(res, 400, { error: "invalid json" });
          return;
        }

        const sms = parseWebhookPayload(parsed);
        if (!sms) {
          log("warn", `payload missing phoneNumber or message — keys: ${JSON.stringify(Object.keys(parsed))}`);
          jsonResponse(res, 400, { error: "missing phoneNumber or message" });
          return;
        }

        recordSmsActivity("inbound");
        log("info", `inbound SMS from ${maskPhone(sms.phoneNumber)} (${sms.message.length} chars)`);

        jsonResponse(res, 200, {
          ok: true,
          received: new Date().toISOString(),
        });

        dispatchSmsInbound(cfg, sms).catch((err) => {
          log("error", `dispatch failed: ${String(err)}\n${(err as Error)?.stack ?? ""}`);
        });
    };

    // auth "plugin": the Android SMS Gateway app cannot send the gateway token;
    // the handler checks webhookSecret itself (and fails closed without one).
    for (const path of WEBHOOK_PATHS) {
      api.registerHttpRoute({
        path,
        handler: webhookHandler,
        auth: "plugin",
        match: "exact",
      });
    }

    log("info", "registered webhooks at /sms-gateway/webhook and /webhook/sms");
  },
};

async function dispatchSmsInbound(
  cfg: any,
  sms: {
    event: string;
    phoneNumber: string;
    message: string;
    receivedAt: string;
    messageId?: string;
  },
) {
  log("info", `dispatchSmsInbound start — from=${maskPhone(sms.phoneNumber)} (${sms.message.length} chars)`);

  const rt = getRuntime();
  const senderE164 = normalizeE164(sms.phoneNumber) ?? sms.phoneNumber;
  const accountId = "default";
  log("debug", `normalized sender: ${senderE164}`);

  const route = rt.channel.routing.resolveAgentRoute({
    cfg,
    channel: "sms-gateway",
    accountId,
    peer: { kind: "direct", id: senderE164 },
  });
  log("info", `route resolved — agent=${route.agentId} session=${maskPhonesIn(route.sessionKey)} matched=${route.matchedBy}`);

  const now = Date.now();
  const fromLabel = senderE164;
  const toTarget = `sms-gateway:${senderE164}`;

  const envelopeOptions = rt.channel.reply.resolveEnvelopeFormatOptions(cfg);
  log("debug", `envelope options: ${JSON.stringify(envelopeOptions)}`);

  // OpenClaw 2026.11 renamed formatInboundEnvelope to formatAgentEnvelope.
  const reply = rt.channel.reply as any;
  const formatEnvelope = reply.formatAgentEnvelope ?? reply.formatInboundEnvelope;
  const formattedBody: string = formatEnvelope({
    channel: "SMS",
    from: fromLabel,
    timestamp: now,
    body: sms.message,
    chatType: "direct",
    envelope: envelopeOptions,
  });
  log("debug", `formatted body: ${formattedBody.slice(0, 200)}`);

  const ctxPayload = rt.channel.reply.finalizeInboundContext({
    Body: formattedBody,
    RawBody: sms.message,
    CommandBody: sms.message,
    From: `sms-gateway:${senderE164}`,
    To: toTarget,
    SessionKey: route.sessionKey,
    AccountId: route.accountId,
    ChatType: "direct",
    ConversationLabel: fromLabel,
    SenderName: senderE164,
    SenderId: senderE164,
    Provider: "sms-gateway",
    Surface: "sms-gateway",
    MessageSid: sms.messageId ?? `sms-${now}`,
    Timestamp: now,
    CommandAuthorized: true,
    OriginatingChannel: "sms-gateway",
    OriginatingTo: toTarget,
  });
  log("debug", `ctx finalized — SessionKey=${ctxPayload.SessionKey} From=${ctxPayload.From} Body=${ctxPayload.Body?.slice(0, 120)}`);

  const storePath = rt.channel.session.resolveStorePath(cfg.session?.store, { agentId: route.agentId });
  log("debug", `session store path: ${storePath}`);

  await rt.channel.session.recordInboundSession({
    storePath,
    sessionKey: ctxPayload.SessionKey ?? route.sessionKey,
    ctx: ctxPayload,
    updateLastRoute: {
      sessionKey: route.mainSessionKey,
      channel: "sms-gateway",
      to: senderE164,
      accountId,
    },
    onRecordError: (err: any) => {
      log("warn", `session meta update failed: ${maskPhonesIn(err)}`);
    },
  });
  log("info", "session recorded, creating dispatcher");

  const gatewayCfg = resolveGatewayConfig(cfg);

  const { dispatcher, replyOptions, markDispatchIdle } =
    rt.channel.reply.createReplyDispatcherWithTyping({
      deliver: async (payload: any) => {
        const text =
          typeof payload === "string"
            ? payload
            : payload?.text ?? payload?.body ?? String(payload);
        log("info", `delivering reply SMS to ${maskPhone(senderE164)} (${text?.length ?? 0} chars)`);
        if (!text?.trim()) {
          log("warn", "skipping empty reply payload");
          return;
        }
        try {
          const result = await sendSms(gatewayCfg, senderE164, text);
          recordSmsActivity("outbound");
          log("info", `SMS sent OK — id=${result?.id} state=${result?.state}`);
        } catch (err) {
          log("error", `sendSms failed: ${maskPhonesIn(err)}\n${maskPhonesIn((err as Error)?.stack ?? "")}`);
          throw err;
        }
      },
      onError: (err: any, info: any) => {
        log("error", `reply delivery error (${info?.kind}): ${String(err)}`);
      },
    });

  log("info", "dispatching to reply pipeline");
  const { dispatchReplyFromConfig } = rt.channel.reply;
  const result = await dispatchReplyFromConfig({
    ctx: ctxPayload,
    cfg,
    dispatcher,
    replyOptions,
  });
  log("info", `dispatch complete — queuedFinal=${(result as any)?.queuedFinal}`);

  markDispatchIdle();
  log("info", "dispatchSmsInbound finished");
}

export default plugin;

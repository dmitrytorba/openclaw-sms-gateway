/**
 * Inbound webhook authentication. The routes are registered with plugin auth
 * (the Android SMS Gateway app cannot send the OpenClaw gateway token), so the
 * shared `webhookSecret` is the only gate and the handler fails closed without it.
 */
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export const WEBHOOK_PATHS = ["/sms-gateway/webhook", "/webhook/sms"] as const;

/** Query parameter that may carry the webhook secret (the SMS Gateway app cannot add custom headers). */
const SECRET_QUERY_PARAM = "token";

/** Hide the webhook secret before a request URL goes into a log line. */
export function redactWebhookUrl(url: string | undefined): string {
  return String(url ?? "").replace(/([?&](?:token|secret)=)[^&#]*/gi, "$1REDACTED");
}

/** The secret the caller sent: X-Webhook-Secret, Authorization: Bearer, or ?token=. */
export function extractWebhookSecret(req: IncomingMessage): string | undefined {
  const header = req.headers["x-webhook-secret"];
  if (typeof header === "string" && header) return header;
  const auth = req.headers["authorization"];
  if (typeof auth === "string" && /^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, "");
  }
  try {
    const token = new URL(req.url ?? "/", "http://localhost").searchParams.get(SECRET_QUERY_PARAM);
    if (token) return token;
  } catch {
    /* malformed URL: no query secret */
  }
  return undefined;
}

export function webhookSecretMatches(provided: string | undefined, expected: string): boolean {
  if (typeof provided !== "string") return false;
  const a = Buffer.from(provided, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  return a.length === b.length && timingSafeEqual(a, b);
}

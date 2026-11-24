import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import {
  extractWebhookSecret,
  redactWebhookUrl,
  webhookSecretMatches,
} from "../src/webhook-auth.js";

function req(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return { url, headers } as unknown as IncomingMessage;
}

describe("webhook auth helpers", () => {
  it("reads the secret from the header, Bearer token, or ?token=", () => {
    expect(extractWebhookSecret(req("/x", { "x-webhook-secret": "a" }))).toBe("a");
    expect(extractWebhookSecret(req("/x", { authorization: "Bearer b" }))).toBe("b");
    expect(extractWebhookSecret(req("/x?token=c"))).toBe("c");
    expect(extractWebhookSecret(req("/x", { authorization: "Basic zzz" }))).toBeUndefined();
    expect(extractWebhookSecret(req("/x"))).toBeUndefined();
  });

  it("prefers the header over the query parameter", () => {
    expect(extractWebhookSecret(req("/x?token=q", { "x-webhook-secret": "h" }))).toBe("h");
  });

  it("compares secrets exactly", () => {
    expect(webhookSecretMatches("abc", "abc")).toBe(true);
    expect(webhookSecretMatches("abd", "abc")).toBe(false);
    expect(webhookSecretMatches("ab", "abc")).toBe(false);
    expect(webhookSecretMatches(undefined, "abc")).toBe(false);
  });

  it("redacts token and secret query values", () => {
    expect(redactWebhookUrl("/sms-gateway/webhook?token=abc&x=1")).toBe(
      "/sms-gateway/webhook?token=REDACTED&x=1",
    );
    expect(redactWebhookUrl("/w?a=1&secret=zz")).toBe("/w?a=1&secret=REDACTED");
    expect(redactWebhookUrl(undefined)).toBe("");
  });
});

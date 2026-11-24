import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";

let runtime: PluginRuntime | null = null;

export function setSmsGatewayRuntime(next: PluginRuntime) {
  runtime = next;
}

/** Clears the injected runtime (e.g. between tests). */
export function resetSmsGatewayRuntime() {
  runtime = null;
}

export function getRuntime(): PluginRuntime {
  if (!runtime) {
    throw new Error("sms-gateway runtime not initialized");
  }
  return runtime;
}

/**
 * Record inbound/outbound activity so `channels status` shows
 * lastInboundAt/lastOutboundAt. Best effort: never throws.
 */
export function recordSmsActivity(
  direction: "inbound" | "outbound",
  accountId = "default",
) {
  try {
    (runtime as any)?.channel?.activity?.record?.({
      channel: "sms-gateway",
      accountId,
      direction,
    });
  } catch {
    // status bookkeeping must never break message flow
  }
}

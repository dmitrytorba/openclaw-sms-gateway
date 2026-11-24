/**
 * Account lifecycle for the webhook-mode SMS Gateway channel.
 *
 * Kept free of `openclaw/*` and relative imports so it can be unit tested with
 * a fake ctx (see test/lifecycle.test.ts).
 *
 * The webhook HTTP routes are registered once in the plugin's `register()`,
 * before the gateway starts any account. So the account is ready to receive as
 * soon as `startAccount` runs: publish `lifecycle: "ready"` right away (the
 * gateway itself only records `starting`), then hold until the abort signal
 * fires and publish `stopped`.
 */

export type LifecycleStatusPatch = {
  accountId: string;
  running?: boolean;
  lifecycle?: "starting" | "ready" | "recovering" | "blocked" | "stopped";
  lastStartAt?: number | null;
  lastStopAt?: number | null;
  lastError?: string | null;
};

export type LifecycleContext = {
  account: { accountId: string };
  abortSignal?: AbortSignal;
  setStatus?: (next: LifecycleStatusPatch) => unknown;
  log?: { info?: (msg: string) => void };
};

export function runWebhookAccount(
  ctx: LifecycleContext,
  now: () => number = Date.now,
): Promise<void> {
  const accountId = ctx.account.accountId;
  const publish = (patch: Omit<LifecycleStatusPatch, "accountId">) => {
    ctx.setStatus?.({ accountId, ...patch });
  };

  const stop = () => {
    publish({ running: false, lifecycle: "stopped", lastStopAt: now() });
    ctx.log?.info?.(`[${accountId}] SMS Gateway channel stopped`);
  };

  if (ctx.abortSignal?.aborted) {
    stop();
    return Promise.resolve();
  }

  publish({
    running: true,
    lifecycle: "ready",
    lastStartAt: now(),
    lastError: null,
  });
  ctx.log?.info?.(
    `[${accountId}] SMS Gateway channel started (webhook mode)`,
  );

  return new Promise<void>((resolve) => {
    const onAbort = () => {
      ctx.abortSignal?.removeEventListener("abort", onAbort);
      stop();
      resolve();
    };
    ctx.abortSignal?.addEventListener("abort", onAbort);
  });
}

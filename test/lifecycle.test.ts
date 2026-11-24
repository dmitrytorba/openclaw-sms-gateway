import { test } from "vitest";
import assert from "node:assert/strict";
import { runWebhookAccount, type LifecycleStatusPatch } from "../src/lifecycle.js";

function fakeCtx(signal: AbortSignal) {
  const calls: LifecycleStatusPatch[] = [];
  return {
    calls,
    ctx: {
      account: { accountId: "default" },
      abortSignal: signal,
      setStatus: (next: LifecycleStatusPatch) => {
        calls.push(next);
      },
      log: { info: () => {} },
    },
  };
}

test("publishes ready on start and stopped on abort", async () => {
  const abort = new AbortController();
  const { calls, ctx } = fakeCtx(abort.signal);
  let t = 1000;
  const done = runWebhookAccount(ctx, () => t);

  assert.deepEqual(calls, [
    {
      accountId: "default",
      running: true,
      lifecycle: "ready",
      lastStartAt: 1000,
      lastError: null,
    },
  ]);

  let settled = false;
  void done.then(() => {
    settled = true;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, "startAccount must stay pending until abort");

  t = 2000;
  abort.abort();
  await done;

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], {
    accountId: "default",
    running: false,
    lifecycle: "stopped",
    lastStopAt: 2000,
  });
});

test("already-aborted signal publishes stopped only and resolves", async () => {
  const abort = new AbortController();
  abort.abort();
  const { calls, ctx } = fakeCtx(abort.signal);
  await runWebhookAccount(ctx, () => 5);
  assert.deepEqual(calls, [
    { accountId: "default", running: false, lifecycle: "stopped", lastStopAt: 5 },
  ]);
});

test("works without setStatus (older gateways)", async () => {
  const abort = new AbortController();
  const done = runWebhookAccount({ account: { accountId: "default" }, abortSignal: abort.signal });
  abort.abort();
  await done;
});

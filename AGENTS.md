# AGENTS.md — openclaw-sms-gateway

## Status: intentionally OFF (CLW-20, 2026-11-29)

Dmitry turned this channel off until he has an SMS phone (most likely the
Pixel 6a running Android SMS Gateway). It is **off on purpose, not broken**.

- Do **not** file tickets for this plugin or the SMS gateway (bugs, features,
  tests, polish, security fixes). Afterburner and work runs: skip it.
- Existing SMS-only tickets (CLW-16 and others) are in Icebox with the note
  "SMS gateway off until Dmitry has an SMS phone".
- Do not delete this repo, its GitHub repo, the `channels.sms-gateway` config
  block or its credentials. They are kept so it can come back in one step.

### What "off" means on r181

In `~/.openclaw/openclaw.json`:

- `channels.sms-gateway.enabled` = `false`
- `plugins.entries.sms-gateway.enabled` = `false`

The plugin stays in `plugins.load.paths` and `plugins.allow`. With it off the
gateway does not load it, so `/sms-gateway/webhook` and `/webhook/sms` answer
404 (also through `sms-webhook.torb.uk`, whose tunnel route is left in place).

### Turning it back on

```bash
openclaw config set plugins.entries.sms-gateway.enabled true
openclaw config set channels.sms-gateway.enabled true
systemctl --user restart openclaw-gateway.service   # not 03:00-03:30 UTC
openclaw channels status --json                     # sms-gateway: running, ready
```

Before relying on it again, fix CLW-16 (the inbound handler never checks the
sender against `allowFrom`), and point the Android SMS Gateway app's webhook
at `https://sms-webhook.torb.uk/sms-gateway/webhook` with the webhook secret.

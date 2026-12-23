---
name: amazon-kdp-connect
description: Connects and manages the Amazon KDP browser session for Playwright automation. Use when signing in to KDP, checking if the session is valid, reconnecting after expiry, or disconnecting.
disable-model-invocation: true
---

# KDP Connect Session

**Agent runs all commands.** Only the Amazon sign-in step requires the user (MFA in Chromium).

## Ensure server is running

```bash
npm run server:start   # background if not already listening on :3001
```

## Check status

```bash
npm run status
```

`status` checks KDP Reports only. For Amazon Ads, verify Ads directly without a
Reports prerequisite or running server:

```bash
npm run egress:verify
npm run session:verify -- --service=ads
```

Use `--service=reports` for Reports. `auth_required` allows saved-session recovery;
it does not establish that manual sign-in is necessary. Transport, parser and
service errors must retain their own error codes. Preserve saved session.
Read [SSH egress](../../docs/SSH-EGRESS.md) for route setup and IP pin. No direct fallback.

## Sign in (agent-driven, machine with a display)

1. Agent starts server if needed.
2. Agent runs: `npm run login`
3. **Tell the user** to complete Amazon sign-in in the visible Chromium window (MFA if prompted).
4. Agent polls: `npm run status` until `connected: true`

Session saved to `~/.config/amazon-kdp-skill/amazon-kdp.json` (mode 0600).

## Sign in (headless VPS — temporary remote desktop)

`npm run login` fails fast here with `code: no_display`; do not retry it. When
`remote-gui` is installed, use:

1. Agent runs `npm run login:remote -- --service=ads` for Ads or
   `npm run login:remote -- --service=reports` for Reports.
2. Read JSON `status`. `already_connected` means silent recovery succeeded;
   continue without asking user to sign in. No desktop URL is returned.
3. Only `input_needed` permits sharing returned secret `url`. Launcher verifies
   worker readiness, desktop health and public HTTP 200, then checks for silent
   recovery again before publishing. Never forward URLs from failures or unknown
   statuses. Password is carried only in URL fragment.
4. User alone completes credentials, CAPTCHA or MFA, then disconnects when
   requested service dashboard loads. Published desktop stays available through
   later automatic success; successful session is saved without retaining lock.
5. Run `session:verify` with same `--service` after recovery or handoff.

Desktop link expires after ten minutes if unopened. First disconnect removes
remote access; login worker retains same browser long enough to save Playwright
storage state, then all display processes stop.

If remote GUI is unavailable, use storage-state capture/import from
`docs/HEADLESS-LOGIN.md`.

Never print, echo, or paste the contents of the storage-state file.

## Disconnect

```bash
npm run api -- DELETE /api/kdp/session
```

Clears session cookies and local metadata cache.

## API

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/kdp/status` | Connection + session timestamp |
| POST | `/api/kdp/login/start` | Open login browser |
| DELETE | `/api/kdp/session` | Log out locally |

## Errors

- **`auth_required`** → Try service-specific remote recovery first; ask user only for `input_needed`.
- **`egress_down`** → fix SSH/config/IP before login; never fall back to direct.
- **`operation_busy`** → wait for current operation.
- **`challenge_required`** → stop and hand off to user; no automated bypass.
- **`probe_failed`** → Amazon gave no clear answer; try again, do not ask for a sign-in.
- **`kdp`** → response/schema/service error; session expiry not established.
- **`code: no_display` from login** → headless host; use the import path above, do not retry
- **Login already in progress** → wait for browser window to finish

See [references/troubleshooting.md](../../references/troubleshooting.md).

# OpenDesign Quota

Orca plugin that shows OpenDesign weekly quota usage in a compact left-aligned status bar item and full details in a right-sidebar panel.

## Behavior

- Worker (`src/worker.ts`) polls the OpenDesign API on startup (skipping the immediate fetch when the cached snapshot in storage is younger than `pollIntervalSeconds`, scheduling the next poll for the remaining time) and every `pollIntervalSeconds` (default 300s, min 60s, max 3600s).
- Reads `controlKey` and optional `workspaceId` from `~/.amr/config.json` (or the `configPath` setting) at runtime. When the config has no workspace id, it resolves the default workspace from `GET /api/v1/workspaces`.
- Fetches `GET /api/v1/workspaces/<workspaceId>/billing/preflight` and `GET /api/v1/workspaces/<workspaceId>/wallet/balance` with `Authorization: Bearer <controlKey>`.
- API base URLs must use `https://` except loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) for local testing; URLs with embedded credentials, query strings or fragments are rejected before any request. When `apiBaseUrl` is unset, empty or the default, the config file's `apiUrl` is used.
- If `/wallet/balance` fails (network/404/5xx) after preflight succeeds, the snapshot keeps the 5h/7d windows and preflight `balanceUsd`; 401/403 are still reported as errors. Consecutive errors apply exponential backoff (2x, 4x, … capped at 3600s), while 429 `Retry-After` is honored whenever it exceeds the exponential backoff.
- Manual refreshes (`refresh` command and panel Refresh button) enforce a 15-second cooldown (`MANUAL_REFRESH_COOLDOWN_MS`) to prevent rapid duplicate API calls.
- Changing `configPath` or `apiBaseUrl` while a refresh is in flight aborts the stale request and immediately reruns with the new settings.
- Pure parsing, formatting and config structure mapping live in `src/quota.ts` and are re-exported by the I/O client `src/opendesign.ts`, so panels and unit tests use them without Node builtins.
- Status bar text shows compact 7-day weekly quota used percentage (e.g. `OD 12%`, `OD --` while loading, `OD !` on error); tone is `neutral`, `warning` below 20% remaining, or `danger` below 5% remaining. Errors show `danger`. Tooltip is single-line and bounded to 256 characters.
- Caches only the non-secret last snapshot in plugin storage under `lastSnapshot`. The `controlKey` is never stored, logged, shown in tooltips or sent to the panel.
- Panel (`src/panel.tsx`) shows 7-day weekly and 5-hour window usage/remaining progress, used/limit credits, reset times, wallet balance and expiry, last updated time, a prominent Refresh button and an error banner. Reset/updated times use Orca `RelativeTime` with no panel polling.

## Settings

- `pollIntervalSeconds` (integer, default 300, 60–3600)
- `configPath` (string, default `~/.amr/config.json`)
- `apiBaseUrl` (string, default `https://amr-api.open-design.ai`)

## Errors

Missing config, missing key, network/timeouts, HTTP 401/402/403/404/429/5xx and invalid responses produce a sanitized error state. Error messages never include the `controlKey` value.

## Commands

- `refresh` — refresh quota immediately (subject to the 15-second manual refresh cooldown).
- `openPanel` — open the OpenDesign Quota right-sidebar detail panel (via `orca plugin open`), refreshing only when no snapshot is loaded or the current snapshot is older than `pollIntervalSeconds` (triggered by pressing the status bar item; Orca's plugin API does not provide a native status-bar popover).

## Development

```sh
orca plugin types .
npx tsc -p .
orca plugin test . --json
orca plugin check . --json
orca plugin validate . --json
orca plugin inspect . --json
```

`.orca/` is generated and gitignored.

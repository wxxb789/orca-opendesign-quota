# OpenDesign Quota

Orca plugin that shows OpenDesign subscription quota and wallet balance in a left-aligned status bar item and a right-sidebar panel.

## Behavior

- Worker (`src/worker.ts`) polls the OpenDesign API on startup and every `pollIntervalSeconds` (default 60s).
- Reads `controlKey` and optional `workspaceId` from `~/.amr/config.json` (or the `configPath` setting) at runtime. When the config has no workspace id, it resolves the default workspace from `GET /api/v1/workspaces`.
- Fetches `GET /api/v1/workspaces/<workspaceId>/billing/preflight` and `GET /api/v1/workspaces/<workspaceId>/wallet/balance` with `Authorization: Bearer <controlKey>`.
- API base URLs must use `https://` except loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) for local testing; URLs with embedded credentials, query strings or fragments are rejected before any request. When `apiBaseUrl` is unset, empty or the default, the config file's `apiUrl` is used.
- If `/wallet/balance` fails (network/404/5xx) after preflight succeeds, the snapshot keeps the 5h/7d windows and preflight `balanceUsd`; 401/403 are still reported as errors. 429 `Retry-After` schedules the next poll with a clamped backoff.
- Changing `configPath` or `apiBaseUrl` while a refresh is in flight aborts the stale request and immediately reruns with the new settings.
- Pure parsing, formatting and config structure mapping live in `src/quota.ts` and are re-exported by the I/O client `src/opendesign.ts`, so panels and unit tests use them without Node builtins.
- Status bar text summarizes 5-hour and 7-day remaining percentages; tone is `neutral`, `warning` below 20% remaining, or `danger` below 5% remaining. Errors show `danger`.
- Caches only the non-secret last snapshot in plugin storage under `lastSnapshot`. The `controlKey` is never stored, logged, shown in tooltips or sent to the panel.
- Panel (`src/panel.tsx`) shows 5-hour and 7-day remaining progress, used/limit credits, reset times, wallet balance and expiry, last updated time, refresh button and an error banner. Reset/updated times use Orca `RelativeTime` with no panel polling.

## Settings

- `pollIntervalSeconds` (integer, default 60, 5–3600)
- `configPath` (string, default `~/.amr/config.json`)
- `apiBaseUrl` (string, default `https://amr-api.open-design.ai`)

## Errors

Missing config, missing key, network/timeouts, HTTP 401/402/403/404/429/5xx and invalid responses produce a sanitized error state. Error messages never include the `controlKey` value.

## Commands

- `refresh` — refresh quota immediately (also triggered by pressing the status bar item).
- `openPanel` — refresh quota and return a hint to open the OpenDesign Quota panel from the right sidebar (Orca's worker API has no host method to open a sidebar panel directly).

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

# looot-status

Data behind [looot.ai/status](https://looot.ai/status). The Worker and `probe-core.mjs` live here and are the source of truth (#3449).
`scripts/status/data-repo` in loootai/coset-gateway is an older copy until the sync issue linked in PR 2 is done.

- `probe.mjs` is the manual run of the same checks (`.github/workflows/probe.yml`, dispatch only); the logic is in `probe-core.mjs`, shared
  with the Worker. Plain requests, no key.
- `incidents/` holds one markdown note per incident. Copy `incidents/_TEMPLATE.md` to `incidents/<date>-<slug>.md`,
  fill it in with the wording of the approved outage notice (B1, B2, B3 in
  `docs/security/customer-incident-notice-templates.md`) and push. The page shows it within a few minutes.
  - `status`: investigating, identified, monitoring or resolved. `impact`: degraded or down.
  - `components`: any of api, dashboard, catalog, mcp, comma separated.
  - Add each update as a new `## <time> UTC, <status>` section at the top of the updates; set `resolved:` and
    `status: resolved` when it is over.
- Never put a key, a customer's name or internal detail in a note: this repo is public.

## The Worker runs the checks (#3449)

A Cloudflare Worker (`worker/index.mjs`, `wrangler.toml`, free plan) runs the five checks (API, website, catalog, runs, MCP)
every minute with the code in `probe-core.mjs`, keeps `status.json` (90 days of daily counts, 30 days of hourly counts, the
last 3 results per component) in a Durable Object with SQLite storage, and serves it at `GET /status.json`
(`Cache-Control: max-age=30`, CORS for looot.ai). Nothing else is public. The incident notes in `incidents/` stay here: the
Worker reads them from GitHub and caches them for 5 minutes. The first run seeds the daily counts from the `status.json` in this repo (it has no hourly history, so hourly bars start empty).
History now lives only in the Durable Object, with no backup copy.
`status.json` in this repo is no longer updated by the Worker; `probe.yml` is manual only (one round by hand, and the rollback).

Test: `node --test worker/status.test.mjs`. Deploy (a human step): `npx wrangler deploy`; no secrets.

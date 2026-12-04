// looot status Worker (#3353, #3449). A Cloudflare Worker with a Cron Trigger every minute: it runs the five component checks
// itself (same code as probe.mjs, probe-core.mjs), merges them into the stored state (90 days of daily counts, 30 days of
// hourly counts, the last 3 results per component) and keeps the result as status.json in a Durable Object with SQLite
// storage. GET /status.json serves it; nothing else is public. The incident notes stay in this repo (incidents/*.md): the
// Worker reads them from GitHub and caches them for a few minutes. No GitHub token and no GitHub Actions involved.
import { buildStatus, parseIncident, recordChecks, runChecks } from "../probe-core.mjs";

/** Seconds browsers and looot.ai's server cache the file: one probe round is a minute, so 30 s keeps the page near-live. */
export const CACHE_SECONDS = 30;
/** How long the incident notes are cached before GitHub is asked again (the unauthenticated API allows 60 calls an hour). */
export const INCIDENTS_TTL_MS = 5 * 60 * 1000;
/** Origins allowed to read status.json from a browser. */
export const ALLOWED_ORIGINS = ["https://looot.ai", "https://www.looot.ai", "https://status.looot.ai"];
const STATE_KEY = "status";
const INCIDENTS_KEY = "incidents";
const GITHUB_HEADERS = { "user-agent": "looot-status-worker", accept: "application/vnd.github+json" };

/** Wraps the Durable Object binding as get(key) -> text or null, put(key, text). */
export function durableStore(env) {
  const stub = env.STORE.get(env.STORE.idFromName("status"));
  return {
    async get(key) {
      const res = await stub.fetch(`https://store/?key=${key}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`store read ${key} answered ${res.status}`);
      return res.text();
    },
    async put(key, text) {
      const res = await stub.fetch(`https://store/?key=${key}`, { method: "PUT", body: text });
      if (!res.ok) throw new Error(`store write ${key} answered ${res.status}`);
    },
  };
}

/** The newest notes read per refresh: the free plan allows 50 outgoing requests a run, and old resolved notes are not worth them. */
export const MAX_INCIDENT_NOTES = 20;

/** Reads the newest MAX_INCIDENT_NOTES notes of incidents/*.md from the GitHub repo (cached INCIDENTS_TTL_MS in the store); a
 * broken or unreadable note is skipped and logged, and a failed listing keeps the last good list and retries after the same TTL. */
export async function loadIncidents(env, store, now) {
  const cached = JSON.parse((await store.get(INCIDENTS_KEY)) ?? "null");
  if (cached && now.getTime() - cached.fetchedAt < INCIDENTS_TTL_MS) return cached.items;
  const branch = env.BRANCH ?? "main";
  let items;
  try {
    const list = await fetch(`https://api.github.com/repos/${env.REPO}/contents/incidents?ref=${branch}`, { headers: GITHUB_HEADERS });
    if (list.status === 404) items = [];
    else {
      if (!list.ok) throw new Error(`incident list answered ${list.status}`);
      const names = (await list.json()).map((f) => f.name).filter((n) => n.endsWith(".md") && !n.startsWith("_")).sort().reverse().slice(0, MAX_INCIDENT_NOTES);
      items = [];
      for (const name of names) {
        try {
          const raw = await fetch(`https://raw.githubusercontent.com/${env.REPO}/${branch}/incidents/${name}`);
          if (!raw.ok) throw new Error(`${name} answered ${raw.status}`);
          items.push(parseIncident(name.replace(/\.md$/, ""), await raw.text()));
        } catch (error) {
          console.error(`incident note skipped: ${error.message}`);
        }
      }
    }
  } catch (error) {
    console.error(`incidents not refreshed: ${error.message}`);
    items = cached?.items ?? [];
  }
  try {
    await store.put(INCIDENTS_KEY, JSON.stringify({ fetchedAt: now.getTime(), items }));
  } catch (error) {
    console.error(`incident cache not saved: ${error.message}`); // the checks must still be published
  }
  return items;
}

/** The first run only: the status.json published from the repo, so the history bars are not wiped. Null when SEED_URL is unset
 * (start empty on purpose); throws when it cannot be read, so the run fails and is retried a minute later instead of starting
 * with empty history for good. */
export async function loadSeed(env) {
  if (!env.SEED_URL) return null;
  const res = await fetch(env.SEED_URL, { headers: { "user-agent": "looot-status-worker" } });
  if (!res.ok) throw new Error(`seed answered ${res.status}`);
  const seed = await res.json();
  if (seed?.version !== 1) throw new Error("seed has an unknown shape");
  return seed;
}

/** One probe round: checks, merge into the stored (or seeded) state, publish. Returns the new status object. */
export async function runProbe(env, store, now = new Date(), check = runChecks) {
  const raw = await store.get(STATE_KEY);
  const previous = raw ? JSON.parse(raw) : await loadSeed(env);
  const [checks, incidents] = await Promise.all([check(now), loadIncidents(env, store, now)]);
  const state = recordChecks(previous ? { days: previous.days, hours: previous.hours, recent: previous.recentChecks ?? {} } : null, checks, now);
  const monitoring = { ...(previous?.monitoring ?? {}) };
  if (!monitoring.probeSince) monitoring.probeSince = now.toISOString();
  const status = { ...buildStatus(state, incidents, now, { logHours: previous?.logHours, monitoring }), recentChecks: state.recent };
  await store.put(STATE_KEY, JSON.stringify(status));
  return status;
}

function corsHeaders(origin) {
  return ALLOWED_ORIGINS.includes(origin) ? { "access-control-allow-origin": origin, vary: "Origin" } : { vary: "Origin" };
}

/** Serves GET /status.json (and the CORS preflight); every other path or method is refused. */
export async function handleRequest(request, env, store = durableStore(env)) {
  const url = new URL(request.url);
  const cors = corsHeaders(request.headers.get("origin") ?? "");
  if (url.pathname !== "/status.json") return new Response("not found\n", { status: 404 });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors, "access-control-allow-methods": "GET", "access-control-max-age": "86400" } });
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed\n", { status: 405, headers: { allow: "GET, HEAD, OPTIONS" } });
  let body;
  try {
    body = await store.get(STATE_KEY);
  } catch (error) {
    console.error(error.message);
    return new Response('{"error":"storage error"}', { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store", ...cors } });
  }
  if (!body) return new Response('{"error":"no status yet"}', { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store", ...cors } });
  return new Response(request.method === "HEAD" ? null : body, {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": `public, max-age=${CACHE_SECONDS}`, ...cors },
  });
}

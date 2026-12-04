// looot status probe, shared logic (#3353, #3443, #3449). Pure functions and one fetch helper, no Node-only imports, so the
// same code runs in the Cloudflare Worker (worker/index.mjs, once a minute) and in the manual probe.mjs. Source: the probe in
// coset-gateway at scripts/status/data-repo, split so the Worker can import it.
/** Days of history kept and shown. */
export const HISTORY_DAYS = 90;
/** Hours of hourly history kept and shown (30 days). */
export const HISTORY_HOURS = 720;
/** A check slower than this counts as up but slow (degraded). */
export const SLOW_MS = 5000;
const TIMEOUT_MS = 15000;
const INCIDENT_STATES = new Set(["investigating", "identified", "monitoring", "resolved"]);

/** The components on the page and how each is checked; `accept` decides up or down from the answer. */
export const COMPONENTS = [
  {
    id: "api",
    name: "API gateway",
    description: "REST API, CLI and runs",
    request: { url: "https://api.looot.ai/ready", method: "GET" },
    accept: (res) => res.status === 200 && /"status"\s*:\s*"ok"/.test(res.body),
  },
  {
    id: "dashboard",
    name: "Website and dashboard",
    description: "looot.ai, sign-in and the dashboard",
    request: { url: "https://looot.ai/auth/sign-in", method: "GET" },
    accept: (res) => res.status === 200,
  },
  {
    id: "catalog",
    name: "Catalog",
    description: "Search and the public catalog",
    request: { url: "https://api.looot.ai/v1/public-catalog?limit=1", method: "GET" },
    accept: (res) => res.status === 200 && /"items"\s*:\s*\[\s*\{/.test(res.body),
  },
  {
    id: "runs",
    name: "Runs",
    description: "Starting a run at api.looot.ai/v1/runs",
    // Without a key the runs route answers 401 "unauthorized": that proves the route and its auth layer answer, not that a
    // paid run succeeds. The request-log history (logHours) adds the share of real runs that got a server error.
    request: { url: "https://api.looot.ai/v1/runs", method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    accept: (res) => res.status === 401 && /"unauthorized"/.test(res.body),
  },
  {
    id: "mcp",
    name: "MCP",
    description: "The MCP server at api.looot.ai/mcp",
    // Without a key the MCP route answers 401 with a WWW-Authenticate challenge: that proves the route and its auth layer answer.
    request: {
      url: "https://api.looot.ai/mcp",
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "looot-status-probe", version: "1" } } }),
    },
    accept: (res) => res.status === 401 && Boolean(res.wwwAuthenticate),
  },
];

/** Turns one answer (or a network error) into a check result: ok, slow or down, with the status code and time taken. */
export function classifyCheck(component, res, at) {
  if (res.error) return { at, ok: false, slow: false, status: null, ms: res.ms ?? null, error: String(res.error).slice(0, 120) };
  const ok = component.accept(res);
  return { at, ok, slow: ok && res.ms > SLOW_MS, status: res.status, ms: res.ms, error: ok ? null : `unexpected answer ${res.status}` };
}

/** Sends one component request with a timeout and returns status, body, WWW-Authenticate and time taken, or an error. */
export async function runRequest(request) {
  const started = Date.now();
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: { "user-agent": "looot-status-probe", ...(request.headers ?? {}) },
      body: request.body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await response.text()).slice(0, 4000);
    return { status: response.status, body, wwwAuthenticate: response.headers.get("www-authenticate"), ms: Date.now() - started };
  } catch (error) {
    return { error: error?.name === "TimeoutError" ? `timeout after ${TIMEOUT_MS} ms` : error?.message ?? "request failed", ms: Date.now() - started };
  }
}

/** The hour key ("2026-11-25T17", UTC) of a time. */
export function hourKey(date) {
  return date.toISOString().slice(0, 13);
}

/** Drops hour keys older than HISTORY_HOURS before now. */
export function trimHours(hours, now) {
  const oldest = hourKey(new Date(now.getTime() - (HISTORY_HOURS - 1) * 3600000));
  const kept = {};
  for (const [key, value] of Object.entries(hours ?? {})) if (key >= oldest) kept[key] = value;
  return kept;
}

/** Adds one round of checks to the state: the last 3 results per component, the daily up/total counts (90 days) and the
 * hourly n/down/slow counts (30 days). */
export function recordChecks(previous, checks, now) {
  const day = now.toISOString().slice(0, 10);
  const hour = hourKey(now);
  const days = { ...(previous?.days ?? {}) };
  const hours = { ...(previous?.hours ?? {}) };
  const recent = { ...(previous?.recent ?? {}) };
  for (const [id, check] of Object.entries(checks)) {
    const hourBucket = { ...(hours[hour] ?? {}) };
    const h = hourBucket[id] ?? { n: 0, down: 0, slow: 0 };
    hourBucket[id] = { n: h.n + 1, down: h.down + (check.ok ? 0 : 1), slow: h.slow + (check.ok && check.slow ? 1 : 0) };
    hours[hour] = hourBucket;
    const bucket = { ...(days[day] ?? {}) };
    const counts = bucket[id] ?? { up: 0, total: 0 };
    bucket[id] = { up: counts.up + (check.ok ? 1 : 0), total: counts.total + 1 };
    days[day] = bucket;
    recent[id] = [check, ...(recent[id] ?? [])].slice(0, 3);
  }
  const oldest = new Date(now.getTime() - (HISTORY_DAYS - 1) * 86400000).toISOString().slice(0, 10);
  for (const key of Object.keys(days)) if (key < oldest) delete days[key];
  return { days, hours: trimHours(hours, now), recent };
}

/** Current state of one component from its last results and any open incident: up, degraded or down. Two failures in a row are down, one is degraded. */
export function componentState(recent, openIncidentImpact) {
  let state = "up";
  if (recent?.length) {
    if (!recent[0].ok && recent[1] && !recent[1].ok) state = "down";
    else if (!recent[0].ok || recent[0].slow) state = "degraded";
  } else state = "unknown";
  if (openIncidentImpact === "down") return "down";
  if (openIncidentImpact && state === "up") return "degraded";
  return state;
}

/** Parses one incident note: front matter (title, status, components, impact, started, resolved) and "## <time UTC>, <status>" updates, newest first. */
export function parseIncident(id, text) {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text.replace(/\r\n/g, "\n"));
  if (!match) throw new Error(`${id}: missing front matter`);
  const meta = {};
  for (const line of match[1].split("\n")) {
    const kv = /^([a-z]+):\s*(.*)$/.exec(line.trim());
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  if (!meta.title) throw new Error(`${id}: title is required`);
  const status = (meta.status || "investigating").toLowerCase();
  if (!INCIDENT_STATES.has(status)) throw new Error(`${id}: status must be one of ${[...INCIDENT_STATES].join(", ")}`);
  const known = new Set(COMPONENTS.map((c) => c.id));
  const components = (meta.components || "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const c of components) if (!known.has(c)) throw new Error(`${id}: unknown component ${c}`);
  const updates = [];
  for (const section of match[2].split(/^## /m).slice(1)) {
    const [heading, ...rest] = section.split("\n");
    const head = /^(.+?),\s*([a-z]+)\s*$/i.exec(heading.trim());
    updates.push({ at: head ? head[1].trim() : heading.trim(), status: head ? head[2].toLowerCase() : null, body: rest.join("\n").trim() });
  }
  return {
    id,
    title: meta.title,
    status,
    impact: meta.impact === "down" ? "down" : "degraded",
    components,
    started: meta.started || null,
    resolved: meta.resolved || null,
    updates,
  };
}

/** Builds the published status.json from the probe state, the incidents and the log history passed through unchanged
 * (trimmed to 30 days). `monitoring` says since when each source covers the page. */
export function buildStatus(state, incidents, now, carried = {}) {
  const open = incidents.filter((i) => i.status !== "resolved");
  return {
    version: 1,
    generatedAt: now.toISOString(),
    components: COMPONENTS.map((c) => {
      const impact = open.filter((i) => i.components.includes(c.id)).reduce((worst, i) => (worst === "down" || i.impact === "down" ? "down" : "degraded"), null);
      const recent = state.recent[c.id] ?? [];
      return { id: c.id, name: c.name, description: c.description, state: componentState(recent, impact), lastCheck: recent[0] ?? null };
    }),
    days: state.days,
    hours: state.hours ?? {},
    logHours: trimHours(carried.logHours, now),
    monitoring: carried.monitoring ?? {},
    incidents,
  };
}

/** Runs every component check once, in parallel, and returns the results by component id. */
export async function runChecks(now) {
  const answers = await Promise.all(COMPONENTS.map((c) => runRequest(c.request)));
  const checks = {};
  COMPONENTS.forEach((c, i) => (checks[c.id] = classifyCheck(c, answers[i], now.toISOString())));
  return checks;
}

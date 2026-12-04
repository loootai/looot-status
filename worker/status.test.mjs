import { test } from "node:test";
import assert from "node:assert/strict";
import { durableStore, handleRequest, MAX_INCIDENT_NOTES, loadIncidents, runProbe, INCIDENTS_TTL_MS } from "./status.mjs";
import { COMPONENTS } from "../probe-core.mjs";

const env = { REPO: "loootai/looot-status", BRANCH: "main", SEED_URL: "https://seed/status.json" };
const memoryStore = () => {
  const m = new Map();
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v) };
};
const allUp = (now) => async () => Object.fromEntries(COMPONENTS.map((c) => [c.id, { at: now.toISOString(), ok: true, slow: false, status: 200, ms: 100, error: null }]));
const allDown = (now) => async () => Object.fromEntries(COMPONENTS.map((c) => [c.id, { at: now.toISOString(), ok: false, slow: false, status: 502, ms: 100, error: "unexpected answer 502" }]));
const NOTE = "---\ntitle: API errors\nstatus: resolved\ncomponents: api\nimpact: degraded\nstarted: 2026-11-25T17:42Z\nresolved: 2026-11-25T17:50Z\n---\n## 17:50 UTC, resolved\nBack.\n";
const seed = { version: 1, generatedAt: "2026-12-04T13:35:51Z", components: [], days: { "2026-12-03": { api: { up: 5, total: 5 } } }, hours: { "2026-12-04T10": { api: { n: 5, down: 0, slow: 0 } } }, logHours: { "2026-12-04T09": { api: { n: 60, down: 1, degraded: 2 } } }, monitoring: { probeSince: "2026-11-24T12:16:00Z" }, incidents: [], recentChecks: {} };

/** Routes the Worker's outbound fetches: seed, GitHub listing, raw notes. */
function mockFetch({ seedBody = seed, notes = { "2026-11-25-api-errors.md": NOTE, "_TEMPLATE.md": "x" }, listStatus = 200 } = {}) {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (url === env.SEED_URL) return seedBody ? new Response(JSON.stringify(seedBody)) : new Response("no", { status: 500 });
    if (String(url).startsWith("https://api.github.com/repos/loootai/looot-status/contents/incidents")) {
      return listStatus === 200 ? new Response(JSON.stringify(Object.keys(notes).map((name) => ({ name })))) : new Response("limit", { status: listStatus });
    }
    const name = String(url).split("/incidents/")[1];
    return notes[name] ? new Response(notes[name]) : new Response("", { status: 404 });
  };
  return calls;
}

test("first run seeds history from the repo status.json and adds the new check on top", async () => {
  mockFetch();
  const store = memoryStore();
  const now = new Date("2026-12-04T16:00:30Z");
  const status = await runProbe(env, store, now, allUp(now));
  assert.equal(status.days["2026-12-03"].api.total, 5, "old days kept");
  assert.deepEqual(status.days["2026-12-04"].api, { up: 1, total: 1 });
  assert.deepEqual(status.hours["2026-12-04T10"].api, { n: 5, down: 0, slow: 0 });
  assert.deepEqual(status.hours["2026-12-04T16"].api, { n: 1, down: 0, slow: 0 });
  assert.equal(status.logHours["2026-12-04T09"].api.n, 60, "log history carried");
  assert.equal(status.monitoring.probeSince, "2026-11-24T12:16:00Z");
  assert.equal(status.version, 1);
  assert.deepEqual(status.components.map((c) => c.id), ["api", "dashboard", "catalog", "runs", "mcp"]);
  assert.ok(status.components.every((c) => c.state === "up"));
  assert.equal(JSON.parse(store.m.get("status")).generatedAt, now.toISOString());
});

test("an unreadable seed fails the run and stores nothing, so history is never silently wiped; no SEED_URL starts empty", async () => {
  mockFetch({ seedBody: null });
  const store = memoryStore();
  const now = new Date("2026-12-04T16:00:30Z");
  await assert.rejects(runProbe(env, store, now, allUp(now)), /seed answered 500/);
  assert.equal(store.m.has("status"), false);
  const status = await runProbe({ ...env, SEED_URL: "" }, store, now, allUp(now));
  assert.deepEqual(Object.keys(status.days), ["2026-12-04"]);
  assert.equal(status.monitoring.probeSince, now.toISOString());
});

test("later runs build on the stored state, not the seed; two failures in a row are down", async () => {
  const calls = mockFetch();
  const store = memoryStore();
  const t1 = new Date("2026-12-04T16:00:30Z");
  await runProbe(env, store, t1, allUp(t1));
  const t2 = new Date("2026-12-04T16:01:30Z");
  await runProbe(env, store, t2, allDown(t2));
  const t3 = new Date("2026-12-04T16:02:30Z");
  const status = await runProbe(env, store, t3, allDown(t3));
  assert.equal(calls.filter((u) => u === env.SEED_URL).length, 1);
  assert.deepEqual(status.hours["2026-12-04T16"].api, { n: 3, down: 2, slow: 0 });
  assert.equal(status.recentChecks.api.length, 3);
  assert.equal(status.components.find((c) => c.id === "api").state, "down");
});

test("history stays bounded: hours older than 720 and days older than 90 are dropped", async () => {
  mockFetch({ seedBody: { ...seed, days: { "2026-01-01": { api: { up: 1, total: 1 } }, "2026-12-03": { api: { up: 1, total: 1 } } }, hours: { "2026-11-01T00": { api: { n: 1, down: 0, slow: 0 } }, "2026-12-04T10": { api: { n: 1, down: 0, slow: 0 } } }, logHours: { "2026-11-01T00": { api: { n: 1, down: 0, degraded: 0 } } } } });
  const now = new Date("2026-12-04T16:00:30Z");
  const status = await runProbe(env, memoryStore(), now, allUp(now));
  assert.ok(!("2026-01-01" in status.days) && "2026-12-03" in status.days);
  assert.ok(!("2026-11-01T00" in status.hours) && "2026-12-04T10" in status.hours);
  assert.deepEqual(status.logHours, {});
});

test("incidents come from GitHub, skip templates, and are cached for a few minutes", async () => {
  const calls = mockFetch();
  const store = memoryStore();
  const now = new Date("2026-12-04T16:00:00Z");
  const items = await loadIncidents(env, store, now);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, "2026-11-25-api-errors");
  const n = calls.length;
  await loadIncidents(env, store, new Date(now.getTime() + INCIDENTS_TTL_MS - 1000));
  assert.equal(calls.length, n, "served from cache");
  await loadIncidents(env, store, new Date(now.getTime() + INCIDENTS_TTL_MS + 1000));
  assert.ok(calls.length > n, "refreshed after the TTL");
});

test("a GitHub failure keeps the last good incidents; a broken note is skipped, not fatal", async () => {
  mockFetch();
  const store = memoryStore();
  const now = new Date("2026-12-04T16:00:00Z");
  await loadIncidents(env, store, now);
  mockFetch({ listStatus: 403 });
  const later = new Date(now.getTime() + INCIDENTS_TTL_MS + 1000);
  assert.equal((await loadIncidents(env, store, later)).length, 1);
  mockFetch({ notes: { "a.md": "no front matter", "b.md": NOTE } });
  const fresh = await loadIncidents(env, memoryStore(), now);
  assert.deepEqual(fresh.map((i) => i.id), ["b"]);
});

test("GET /status.json serves the stored file with 30 s cache and CORS for looot.ai only", async () => {
  const store = memoryStore();
  store.m.set("status", '{"version":1}');
  const ok = await handleRequest(new Request("https://status-data.looot.ai/status.json", { headers: { origin: "https://looot.ai" } }), env, store);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "public, max-age=30");
  assert.equal(ok.headers.get("access-control-allow-origin"), "https://looot.ai");
  assert.equal(await ok.text(), '{"version":1}');
  const other = await handleRequest(new Request("https://status-data.looot.ai/status.json", { headers: { origin: "https://evil.example" } }), env, store);
  assert.equal(other.headers.get("access-control-allow-origin"), null);
});

test("nothing else is public: other paths 404, other methods 405, empty store 503, preflight 204", async () => {
  const store = memoryStore();
  assert.equal((await handleRequest(new Request("https://x/"), env, store)).status, 404);
  assert.equal((await handleRequest(new Request("https://x/status.json"), env, store)).status, 503);
  assert.equal((await handleRequest(new Request("https://x/status.json", { method: "POST", body: "{}" }), env, store)).status, 405);
  const pre = await handleRequest(new Request("https://x/status.json", { method: "OPTIONS", headers: { origin: "https://looot.ai" } }), env, store);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "https://looot.ai");
});

test("only the newest 20 incident notes are read, so the request limit never hides a new one", async () => {
  const notes = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`2026-01-${String(i + 1).padStart(2, "0")}-n.md`, NOTE]));
  const calls = mockFetch({ notes });
  const items = await loadIncidents(env, memoryStore(), new Date("2026-12-04T16:00:00Z"));
  assert.equal(items.length, MAX_INCIDENT_NOTES);
  assert.equal(calls.filter((u) => u.includes("/incidents/")).length, MAX_INCIDENT_NOTES);
  assert.equal(items[0].id, "2026-01-60-n", "newest first");
});

test("one unreadable note does not drop the others", async () => {
  mockFetch({ notes: { "a.md": NOTE, "b.md": NOTE } });
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).endsWith("/b.md") ? new Response("", { status: 500 }) : real(url, init));
  const items = await loadIncidents(env, memoryStore(), new Date("2026-12-04T16:00:00Z"));
  assert.deepEqual(items.map((i) => i.id), ["a"]);
});

test("a failed Durable Object read or write throws, and the endpoint answers 503, not 200", async () => {
  const binding = (status) => ({ idFromName: () => "id", get: () => ({ fetch: async () => new Response("boom", { status }) }) });
  await assert.rejects(durableStore({ STORE: binding(500) }).get("status"), /store read status answered 500/);
  await assert.rejects(durableStore({ STORE: binding(500) }).put("status", "{}"), /store write status answered 500/);
  assert.equal(await durableStore({ STORE: binding(404) }).get("status"), null);
  const res = await handleRequest(new Request("https://x/status.json"), env, durableStore({ STORE: binding(500) }));
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("a failed save fails the run so the old state stays and the next minute retries", async () => {
  mockFetch();
  const store = { ...memoryStore(), put: async () => { throw new Error("store write status answered 500"); } };
  const now = new Date("2026-12-04T16:00:30Z");
  await assert.rejects(runProbe(env, store, now, allUp(now)), /store write/);
});

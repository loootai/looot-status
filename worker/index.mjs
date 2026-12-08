// looot status Worker entry (#3353, #3449): Cron Trigger every minute runs the checks, GET /status.json serves the result.
// Logic and its tests live in status.mjs (an entry module may only export handlers and Durable Object classes).
import { durableStore, handleRequest, runProbe } from "./status.mjs";

/** The Durable Object that holds status.json and the incident cache: a tiny key-value store over SQLite storage. */
export class StatusStore {
  constructor(state) {
    this.storage = state.storage;
  }
  /** GET /?key=k returns the stored text (404 when none); PUT /?key=k stores the request body. */
  async fetch(request) {
    const key = new URL(request.url).searchParams.get("key");
    if (!key) return new Response("key required", { status: 400 });
    if (request.method === "PUT") {
      await this.storage.put(key, await request.text());
      return new Response(null, { status: 204 });
    }
    const value = await this.storage.get(key);
    return value === undefined ? new Response(null, { status: 404 }) : new Response(value);
  }
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      runProbe(env, durableStore(env)).then((s) => console.log(JSON.stringify(Object.fromEntries(s.components.map((c) => [c.id, c.state])))))
    );
  },
  fetch: (request, env) => handleRequest(request, env),
};

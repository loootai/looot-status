#!/usr/bin/env node
// looot status probe, manual run (#3353). The Cloudflare Worker (worker/index.mjs) runs the checks every minute and serves
// status.json; this script does one round by hand and writes status.json in the current folder. All logic is in probe-core.mjs.
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildStatus, parseIncident, recordChecks, runChecks } from "./probe-core.mjs";

export * from "./probe-core.mjs";

/** Reads incidents/*.md (files starting with "_" are templates), newest first; a broken note fails the run so it is fixed, never silently dropped. */
export function readIncidents(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md") && !name.startsWith("_"))
    .sort()
    .reverse()
    .map((name) => parseIncident(name.replace(/\.md$/, ""), readFileSync(join(dir, name), "utf8")));
}

async function main() {
  const root = process.cwd();
  const statePath = join(root, "status.json");
  const previous = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null;
  const incidents = readIncidents(join(root, "incidents"));
  const now = new Date();
  const checks = process.argv.includes("--incidents-only") ? {} : await runChecks(now);
  const state = recordChecks(previous ? { days: previous.days, hours: previous.hours, recent: previous.recentChecks ?? {} } : null, checks, now);
  const monitoring = { ...(previous?.monitoring ?? {}) };
  if (!monitoring.probeSince) monitoring.probeSince = "2026-11-24T12:16:00Z";
  const status = { ...buildStatus(state, incidents, now, { logHours: previous?.logHours, monitoring }), recentChecks: state.recent };
  writeFileSync(statePath, `${JSON.stringify(status, null, 1)}\n`);
  for (const c of status.components) console.log(`${c.id}: ${c.state} ${c.lastCheck ? `${c.lastCheck.status ?? c.lastCheck.error} ${c.lastCheck.ms} ms` : ""}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyCleanup, cleanupRoots, formatBytes, planCleanup } from "./cleanup.ts";
import type { Deps } from "./harness.ts";
import { readJson, writeJson } from "./json-file.ts";

export const CLEANUP_MARKER = join("state", "cleanup", "duty.json");

type Marker = { readonly last: string };

/**
 * The duty loop's once-a-day sweep: the first pass of a UTC day applies both windows, and every later pass that day
 * returns immediately. A failed removal is logged per entry and never holds the marker back, so a locked file is
 * retried the next day instead of spinning the duty loop.
 */
export function runDutyCleanup(d: Deps): { action: "cleanup"; detail: string } | undefined {
  const now = d.now();
  const date = new Date(now).toISOString().slice(0, 10);
  const marker = join(d.store.root, CLEANUP_MARKER);
  if (readJson<Marker>(marker)?.last === date) return undefined;
  const plan = planCleanup({ roots: cleanupRoots(d.store.root), lanes: d.store.lanes(), now });
  const out = applyCleanup(plan, { stateDir: join(d.store.root, "state"), now });
  mkdirSync(dirname(marker), { recursive: true });
  writeJson(marker, { last: date });
  for (const f of out.failed) console.error(`CLEANUP failed ${f.path}: ${f.error}`);
  if (out.removed.length === 0 && out.failed.length === 0) return undefined;
  const bytes = out.removed.reduce((sum, e) => sum + e.bytes, 0);
  const items = `${out.removed.length} item${out.removed.length === 1 ? "" : "s"}`;
  const failed = out.failed.length === 0 ? "" : `, ${out.failed.length} failed`;
  return { action: "cleanup", detail: `${items}, ${formatBytes(bytes)} freed${failed}` };
}

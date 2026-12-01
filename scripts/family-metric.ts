/**
 * The keep-only-if-it-helps metric for the per-family prompt addenda.
 *
 * `bun scripts/family-metric.ts [--root DIR] [--from YYYY-MM-DD] [--to YYYY-MM-DD]` reads lane records and lane gate
 * receipts, groups tuned lanes by the addendum recorded at start, and prints lanes, rounds to CLEAR, BLOCK count, failed
 * gates and median lane duration. `--from`/`--to` are inclusive UTC dates; omitting them covers every record. Receipts
 * are joined by lane key and count only from the lane's start, so a restarted key's older receipts never join the new
 * lane; the receipt's head is the reviewed tip, not a join key.
 */
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { one, parse } from "../src/cli-args.ts";
import { FAMILIES, type Family } from "../src/prompt-families.ts";

const DAY_MS = 86_400_000;
const FAILED_VERDICTS: ReadonlySet<string> = new Set(["reviewer_timeout", "reviewer_empty", "review_partial"]);
const RECEIPT_FILE = /^lane_(.+)@[0-9a-f]{7,64}\.json$/;
const FAMILY_ROWS: readonly (Family | "unknown")[] = [...FAMILIES, "unknown"];

export type FamilyRow = {
  readonly family: Family | "unknown";
  readonly lanes: number;
  readonly roundsToClear: number | undefined;
  readonly blocks: number;
  readonly failedGates: number;
  readonly medianDurationMs: number | undefined;
};

export type MetricOptions = { readonly root: string; readonly from?: string; readonly to?: string };

type LaneRecord = { key: string; model?: string; addendum?: Family; start?: number; ready?: number };
type Receipt = { readonly verdict: string; readonly at: number };
type Bucket = {
  lanes: number;
  readonly rounds: number[];
  blocks: number;
  failed: number;
  readonly durations: number[];
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const field = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);

const isFamily = (value: unknown): value is Family =>
  typeof value === "string" && (FAMILIES as readonly string[]).includes(value);

const timeOf = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
};

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

const laneRecord = (file: string, raw: unknown): LaneRecord => {
  const named = field(raw, "key");
  const model = field(raw, "model");
  const addendum = field(raw, "addendum");
  const start = timeOf(field(raw, "createdAt")) ?? timeOf(field(raw, "openedAt"));
  const ready = timeOf(field(field(raw, "final"), "at")) ?? timeOf(field(field(raw, "claim"), "at"));
  return {
    key: typeof named === "string" ? named : file.replace(/\.json$/, ""),
    ...(typeof model === "string" ? { model } : {}),
    ...(isFamily(addendum) ? { addendum } : {}),
    ...(start === undefined ? {} : { start }),
    ...(ready === undefined ? {} : { ready }),
  };
};

const readDir = (dir: string): Map<string, LaneRecord> => {
  const lanes = new Map<string, LaneRecord>();
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .sort();
  } catch {
    return lanes;
  }
  for (const file of files) {
    const raw = readJson(join(dir, file));
    if (!isRecord(raw)) continue;
    const lane = laneRecord(file, raw);
    if (!lanes.has(lane.key)) lanes.set(lane.key, lane);
  }
  return lanes;
};

/** Current records win; legacy records only fill a missing model/addendum/start for the same key, never add keys. */
const readLanes = (root: string): Map<string, LaneRecord> => {
  const current = readDir(join(root, "lanes"));
  const legacy = readDir(join(root, "state", "lanes"));
  if (current.size === 0) return legacy;
  for (const [key, lane] of current) {
    const old = legacy.get(key);
    if (old === undefined) continue;
    if (lane.model === undefined && old.model !== undefined) lane.model = old.model;
    if (lane.addendum === undefined && old.addendum !== undefined) lane.addendum = old.addendum;
    if (lane.start === undefined && old.start !== undefined) lane.start = old.start;
  }
  return current;
};

const readReceipts = (root: string): Map<string, Receipt[]> => {
  const receipts = new Map<string, Receipt[]>();
  let files: string[];
  try {
    files = readdirSync(join(root, "receipts")).sort();
  } catch {
    return receipts;
  }
  for (const file of files) {
    const match = RECEIPT_FILE.exec(file);
    if (match === null) continue;
    const raw = readJson(join(root, "receipts", file));
    if (!isRecord(raw)) continue;
    const at = timeOf(raw["at"]);
    const verdict = typeof raw["verdict"] === "string" ? raw["verdict"] : "";
    if (at === undefined) continue;
    const key = match[1]!;
    const list = receipts.get(key) ?? [];
    list.push({ verdict, at });
    receipts.set(key, list);
  }
  return receipts;
};

const dayStart = (text: string, flag: string): number => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error(`${flag} must be YYYY-MM-DD, got ${text}`);
  const at = Date.parse(`${text}T00:00:00.000Z`);
  if (!Number.isFinite(at)) throw new Error(`${flag} is not a date: ${text}`);
  return at;
};

const median = (values: readonly number[]): number | undefined => {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

export const computeFamilyMetrics = (opts: MetricOptions): FamilyRow[] => {
  const from = opts.from === undefined ? undefined : dayStart(opts.from, "--from");
  const to = opts.to === undefined ? undefined : dayStart(opts.to, "--to") + DAY_MS;
  const lanes = readLanes(opts.root);
  const receipts = readReceipts(opts.root);
  const buckets = new Map<Family | "unknown", Bucket>(
    FAMILY_ROWS.map((family) => [family, { lanes: 0, rounds: [], blocks: 0, failed: 0, durations: [] }]),
  );
  for (const lane of lanes.values()) {
    if (from !== undefined && (lane.start === undefined || lane.start < from)) continue;
    if (to !== undefined && (lane.start === undefined || lane.start >= to)) continue;
    const bucket = buckets.get(lane.addendum ?? "unknown")!;
    bucket.lanes++;
    if (lane.start !== undefined && lane.ready !== undefined && lane.ready >= lane.start)
      bucket.durations.push(lane.ready - lane.start);
    const rounds = (receipts.get(lane.key) ?? [])
      .filter((r) => lane.start === undefined || r.at >= lane.start)
      .filter((r) => (from === undefined || r.at >= from) && (to === undefined || r.at < to))
      .sort((a, b) => a.at - b.at);
    bucket.blocks += rounds.filter((r) => r.verdict === "BLOCK").length;
    bucket.failed += rounds.filter((r) => FAILED_VERDICTS.has(r.verdict)).length;
    const cleared = rounds.findIndex((r) => r.verdict === "CLEAR");
    if (cleared >= 0) bucket.rounds.push(cleared + 1);
  }
  return [...buckets.entries()]
    .filter(([, bucket]) => bucket.lanes > 0)
    .map(([family, bucket]) => ({
      family,
      lanes: bucket.lanes,
      roundsToClear: median(bucket.rounds),
      blocks: bucket.blocks,
      failedGates: bucket.failed,
      medianDurationMs: median(bucket.durations),
    }));
};

export const formatFamilyMetrics = (rows: readonly FamilyRow[]): string => {
  const header = ["family", "lanes", "roundsToClear", "blocks", "failedGates", "medianDuration"];
  const body = rows.map((row) => [
    row.family,
    String(row.lanes),
    row.roundsToClear === undefined ? "-" : String(row.roundsToClear),
    String(row.blocks),
    String(row.failedGates),
    row.medianDurationMs === undefined ? "-" : `${Math.round(row.medianDurationMs / 60_000)}m`,
  ]);
  const widths = header.map((cell, i) => Math.max(cell.length, ...body.map((line) => line[i]!.length)));
  const line = (cells: readonly string[]) =>
    cells.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!))).join("  ");
  return [line(header), ...body.map(line)].join("\n");
};

if (import.meta.main) {
  const args = parse(process.argv.slice(2));
  const root = one(args, "root") ?? process.env["DORI_HOME"] ?? join(homedir(), ".dori");
  const from = one(args, "from");
  const to = one(args, "to");
  const rows = computeFamilyMetrics({
    root,
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
  });
  console.log(formatFamilyMetrics(rows));
}

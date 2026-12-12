import { one, type Args } from "./cli-args.ts";
import { Refusal } from "./refusal.ts";

export const USAGE_REPORT_SCHEMA = "usage-report/1";
const DEFAULT_CONSOLE_URL = "http://127.0.0.1:7317";
const REQUEST_TIMEOUT_MS = 30_000;
export type UsageFetch = (
  url: string,
  init: { signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
export type UsageReportOptions = {
  fetchImpl?: UsageFetch;
  log?: (line: string) => void;
};

const SINCE = {
  "24h": "recent24h",
  "7d": "week",
  today: "today",
  all: "cumulative",
} as const;
type SinceArg = keyof typeof SINCE;

type CostRow = {
  provider?: string;
  model?: string;
  session?: string;
  project?: string;
  providers?: string[];
  tokens?: number;
  usd?: number | null;
  records?: number;
  costKnownRecords?: number;
  costUnknownRecords?: number;
  reason?: string | null;
};

type CacheLine = {
  provider?: string;
  hitRate?: number | null;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheableTokens?: number;
  reason?: string | null;
  byProvider?: CacheLine[];
};

type WindowLine = {
  provider?: string;
  account?: string;
  label?: string;
  used?: number | null;
  cap?: number | null;
  usedPercent?: number | null;
  resetsAt?: string | null;
  reason?: string | null;
  burn?: { status?: string; elapsedPercent?: number | null; pointsAhead?: number | null; reason?: string | null };
};

type SignalLine = {
  kind?: string;
  severity?: string;
  provider?: string;
  providers?: string[];
  session?: string;
  window?: string;
  bucket?: string;
  ratio?: number;
  pointsBelow?: number;
  usedPercent?: number;
  resetsAt?: string;
};

type CostWindowLine = {
  window?: string;
  from?: string;
  to?: string;
  totals?: CostRow & { sessions?: number };
  byProvider?: CostRow[];
  byModel?: CostRow[];
  bySession?: CostRow[];
};

type ReportPayload = {
  ok?: boolean;
  schemaVersion?: string;
  generatedAt?: string;
  coverage?: Record<string, unknown>;
  cost?: Record<string, CostWindowLine>;
  cache?: Record<string, CacheLine | unknown[]> & { drops?: unknown[] };
  windows?: WindowLine[];
  signals?: SignalLine[];
};

const count = (value: number | null | undefined): string =>
  value === null || value === undefined ? "—" : value.toLocaleString("en-US");
const usd = (value: number | null | undefined): string =>
  value === null || value === undefined ? "—" : `$${Math.abs(value) >= 1 ? value.toFixed(2) : value.toFixed(4)}`;
const rate = (value: number | null | undefined): string =>
  value === null || value === undefined ? "—" : `${(value * 100).toFixed(1)}%`;
const percent = (value: number | null | undefined): string =>
  value === null || value === undefined ? "—" : `${value.toFixed(1)}%`;

const describeSignal = (signal: SignalLine): string => {
  if (signal.kind === "cost-spike") {
    return `session ${signal.session ?? "—"} ${signal.ratio === undefined ? "—" : `${signal.ratio.toFixed(1)}x`} the median cost per 1k tokens`;
  }
  if (signal.kind === "cache-drop") {
    return `bucket ${signal.bucket ?? "—"} ${signal.pointsBelow === undefined ? "—" : `${(signal.pointsBelow * 100).toFixed(1)} points`} below baseline`;
  }
  if (signal.kind === "window-burn") {
    return `${signal.provider ?? "—"} ${signal.window ?? "window"} at ${percent(signal.usedPercent)} used, resets ${signal.resetsAt ?? "—"}`;
  }
  return "";
};

export async function runUsageReport(a: Args, options: UsageReportOptions = {}): Promise<number> {
  const log = options.log ?? console.log;
  const requested = one(a, "since") ?? "24h";
  if (!(requested in SINCE)) {
    throw new Refusal(`usage: --since must be one of ${Object.keys(SINCE).join(", ")}, got ${requested}`);
  }
  const since = requested as SinceArg;
  const windowKey = SINCE[since];
  const provider = one(a, "provider");
  const base = (one(a, "url") ?? process.env["DORI_CONSOLE_URL"] ?? DEFAULT_CONSOLE_URL).replace(/\/+$/, "");
  const endpoint = `${base}/api/report`;

  let response: { ok: boolean; status: number; json(): Promise<unknown> };
  try {
    response = await (options.fetchImpl ?? fetch)(endpoint, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Refusal(
      `usage: cannot reach the console server at ${endpoint} (${message}); start it with: bun console-v4/serve.ts`,
    );
  }
  if (!response.ok) {
    throw new Refusal(`usage: ${endpoint} answered HTTP ${response.status}; expected ${USAGE_REPORT_SCHEMA}`);
  }
  let payload: ReportPayload;
  try {
    payload = (await response.json()) as ReportPayload;
  } catch {
    throw new Refusal(`usage: ${endpoint} did not answer JSON`);
  }
  if (payload.ok !== true || payload.schemaVersion !== USAGE_REPORT_SCHEMA) {
    throw new Refusal(
      `usage: ${endpoint} did not answer a ${USAGE_REPORT_SCHEMA} payload (schemaVersion ${JSON.stringify(payload.schemaVersion ?? null)})`,
    );
  }

  const cost = payload.cost?.[windowKey];
  if (cost === undefined) throw new Refusal(`usage: the ${USAGE_REPORT_SCHEMA} payload has no cost.${windowKey}`);

  const providerRows = Array.isArray(cost.byProvider) ? cost.byProvider : [];
  const providerRow = provider === undefined ? undefined : providerRows.find((row) => row.provider === provider);
  if (provider !== undefined && providerRow === undefined) {
    const known = providerRows
      .map((row) => row.provider)
      .filter(Boolean)
      .join(", ");
    throw new Refusal(`usage: no provider ${provider} in the ${since} window (recorded: ${known || "none"})`);
  }
  const matchesProvider = (row: CostRow): boolean =>
    provider === undefined ||
    row.provider === provider ||
    (Array.isArray(row.providers) && row.providers.includes(provider));
  const byProvider = provider === undefined ? providerRows : providerRows.filter(matchesProvider);
  const byModel = (Array.isArray(cost.byModel) ? cost.byModel : []).filter(matchesProvider);
  const bySession = (Array.isArray(cost.bySession) ? cost.bySession : []).filter(matchesProvider);
  const totals = provider === undefined ? cost.totals : providerRow;

  const cacheLine = payload.cache?.[windowKey];
  const cacheValue = Array.isArray(cacheLine) ? undefined : cacheLine;
  const cache =
    cacheValue && provider !== undefined
      ? (Array.isArray(cacheValue.byProvider) ? cacheValue.byProvider : []).find((row) => row.provider === provider)
      : cacheValue;
  const windows = (Array.isArray(payload.windows) ? payload.windows : []).filter(
    (row) => provider === undefined || row.provider === provider,
  );
  const signals = (Array.isArray(payload.signals) ? payload.signals : []).filter(
    (row) =>
      provider === undefined ||
      row.provider === provider ||
      (Array.isArray(row.providers) && row.providers.includes(provider)),
  );
  const drops = Array.isArray(payload.cache?.drops) ? payload.cache.drops : [];

  const view = {
    schemaVersion: payload.schemaVersion,
    generatedAt: payload.generatedAt ?? null,
    since,
    provider: provider ?? null,
    coverage: payload.coverage ?? null,
    cost: {
      window: cost.window ?? windowKey,
      from: cost.from ?? null,
      to: cost.to ?? null,
      totals: totals ?? null,
      byProvider,
      byModel,
      bySession,
    },
    cache: cache ?? null,
    cacheDrops: drops,
    windows,
    signals,
  };

  if (a.flags.has("json")) {
    log(JSON.stringify(view, null, 2));
    return 0;
  }

  const lines: string[] = [];
  lines.push(`usage-report/1 · ${since} · generated ${view.generatedAt ?? "—"}`);
  lines.push(
    `cost ${usd(totals?.usd)} · ${count(totals?.tokens)} tokens · ${count(totals?.records)} records · ${count(totals?.costUnknownRecords ?? 0)} without cost`,
  );
  for (const row of byModel.slice(0, 8)) {
    const model = row.model ?? "—";
    const providerName = row.provider ?? "—";
    lines.push(
      `  ${providerName}/${model} ${usd(row.usd)} · ${count(row.tokens)} tokens · ${count(row.records)} calls`,
    );
  }
  if (cache) {
    lines.push(
      `cache hit ${rate(cache.hitRate)} · input ${count(cache.inputTokens)} · read ${count(cache.cacheReadTokens)} · write ${count(cache.cacheWriteTokens)}${cache.reason ? ` · ${cache.reason}` : ""}`,
    );
  } else {
    lines.push(`cache — no metrics for ${provider ?? "this window"}`);
  }
  lines.push(`cache drops ${drops.length} (hourly, last 24h, all providers)`);
  if (!windows.length) lines.push("windows none recorded");
  for (const row of windows) {
    lines.push(
      `  ${row.provider ?? "—"}${row.account ? `/${row.account}` : ""} ${row.label ?? "window"} ${percent(row.usedPercent)} used · ${row.used ?? "—"}/${row.cap ?? "—"} · resets ${row.resetsAt ?? "—"} · burn ${row.burn?.status ?? "—"}${row.reason ? ` · ${row.reason}` : ""}`,
    );
  }
  lines.push(`signals ${signals.length}`);
  for (const signal of signals.slice(0, 12)) {
    lines.push(`  ${signal.severity ?? "warn"} ${signal.kind ?? "signal"} ${describeSignal(signal)}`.trimEnd());
  }
  for (const line of lines) log(line);
  return 0;
}

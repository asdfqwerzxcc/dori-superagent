import { one, type Args } from "./cli-args.ts";
import {
  count,
  describeSignal,
  percent,
  rate,
  unknown,
  usd,
  type CostRow,
  type ReportPayload,
} from "./cli-usage-format.ts";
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

  const providerRows = Array.isArray(cost.byProvider) ? cost.byProvider : null;
  const providerRow =
    provider === undefined ? undefined : (providerRows ?? []).find((row) => row.provider === provider);
  if (provider !== undefined && providerRow === undefined) {
    const known = (providerRows ?? [])
      .map((row) => row.provider)
      .filter(Boolean)
      .join(", ");
    throw new Refusal(`usage: no provider ${provider} in the ${since} window (recorded: ${known || "none"})`);
  }
  const matchesProvider = (row: CostRow): boolean =>
    provider === undefined ||
    row.provider === provider ||
    (Array.isArray(row.providers) && row.providers.includes(provider));
  const byProvider = providerRows === null ? null : providerRows.filter(matchesProvider);
  const byModel = Array.isArray(cost.byModel) ? cost.byModel.filter(matchesProvider) : null;
  const bySession = Array.isArray(cost.bySession) ? cost.bySession.filter(matchesProvider) : null;
  const totals = provider === undefined ? cost.totals : providerRow;

  const cacheLine = payload.cache?.[windowKey];
  const cacheValue = Array.isArray(cacheLine) ? undefined : cacheLine;
  const cache =
    cacheValue && provider !== undefined
      ? (Array.isArray(cacheValue.byProvider) ? cacheValue.byProvider : []).find((row) => row.provider === provider)
      : cacheValue;
  const windowsPayload = Array.isArray(payload.windows) ? payload.windows : null;
  const windows =
    windowsPayload === null
      ? null
      : windowsPayload.filter((row) => provider === undefined || row.provider === provider);
  const signalsPayload = Array.isArray(payload.signals) ? payload.signals : null;
  const signals =
    signalsPayload === null
      ? null
      : signalsPayload.filter(
          (row) =>
            provider === undefined ||
            row.provider === provider ||
            (Array.isArray(row.providers) && row.providers.includes(provider)),
        );
  const drops = Array.isArray(payload.cache?.drops) ? payload.cache.drops : null;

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
  const records = totals?.records;
  const noRecords = records === 0;
  const where = provider === undefined ? "" : ` · ${provider}`;
  lines.push(
    `usage-report/1 · ${since}${where} · generated ${view.generatedAt ?? unknown("generatedAt not recorded")}`,
  );
  const costText = noRecords
    ? unknown("no records in this window")
    : usd(totals?.usd, totals?.reason ?? "cost not recorded");
  const tokensText = noRecords ? unknown("no records in this window") : count(totals?.tokens, "tokens not recorded");
  const withoutCost =
    noRecords || totals === undefined
      ? unknown(noRecords ? "no records in this window" : "cost totals not recorded")
      : count(totals.costUnknownRecords, "unknown-cost count not recorded");
  lines.push(
    `cost ${costText} · ${tokensText} tokens · ${count(records, "records not recorded")} records · ${withoutCost} without cost`,
  );
  if (byModel === null) lines.push(`models ${unknown("payload has no cost.byModel[]")}`);
  for (const row of (byModel ?? []).slice(0, 8)) {
    const model = row.model ?? unknown("model not recorded");
    const providerName = row.provider ?? unknown("provider not recorded");
    lines.push(
      `  ${providerName}/${model} ${usd(row.usd, row.reason ?? "cost not recorded")} · ${count(row.tokens, "tokens not recorded")} tokens · ${count(row.records, "records not recorded")} calls`,
    );
  }
  if (cacheValue === undefined || cache === undefined) {
    lines.push(
      `cache ${unknown(provider === undefined ? "payload has no cache metrics for this window" : `no cache metrics for ${provider}`)}`,
    );
  } else if (cache.hitRate === null || cache.hitRate === undefined) {
    lines.push(`cache ${unknown(cache.reason ?? "hit rate not recorded")}`);
  } else {
    lines.push(
      `cache hit ${rate(cache.hitRate, "hit rate not recorded")} · input ${count(cache.inputTokens, "input tokens not recorded")} · read ${count(cache.cacheReadTokens, "cache-read tokens not recorded")} · write ${count(cache.cacheWriteTokens, "cache-write tokens not recorded")}`,
    );
  }
  const dropsText =
    drops === null
      ? unknown("payload has no cache.drops[]")
      : drops.length > 0
        ? String(drops.length)
        : cache?.hitRate === null || cache?.hitRate === undefined
          ? unknown(cache?.reason ?? "no cache baseline to compare")
          : "0";
  lines.push(`cache drops ${dropsText} · hourly, last 24h, all providers`);
  if (windows === null) {
    lines.push(`windows ${unknown("payload has no windows[]")}`);
  } else if (windows.length === 0) {
    lines.push(
      provider === undefined
        ? `windows ${unknown(payload.sources?.windows?.reason ?? "no subscription windows recorded")}`
        : `windows 0 (none recorded for ${provider})`,
    );
  } else {
    lines.push(`windows ${windows.length}`);
    for (const row of windows) {
      const percentText = percent(row.usedPercent, row.burn?.reason ?? "window percent not recorded");
      const usedCapText =
        row.used !== null && row.used !== undefined && row.cap !== null && row.cap !== undefined
          ? `${row.used}/${row.cap}`
          : unknown(row.reason ?? "used and cap not recorded by the source");
      const resetText = row.resetsAt ?? unknown("reset not recorded");
      const burnText = row.burn?.status ?? unknown("burn not evaluated");
      lines.push(
        `  ${row.provider ?? unknown("provider not recorded")}${row.account ? `/${row.account}` : ""} ${row.label ?? "window"} ${percentText} used · ${usedCapText} · resets ${resetText} · burn ${burnText}`,
      );
    }
  }
  const signalsText =
    signals === null
      ? unknown("payload has no signals[]")
      : signals.length > 0
        ? String(signals.length)
        : noRecords
          ? unknown("no records in this window")
          : "0";
  lines.push(`signals ${signalsText}`);
  for (const signal of (signals ?? []).slice(0, 12)) {
    lines.push(`  ${signal.severity ?? "warn"} ${signal.kind ?? "signal"} ${describeSignal(signal)}`.trimEnd());
  }
  for (const line of lines) log(line);
  return 0;
}

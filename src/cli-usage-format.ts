export type CostRow = {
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

export type CacheLine = {
  provider?: string;
  hitRate?: number | null;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheableTokens?: number;
  reason?: string | null;
  byProvider?: CacheLine[];
};

export type WindowLine = {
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

export type SignalLine = {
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

export type CostWindowLine = {
  window?: string;
  from?: string;
  to?: string;
  totals?: CostRow & { sessions?: number };
  byProvider?: CostRow[];
  byModel?: CostRow[];
  bySession?: CostRow[];
};

export type ReportPayload = {
  ok?: boolean;
  schemaVersion?: string;
  generatedAt?: string;
  coverage?: Record<string, unknown>;
  cost?: Record<string, CostWindowLine>;
  cache?: Record<string, CacheLine | unknown[]> & { drops?: unknown[] };
  windows?: WindowLine[];
  signals?: SignalLine[];
  sources?: { windows?: { reason?: string | null } };
};

export const unknown = (reason: string | null | undefined): string => (reason ? `unknown (${reason})` : "unknown");
export const count = (value: number | null | undefined, reason: string): string =>
  value === null || value === undefined ? unknown(reason) : value.toLocaleString("en-US");
export const usd = (value: number | null | undefined, reason: string): string =>
  value === null || value === undefined
    ? unknown(reason)
    : `$${Math.abs(value) >= 1 ? value.toFixed(2) : value.toFixed(4)}`;
export const rate = (value: number | null | undefined, reason: string): string =>
  value === null || value === undefined ? unknown(reason) : `${(value * 100).toFixed(1)}%`;
export const percent = (value: number | null | undefined, reason: string): string =>
  value === null || value === undefined ? unknown(reason) : `${value.toFixed(1)}%`;

export const describeSignal = (signal: SignalLine): string => {
  if (signal.kind === "cost-spike") {
    return `session ${signal.session ?? unknown("session not recorded")} ${signal.ratio === undefined ? unknown("ratio not recorded") : `${signal.ratio.toFixed(1)}x`} the median cost per 1k tokens`;
  }
  if (signal.kind === "cache-drop") {
    return `bucket ${signal.bucket ?? unknown("bucket not recorded")} ${signal.pointsBelow === undefined ? unknown("drop not recorded") : `${(signal.pointsBelow * 100).toFixed(1)} points`} below baseline`;
  }
  if (signal.kind === "window-burn") {
    return `${signal.provider ?? unknown("provider not recorded")} ${signal.window ?? "window"} at ${percent(signal.usedPercent, "used percent not recorded")} used, resets ${signal.resetsAt ?? unknown("reset not recorded")}`;
  }
  return "";
};

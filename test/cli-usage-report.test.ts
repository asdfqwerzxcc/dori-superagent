import { expect, test } from "bun:test";
import { parse } from "../src/cli-args.ts";
import { USAGE_REPORT_SCHEMA, runUsageReport, type UsageFetch } from "../src/cli-usage-report.ts";

const providerRow = (provider: string, usd: number | null, tokens: number, unknown: number) => ({
  provider,
  usd,
  tokens,
  records: 2,
  costKnownRecords: unknown === 0 ? 2 : 1,
  costUnknownRecords: unknown,
  reason: usd === null ? "cost not recorded by the provider" : null,
});

const costWindow = (window: string) => ({
  window,
  from: "2026-12-05T15:00:00.000Z",
  to: "2026-12-12T12:00:00.000Z",
  totals: { usd: 1.5, tokens: 1000, records: 4, sessions: 2, costKnownRecords: 3, costUnknownRecords: 1, reason: null },
  byProvider: [providerRow("opencode-go", 1.5, 900, 0), providerRow("commandcode", null, 100, 1)],
  byModel: [
    {
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      usd: 1.5,
      tokens: 900,
      records: 2,
      costKnownRecords: 2,
      costUnknownRecords: 0,
      reason: null,
    },
    {
      provider: "commandcode",
      model: "deepseek/deepseek-v4.1-flash",
      usd: null,
      tokens: 100,
      records: 2,
      costKnownRecords: 1,
      costUnknownRecords: 1,
      reason: null,
    },
  ],
  bySession: [
    {
      session: "s1",
      project: "p",
      providers: ["opencode-go"],
      usd: 1.5,
      tokens: 900,
      records: 2,
      costKnownRecords: 2,
      costUnknownRecords: 0,
      reason: null,
    },
    {
      session: "s2",
      project: "p",
      providers: ["commandcode"],
      usd: null,
      tokens: 100,
      records: 2,
      costKnownRecords: 1,
      costUnknownRecords: 1,
      reason: null,
    },
  ],
});

const cacheLine = (hitRate: number | null) => ({
  hitRate,
  inputTokens: 500,
  cacheReadTokens: 500,
  cacheWriteTokens: 0,
  cacheableTokens: 1000,
  reason: hitRate === null ? "no input or cache-read tokens in this window" : null,
  byProvider: [{ provider: "opencode-go", ...cacheLineBase(hitRate) }],
});
const cacheLineBase = (hitRate: number | null) => ({
  hitRate,
  inputTokens: 400,
  cacheReadTokens: 600,
  cacheWriteTokens: 0,
  cacheableTokens: 1000,
  reason: hitRate === null ? "no input or cache-read tokens in this window" : null,
});

const payload = () => ({
  ok: true,
  schemaVersion: USAGE_REPORT_SCHEMA,
  generatedAt: "2026-12-12T12:00:00.000Z",
  coverage: { from: "2026-11-29T15:00:00.000Z", to: "2026-12-12T12:00:00.000Z", sessions: 2, records: 4 },
  cost: { week: costWindow("week"), recent24h: costWindow("recent24h") },
  cache: { week: cacheLine(0.5), recent24h: cacheLine(0.5), drops: [] },
  windows: [
    {
      provider: "opencode-go",
      account: "",
      label: "5h",
      usedPercent: 10,
      used: null,
      cap: null,
      resetsAt: "2026-12-12T13:00:00.000Z",
      reason: "used and cap not recorded by the source",
      burn: { status: "ok", elapsedPercent: 20 },
    },
    {
      provider: "commandcode",
      account: "default",
      label: "weekly",
      usedPercent: 90,
      used: 31.5,
      cap: 35,
      resetsAt: "2026-12-13T00:00:00.000Z",
      reason: null,
      burn: { status: "ahead", elapsedPercent: 40 },
    },
  ],
  signals: [
    {
      kind: "window-burn",
      severity: "warn",
      provider: "commandcode",
      window: "weekly",
      usedPercent: 90,
      resetsAt: "2026-12-13T00:00:00.000Z",
    },
    { kind: "cost-spike", severity: "warn", session: "s1", providers: ["opencode-go"], ratio: 3.2 },
  ],
});

const respond =
  (body: unknown, status = 200): UsageFetch =>
  async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

const run = (args: string[], fetchImpl: UsageFetch, lines: string[]) =>
  runUsageReport(parse(args), { fetchImpl, log: (line) => lines.push(line) });

test("a down console server is a clear failure and never a snapshot fallback", async () => {
  const offline: UsageFetch = async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:7317");
  };
  const lines: string[] = [];
  await expect(
    runUsageReport(parse(["usage"]), { fetchImpl: offline, log: (line) => lines.push(line) }),
  ).rejects.toThrow("cannot reach the console server at http://127.0.0.1:7317/api/report");
  expect(lines).toEqual([]);
});

test("an HTTP error and a different schema both fail instead of printing a guess", async () => {
  await expect(runUsageReport(parse(["usage"]), { fetchImpl: respond({}, 500) })).rejects.toThrow("HTTP 500");
  await expect(
    runUsageReport(parse(["usage"]), { fetchImpl: respond({ ok: true, schemaVersion: "other/1" }) }),
  ).rejects.toThrow(USAGE_REPORT_SCHEMA);
});

test("--json --provider --since projects the chosen window without other providers", async () => {
  const lines: string[] = [];
  await run(["usage", "--json", "--provider", "opencode-go", "--since", "7d"], respond(payload()), lines);
  const view = JSON.parse(lines.join("\n"));
  expect(view.schemaVersion).toBe(USAGE_REPORT_SCHEMA);
  expect(view.since).toBe("7d");
  expect(view.provider).toBe("opencode-go");
  expect(view.cost.byProvider.map((row: { provider: string }) => row.provider)).toEqual(["opencode-go"]);
  expect(view.cost.byModel).toHaveLength(1);
  expect(view.cost.bySession).toHaveLength(1);
  expect(view.cost.totals.usd).toBe(1.5);
  expect(view.cache.hitRate).toBe(0.5);
  expect(view.windows.every((row: { provider: string }) => row.provider === "opencode-go")).toBe(true);
  expect(view.signals).toHaveLength(1);
  expect(view.signals[0].kind).toBe("cost-spike");
});

test("an unknown provider is refused with the providers that were recorded", async () => {
  await expect(
    runUsageReport(parse(["usage", "--provider", "missing"]), { fetchImpl: respond(payload()) }),
  ).rejects.toThrow("no provider missing in the 24h window (recorded: opencode-go, commandcode)");
});

test("the human line names the window, cost, cache and the window that is ahead", async () => {
  const lines: string[] = [];
  await run(["usage"], respond(payload()), lines);
  const text = lines.join("\n");
  expect(lines[0]).toContain("usage-report/1 · 24h");
  expect(text).toContain("cost $1.50 · 1,000 tokens");
  expect(text).toContain("cache hit 50.0%");
  expect(text).toContain("commandcode/default weekly 90.0% used · 31.5/35");
  expect(text).toContain("signals 2");
});

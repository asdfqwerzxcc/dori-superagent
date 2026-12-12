import { expect, test } from "bun:test";
import { parse } from "../src/cli-args.ts";
import { USAGE_REPORT_SCHEMA, runUsageReport } from "../src/cli-usage-report.ts";

const emptyReport = () => ({
  ok: true,
  schemaVersion: USAGE_REPORT_SCHEMA,
  generatedAt: "2026-12-12T12:00:00.000Z",
  coverage: { records: 0, sessions: 0, firstRecordAt: null, reason: "no session records in the retention window" },
  cost: {
    recent24h: {
      window: "recent24h",
      from: "2026-12-11T12:00:00.000Z",
      to: "2026-12-12T12:00:00.000Z",
      totals: {
        usd: null,
        tokens: 0,
        records: 0,
        costKnownRecords: 0,
        costUnknownRecords: 0,
        reason: "cost not recorded by the provider",
        sessions: 0,
      },
      byProvider: [],
      byModel: [],
      bySession: [],
    },
  },
  cache: {
    recent24h: {
      hitRate: null,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheableTokens: 0,
      reason: "no input or cache-read tokens in this window",
      byProvider: [],
    },
    drops: [],
  },
  windows: [],
  signals: [],
  sources: { windows: { reason: "no subscription windows recorded and the opencode probe returned none" } },
});

const zeroReport = () => {
  const base = emptyReport();
  return {
    ...base,
    coverage: { records: 2, sessions: 1, firstRecordAt: "2026-12-12T11:00:00.000Z", reason: null },
    cost: {
      recent24h: {
        ...base.cost.recent24h,
        totals: {
          usd: 0,
          tokens: 0,
          records: 2,
          costKnownRecords: 2,
          costUnknownRecords: 0,
          reason: null,
          sessions: 1,
        },
        byProvider: [
          { provider: "p", usd: 0, tokens: 0, records: 2, costKnownRecords: 2, costUnknownRecords: 0, reason: null },
        ],
        byModel: [
          {
            provider: "p",
            model: "m",
            usd: 0,
            tokens: 0,
            records: 2,
            costKnownRecords: 2,
            costUnknownRecords: 0,
            reason: null,
          },
        ],
      },
    },
    cache: {
      recent24h: {
        hitRate: 0,
        inputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheableTokens: 100,
        reason: null,
        byProvider: [],
      },
      drops: [],
    },
    windows: [
      {
        provider: "p",
        account: "",
        label: "5h",
        usedPercent: 0,
        used: 0,
        cap: 10,
        resetsAt: "2026-12-12T13:00:00.000Z",
        reason: null,
        burn: { status: "ok", elapsedPercent: 10 },
      },
    ],
    sources: { windows: { reason: null } },
  };
};

const render = async (payload: unknown): Promise<string> => {
  const lines: string[] = [];
  await runUsageReport(parse(["usage"]), {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => payload }),
    log: (line) => lines.push(line),
  });
  return lines.join("\n");
};

const jsonView = async (payload: unknown) => {
  const lines: string[] = [];
  await runUsageReport(parse(["usage", "--json"]), {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => payload }),
    log: (line) => lines.push(line),
  });
  return JSON.parse(lines.join("\n"));
};

test("an empty report renders unknown with a reason, never a zero that looks measured", async () => {
  const text = await render(emptyReport());
  expect(text).toContain(
    "cost unknown (no records in this window) · unknown (no records in this window) tokens · 0 records · unknown (no records in this window) without cost",
  );
  expect(text).toContain("cache unknown (no input or cache-read tokens in this window)");
  expect(text).toContain("cache drops unknown (no input or cache-read tokens in this window)");
  expect(text).toContain("windows unknown (no subscription windows recorded and the opencode probe returned none)");
  expect(text).toContain("signals unknown (no records in this window)");
  expect(text).not.toContain("cache drops 0");
  expect(text).not.toContain("signals 0");
  expect(text).not.toContain("windows 0");
});

test("a measured zero stays a zero for cost, cache, drops, windows and signals", async () => {
  const text = await render(zeroReport());
  expect(text).toContain("cost $0.0000 · 0 tokens · 2 records · 0 without cost");
  expect(text).toContain("p/m $0.0000 · 0 tokens · 2 calls");
  expect(text).toContain("cache hit 0.0% · input 100 · read 0 · write 0");
  expect(text).toContain("cache drops 0");
  expect(text).toContain("windows 1");
  expect(text).toContain("p 5h 0.0% used · 0/10 · resets 2026-12-12T13:00:00.000Z · burn ok");
  expect(text).toContain("signals 0");
  expect(text).not.toContain("unknown");
});

test("--json keeps the payload's nulls and missing arrays instead of filling zeros", async () => {
  const empty = await jsonView(emptyReport());
  expect(empty.cost.totals.usd).toBeNull();
  expect(empty.cache.hitRate).toBeNull();
  expect(empty.cacheDrops).toEqual([]);
  expect(empty.windows).toEqual([]);
  expect(empty.signals).toEqual([]);

  const sparse: Record<string, unknown> = emptyReport();
  delete sparse["windows"];
  delete sparse["signals"];
  delete (sparse["cache"] as Record<string, unknown>)["drops"];
  const view = await jsonView(sparse);
  expect(view.windows).toBeNull();
  expect(view.signals).toBeNull();
  expect(view.cacheDrops).toBeNull();
});

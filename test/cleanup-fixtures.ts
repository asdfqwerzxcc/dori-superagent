import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Lane } from "../src/store-types.ts";
import { tempDir } from "./temp-registry.ts";

export const DAY = 86_400_000;
export const NOW = Date.UTC(2026, 11, 15, 12);
export const home = (): string => {
  const h = join(tempDir("cleanup-"), ".dori");
  mkdirSync(h, { recursive: true });
  return h;
};
export const aged = (path: string, days: number): string => {
  const when = new Date(NOW - days * DAY);
  utimesSync(path, when, when);
  return path;
};
export const dir = (parent: string, name: string, days: number): string => {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true });
  return aged(path, days);
};
export const file = (parent: string, name: string, days: number, bytes = 0): string => {
  const path = join(parent, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes));
  return aged(path, days);
};
export const lane = (key: string, status: Lane["status"], tree: Partial<Lane> = {}): Lane => ({
  key,
  sessionRef: { runtime: "herdr", id: `w1:p${key.length}` },
  paneId: `w1:p${key.length}`,
  tabId: "w1:t1",
  brief: join("/briefs", `${key}.md`),
  cwd: "/work",
  status,
  createdAt: NOW,
  lastActivityAt: NOW,
  nudges: 0,
  log: [],
  ...tree,
});
export const captured = (run: () => number): string[] => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => {
    lines.push(a.join(" "));
  };
  try {
    run();
    return lines;
  } finally {
    console.log = log;
  }
};

export const failing = (code: string): Error => Object.assign(new Error(`${code}: injected`), { code });

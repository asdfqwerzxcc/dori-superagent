import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DUTY_STARTING = "duty-starting.json";
export const DUTY_STARTING_MS = 180_000;

type DutyStartingRecord = { readonly at: number };

const pathOf = (home: string): string => join(home, "state", DUTY_STARTING);

function readRecord(home: string): DutyStartingRecord | undefined {
  try {
    const raw = JSON.parse(readFileSync(pathOf(home), "utf8")) as { at?: unknown };
    return typeof raw?.at === "number" && Number.isFinite(raw.at) ? { at: raw.at } : undefined;
  } catch {
    return undefined;
  }
}

export function dutyStarting(home: string, now: number = Date.now()): { starting: boolean } {
  const record = readRecord(home);
  if (record === undefined) return { starting: false };
  if (now - record.at > DUTY_STARTING_MS) {
    try {
      rmSync(pathOf(home), { force: true });
    } catch {
      // An old marker is ignored even when it cannot be removed.
    }
    return { starting: false };
  }
  return { starting: true };
}

export function markDutyStarting(home: string, now: number = Date.now()): void {
  try {
    mkdirSync(dirname(pathOf(home)), { recursive: true });
    writeFileSync(pathOf(home), JSON.stringify({ at: now }));
  } catch {
    // A marker that cannot be written must not stop the duty session itself.
  }
}

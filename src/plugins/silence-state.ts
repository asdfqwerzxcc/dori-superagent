import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeJson } from "../json-file.ts";

export type RungMark = { readonly messageId: string; readonly rung: number; readonly held?: true };
export type SilenceState = Record<string, RungMark>;

export const silenceStatePath = (home: string): string => join(home, "state", "silence-check.json");

/** Throws on an unreadable file so the tick can log it and skip, instead of silently repeating an alert. */
export function readSilenceState(home: string): SilenceState {
  const raw = readJson<unknown>(silenceStatePath(home));
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const state: SilenceState = {};
  for (const [channel, value] of Object.entries(raw as Record<string, unknown>)) {
    const mark = value as { messageId?: unknown; rung?: unknown; held?: unknown };
    if (typeof mark.messageId === "string" && Number.isInteger(mark.rung) && (mark.rung as number) > 0)
      state[channel] = {
        messageId: mark.messageId,
        rung: mark.rung as number,
        ...(mark.held === true ? { held: true as const } : {}),
      };
  }
  return state;
}

export function writeSilenceState(home: string, state: SilenceState): void {
  mkdirSync(join(home, "state"), { recursive: true });
  writeJson(silenceStatePath(home), state);
}

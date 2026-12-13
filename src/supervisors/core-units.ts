import { join } from "node:path";
import { loopArgs, type LoopCaps } from "../loop-caps.ts";

/**
 * The always-on core units, in supervisor start order. The supervisor's specs and the restart/up expectations both read
 * this list, so a core-unit rename cannot leave the restart waiting for a stale name.
 */
export const CORE_UNITS = ["discord-gateway", "duty", "loop"] as const;

export type CoreName = (typeof CORE_UNITS)[number];

/** One core unit's launch: the entry to run, its args, and the log file its output goes to. */
export type Unit = {
  readonly name: CoreName;
  readonly entry: (home: string, cli: string) => string;
  readonly args: readonly string[];
  readonly log: "gateway" | "loops";
};

/** The core units a supervisor runs, built from this checkout's CLI and the home's loop caps. */
export const unitSpecs = (cli: string, loopCaps: LoopCaps): readonly Unit[] => [
  { name: "discord-gateway", entry: (h) => join(h, "bin", "discord-gateway.ts"), args: [], log: "gateway" },
  { name: "duty", entry: () => cli, args: ["duty", "--interval", "60"], log: "loops" },
  { name: "loop", entry: () => cli, args: loopArgs(loopCaps, ["loop"]), log: "loops" },
];

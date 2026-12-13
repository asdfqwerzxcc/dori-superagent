import type { ProcNode } from "../src/process-tree.ts";
import { World } from "./fake.ts";

export const NOW = 10_000_000;
export const OLD = NOW - 30 * 60_000;

export const node = (pid: number, exe: string, parent?: number): ProcNode =>
  parent === undefined ? { pid, exe } : { pid, parent, exe };

/** An hc world with one childless, old shell under an hc core and the OS facts a sweep reads, all recorded. */
export const ghostWorld = () => {
  const w = new World();
  w.clock = NOW;
  const d = w.deps({ runtime: "hc" });
  const killed: number[] = [];
  w.ghost = {
    tree: async () => [node(5000, "C:/herdr-core/hc.exe"), node(5001, "powershell.exe", 5000)],
    startedAt: (pid) => ({ 5000: OLD, 5001: OLD })[pid] ?? null,
    alive: (pid) => !killed.includes(pid),
    kill: (pid) => {
      killed.push(pid);
      return true;
    },
  };
  return { w, d, killed };
};

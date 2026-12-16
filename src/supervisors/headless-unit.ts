import { spawn } from "node:child_process";
import type { Unit } from "./core-units.ts";

export type HeadlessUnitOptions = {
  readonly home: string;
  readonly cli: string;
  readonly spec: Unit;
  readonly logStream: { write(chunk: Buffer): unknown };
  readonly startedAt: (pid: number) => number;
  readonly onStart: (pid: number) => void;
  readonly onExit: () => void;
  readonly log: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly restartMs?: number;
};

export async function runHeadlessUnit(o: HeadlessUnitOptions): Promise<never> {
  const restart = o.restartMs ?? 5_000;
  for (;;) {
    const child = spawn(process.execPath, [o.spec.entry(o.home, o.cli), ...o.spec.args], {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: o.home,
      windowsHide: true,
      env: { ...process.env, DORI_HOME: o.home, DORI_VERIFY_PROMPT: "1" },
    });
    if (child.pid !== undefined) o.onStart(child.pid);
    const emit = (chunk: Buffer) => o.logStream.write(chunk);
    child.stdout?.on("data", emit);
    child.stderr?.on("data", emit);
    const code = await new Promise<number | null>((resolve) => {
      child.on("exit", (c) => resolve(c));
      child.on("error", () => resolve(null));
    });
    o.onExit();
    o.log(`SUPERVISED ${o.spec.name}_exit code=${code}`);
    await o.sleep(restart);
  }
}

import { execReview } from "../../src/review-exec.ts";
import { spawnExec, type Exec } from "../../src/runtime/exec.ts";

const signal = (process.argv[2] ?? "SIGTERM") as NodeJS.Signals;
const script =
  'const c = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"], ' +
  '{ stdio: ["ignore", "ignore", "ignore"], windowsHide: true }); ' +
  'console.log("CHILD=" + c.pid); setTimeout(() => {}, 60000);';

let reviewerPid: number | undefined;
let childPid: number | undefined;
let seen = "";
let announced = false;

const announce = (): void => {
  if (announced || reviewerPid === undefined || childPid === undefined) return;
  announced = true;
  process.stdout.write(`REVIEWER=${reviewerPid}\nCHILD=${childPid}\n`);
  setTimeout(() => process.emit(signal), 300);
};

const exec: Exec = (cmd, argv, options) =>
  spawnExec(cmd, argv, {
    ...options,
    onSpawn: (p) => {
      reviewerPid = p.pid;
      options?.onSpawn?.(p);
      announce();
    },
  });

void execReview(
  exec,
  process.execPath,
  ["-e", script],
  {
    group: true,
    onStdout: (chunk) => {
      seen += chunk;
      const match = /CHILD=(\d+)/.exec(seen)?.[1];
      if (match !== undefined) {
        childPid = Number(match);
        announce();
      }
    },
  },
  { timeoutMs: 60_000, label: "signal test", onProgress: () => {} },
);

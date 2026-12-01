import { type Args, one } from "./cli-args.ts";
import type { Deps } from "./harness.ts";
import { isExecFailure } from "./link-exec.ts";
import { execOnDevice, newRequestId } from "./link-exec-client.ts";
import { Refusal } from "./refusal.ts";

const write = (stream: NodeJS.WriteStream, text: string): void => {
  if (text === "") return;
  stream.write(text);
  if (!text.endsWith("\n")) stream.write("\n");
};

export const runExec = async (d: Deps, a: Args): Promise<number> => {
  const name = a.pos[1];
  const command = a.pos[2];
  if (name === undefined || command === undefined)
    throw new Refusal("dori exec <device> [--cwd DIR] -- <command> [args...]");
  const cwd = one(a, "cwd");
  const answer = await execOnDevice(d.store.root, name, {
    id: newRequestId(),
    command,
    argv: a.pos.slice(3),
    ...(cwd === undefined ? {} : { cwd }),
  });
  if (isExecFailure(answer)) {
    console.error(answer.error);
    return 1;
  }
  write(process.stdout, answer.stdout);
  write(process.stderr, answer.stderr);
  return answer.exitCode;
};

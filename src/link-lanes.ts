import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ACTIVE_LANE = new Set(["working", "waiting", "ready"]);

export const countLiveLanes = (home: string): number => {
  const dir = join(home, "lanes");
  if (!existsSync(dir)) return 0;
  let live = 0;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    try {
      const lane = JSON.parse(readFileSync(join(dir, file), "utf8")) as { status?: unknown };
      if (ACTIVE_LANE.has(String(lane.status))) live += 1;
    } catch {
      // A half-written lane file is not a session.
    }
  }
  return live;
};

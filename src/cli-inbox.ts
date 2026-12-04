import { need, one, USAGE, type Args } from "./cli-args.ts";
import type { Deps } from "./harness.ts";
import { dropQueued, inboxList, releaseHeld } from "./inbox-held.ts";
import { Refusal } from "./refusal.ts";

export async function runInbox(d: Deps, a: Args, x: string | undefined): Promise<number> {
  const target = need(a.pos[2], "target");
  if (x === "list") {
    const { paneId, entries } = inboxList(d, target);
    if (entries.length === 0) console.log(`EMPTY ${paneId}`);
    for (const e of entries)
      console.log(`${e.index} ${e.state} from ${e.from} queued ${new Date(e.at).toISOString()} ${e.preview}`);
    return 0;
  }
  if (x === "ack" || x === "resend") {
    const index = Number(need(a.pos[3], "entry index (see dori inbox list)"));
    const paneId = releaseHeld(d, target, index, x);
    console.log(x === "ack" ? `ACKED ${paneId} ${index}` : `RELEASED ${paneId} ${index}: the next flush delivers it`);
    return 0;
  }
  if (x === "drop") {
    const all = one(a, "all") === "true";
    if (all && a.pos[3] !== undefined) throw new Refusal("give either an entry index or --all, not both");
    const index = all ? Number.NaN : Number(need(a.pos[3], "entry index (see dori inbox list)"));
    const { paneId, dropped } = dropQueued(d, target, index, all);
    console.log(all ? `DROPPED ${paneId} ${dropped} queued entries` : `DROPPED ${paneId} ${index}`);
    return 0;
  }
  throw new Refusal(`unknown inbox command ${x}\n\n${USAGE}`);
}

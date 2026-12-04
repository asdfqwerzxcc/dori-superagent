import type { Deps } from "./harness.ts";
import { inboxList } from "./inbox-held.ts";

/**
 * A message leaves a session's inbox only once it is delivered, so anything still in the lane's inbox is a message the
 * lane has not read: READY would answer without it. Queued and typed entries arrive when the pane goes idle; a held one
 * may or may not have arrived, and only the lane knows which.
 */
export function unreadRefusal(d: Deps, key: string): string | undefined {
  const { paneId, entries } = inboxList(d, key);
  if (entries.length === 0) return undefined;
  const lines = entries.map((e) => {
    const line = `  ${e.index} ${e.state} from ${e.from} queued ${new Date(e.at).toISOString()} ${e.preview}`;
    return e.state === "held"
      ? `${line}\n    if it reached you: dori inbox ack ${paneId} ${e.index}; if not: dori inbox resend ${paneId} ${e.index}`
      : line;
  });
  return (
    `READY refused: ${entries.length} message(s) sent to lane ${key} have not been read yet:\n${lines.join("\n")}\n` +
    "End this turn so they are delivered (they arrive when your pane is idle), act on them, then send READY again."
  );
}

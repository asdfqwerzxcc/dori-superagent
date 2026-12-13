// The result a remote lane leaves for the hub: it writes <its home>/dori-reports/<key>.md, because no `dori` CLI is on
// that machine, and the duty pass pulls that one file over hc into the lane record and removes it there. The header is
// machine-read, the body is the lane's own words, and a digest on the record stops the same report from being recorded
// twice.

import { createHash } from "node:crypto";
import type { DutyEvent } from "./duty.ts";
import { DeliveryUncertain, failureDetail } from "./delivery.ts";
import type { Deps } from "./harness.ts";
import { tellLead } from "./inbox.ts";
import { ready, report } from "./lane-report.ts";
import { deleteRemoteReportFiles, readRemoteFile, removeRemoteFile } from "./remote-fs.ts";
import { Refusal } from "./refusal.ts";

/** Where a remote lane writes its report, under its own home on its own machine. */
export const REPORTS_DIR = "dori-reports";

export type RemoteReport =
  | { readonly kind: "ready"; readonly text: string; readonly evidence: readonly string[] }
  | { readonly kind: "waiting"; readonly text: string }
  | { readonly kind: "report"; readonly text: string }
  | { readonly kind: "invalid"; readonly why: string };

const STATUS = /^status:\s*(ready|waiting|report)\s*$/i;
const EVIDENCE = /^evidence:\s*(\S.*)$/i;

/** `<home>/dori-reports/<key>.md`: forward slashes read on every shell the two machines may run. */
export const remoteReportPath = (home: string, key: string): string =>
  `${home.replace(/[\\/]+$/, "")}/${REPORTS_DIR}/${key}.md`;

/**
 * The file: `status: ready|waiting|report`, then one `evidence:` line per link, then a blank line and the body. Everything
 * above the blank line is header; the body is kept as written, so a READY answer keeps its paragraphs.
 */
export function parseRemoteReport(raw: string): RemoteReport {
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim() !== "");
  const status = first < 0 ? null : STATUS.exec(lines[first]!.trim());
  if (status === null)
    return {
      kind: "invalid",
      why: `first line must be "status: ready", "status: waiting" or "status: report", got ${JSON.stringify(lines[first] ?? "")}`,
    };
  const kind = status[1]!.toLowerCase();
  const evidence: string[] = [];
  let at = first + 1;
  for (; at < lines.length; at++) {
    const line = lines[at]!.trim();
    if (line === "") break;
    const link = EVIDENCE.exec(line);
    if (link !== null) evidence.push(link[1]!.trim());
  }
  const text = lines.slice(at).join("\n").trim();
  if (kind === "ready") {
    if (evidence.length === 0) return { kind: "invalid", why: "status: ready needs at least one evidence: line" };
    if (text === "") return { kind: "invalid", why: "status: ready needs the final answer below the evidence lines" };
    return { kind: "ready", text, evidence };
  }
  if (text === "") return { kind: "invalid", why: `status: ${kind} needs a body` };
  return kind === "waiting" ? { kind: "waiting", text } : { kind: "report", text };
}

const digestOf = (raw: string): string => createHash("sha256").update(raw).digest("hex").slice(0, 16);

const markSeen = (d: Deps, key: string, digest: string, line?: string): void => {
  const lane = d.store.lane(key);
  if (lane === undefined) return;
  lane.remoteReport = { digest, at: d.now() };
  if (line !== undefined) lane.log.push({ at: d.now(), kind: "report", text: line });
  d.store.saveLane(lane);
};

/**
 * Best effort: the lane's report file on its machine, once recorded. `undefined` means gone; otherwise the one log line
 * why it stayed, which the caller never turns into a refusal. A rewritten file is left for the next pass.
 */
export async function removeRemoteReport(
  d: Deps,
  machine: string,
  key: string,
  digest: string,
): Promise<string | undefined> {
  try {
    const home = await d.runtimes.runtime("hc").remoteHome?.(machine);
    if (home === undefined) return `remote report file not removed: no home on ${machine}`;
    const removal = await removeRemoteFile(d, machine, remoteReportPath(home, key), digest);
    if (removal.kind === "removed" || removal.kind === "absent") return undefined;
    if (removal.kind === "changed") return "remote report file changed after it was recorded; left for the next pass";
    return `remote report file not removed: ${removal.why}`;
  } catch (e) {
    return `remote report file not removed: ${failureDetail(e)}`;
  }
}

/** At close the lane can no longer write: the report and a staged copy are both deleted, best effort, one log line. */
export async function clearRemoteReport(d: Deps, machine: string, key: string): Promise<string | undefined> {
  try {
    const home = await d.runtimes.runtime("hc").remoteHome?.(machine);
    if (home === undefined) return `remote report file not removed: no home on ${machine}`;
    return (await deleteRemoteReportFiles(d, machine, remoteReportPath(home, key)))
      ? undefined
      : "remote report file not removed: the file is still there";
  } catch (e) {
    return `remote report file not removed: ${failureDetail(e)}`;
  }
}

/**
 * Pulls every remote lane's report file and records it through the same `ready`/`report` the hub CLI uses, so the lead
 * inbox gets its `[READY <key>]` line and the lane record keeps the final answer; the recorded file is then removed on
 * its machine. A file that cannot be read is no report; a report the record refuses (messages the lane has not read) is
 * left in place and retried next pass.
 */
export async function collectRemoteReports(d: Deps, events: DutyEvent[]): Promise<void> {
  for (const listed of d.store.lanes()) {
    if (listed.machine === undefined || listed.migration === true) continue;
    // A READY lane's file is still watched: a lane that fixed its answer after its first READY rewrites the same file.
    if (listed.status !== "working" && listed.status !== "waiting" && listed.status !== "ready") continue;
    try {
      const home = await d.runtimes.runtime("hc").remoteHome?.(listed.machine);
      if (home === undefined) continue;
      const path = remoteReportPath(home, listed.key);
      const raw = await readRemoteFile(d, listed.machine, path, `${path}.consumed`);
      if (raw === undefined) continue;
      const digest = digestOf(raw);
      if (listed.remoteReport?.digest === digest) {
        // Already recorded: a restored or duplicated copy still gets the safe removal, one line when it cannot happen.
        const kept = await removeRemoteReport(d, listed.machine, listed.key, digest);
        if (kept !== undefined) {
          markSeen(d, listed.key, digest, kept);
          events.push({ lane: listed.key, action: "remote-report-kept", detail: kept });
        }
        continue;
      }
      const parsed = parseRemoteReport(raw);
      if (parsed.kind === "invalid") {
        markSeen(d, listed.key, digest, `remote report ignored: ${parsed.why}`);
        await tellLead(d, `[REMOTE ${listed.key}] report file ignored: ${parsed.why}`, "duty").catch(() => undefined);
        events.push({ lane: listed.key, action: "remote-report-invalid", detail: parsed.why });
        continue;
      }
      try {
        if (parsed.kind === "ready") await ready(d, listed.key, parsed.text, parsed.evidence);
        else await report(d, listed.key, parsed.text, parsed.kind === "waiting" ? "waiting" : undefined);
      } catch (e) {
        // A delivery that may have landed is recorded on the queued message; the record itself was written first.
        if (!(e instanceof DeliveryUncertain)) throw e;
      }
      markSeen(d, listed.key, digest);
      // The file's only job is the record just written: only that version is removed, and one log line says why when it stays.
      const kept = await removeRemoteReport(d, listed.machine, listed.key, digest);
      if (kept !== undefined) {
        markSeen(d, listed.key, digest, kept);
        events.push({ lane: listed.key, action: "remote-report-kept", detail: kept });
      }
      events.push({ lane: listed.key, action: `remote-${parsed.kind}` });
    } catch (e) {
      // One unreachable machine or one unreadable lane must not stop the pass for the others, and is retried next time.
      events.push({
        lane: listed.key,
        action: e instanceof Refusal ? "remote-report-refused" : "remote-report-failed",
        detail: failureDetail(e),
      });
    }
  }
}

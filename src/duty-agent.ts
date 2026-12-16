import { refText } from "./refs.ts";
import { resolveLeadSession } from "./lead-session.ts";
import { quoteArg } from "./lead-swap-target.ts";
import { dutyStarting, markDutyStarting } from "./duty-starting.ts";
import { readJson, writeJson } from "./json-file.ts";
import { join } from "node:path";
import { openSession, type SessionRef } from "./runtime/types.ts";
import { groupId } from "./runtime/group.ts";
import type { Deps } from "./harness.ts";
import { supervisorHealth } from "./supervisors.ts";

export const supervisorUnitAddress = (root: string): string => {
  const supervisor = supervisorHealth(root).find((h) => h.name === "supervisor");
  const unit = supervisor?.units.find((u) => u.name === "duty");
  if (unit !== undefined)
    return `pane=${unit.pane ?? "?"} pid=${unit.pid}${unit.alive ? "" : "(dead)"} supervisor=${supervisor?.pid ?? "?"}`;
  return supervisor?.pid === undefined
    ? "unit=duty(unregistered)"
    : `unit=duty(unregistered) supervisor=${supervisor.pid}`;
};

export const dutyKickoff = (lead: SessionRef, session: string | undefined, root: string): string =>
  [
    `lead=${refText(lead)}`,
    ...(session === undefined ? [] : [`lead-session=${session}`]),
    `duty 루프는 이미 supervisor 유닛(${supervisorUnitAddress(root)})에서 돈다. 새 \`cli.ts duty\`를 띄우지 마라.`,
    "사람에게 직접 말하지 말고 리뷰어를 스폰하지 마라.",
  ].join(" ");

export const dutyCommand = (
  agent: (name: string) => string,
  lead: SessionRef,
  root: string,
  supervised: boolean,
): ((session: string | undefined) => string) =>
  supervised
    ? (session) => `${agent("duty.md")} ${quoteArg(dutyKickoff(lead, session, root), process.platform)}`
    : () => agent("duty.md");

export async function ensureDutyForUp(
  d: Deps,
  lead: SessionRef,
  cwd: string,
  agent: (name: string) => string,
  supervised: boolean,
  scan = true,
  leadSession?: string | null,
): Promise<DutyAgent> {
  const duty = await ensureDutyAgent(
    d,
    lead,
    cwd,
    dutyCommand(agent, lead, d.store.root, supervised),
    scan,
    supervised,
    leadSession,
  );
  if (duty.reused) notifyDutyLead(d, duty.ref, lead, cwd, supervised, leadSession);
  return duty;
}

export type DutyAgent = { readonly ref: SessionRef; readonly reused: boolean };

/** The scope this home's sessions live in: the ref may have lost its group in roles.json. */
export const sessionScopeGroup = (ref: SessionRef, root: string): string | undefined =>
  ref.group ?? (ref.runtime === "herdr" ? ref.id.split(":")[0] : groupId(root));

export async function ensureDutyAgent(
  d: Deps,
  lead: SessionRef,
  cwd: string,
  command: (session: string | undefined) => string,
  scan: boolean,
  supervised = false,
  leadSession?: string | null,
): Promise<DutyAgent> {
  const root = d.store.root;
  const existing = d.store.roles().duty;
  if (existing !== undefined) {
    if (dutyStarting(root).starting) return { ref: existing, reused: true };
    let stale = false;
    try {
      const probe = await d.runtimes.for(existing).probe(existing);
      // A childless shell root (liveness=exited) is a dead TUI whatever last word it kept; doubt and a starting TUI
      // are reused, so a repeated `dori up` never opens a second duty beside the first.
      stale = probe.status === "gone" || probe.liveness === "exited";
    } catch {
      stale = false;
    }
    if (!stale) return { ref: existing, reused: true };
    d.store.clearRole("duty");
  }
  const rt = d.runtimes.default;
  if (scan) {
    try {
      const group = sessionScopeGroup(lead, root);
      const listed = await rt.list(group === undefined ? undefined : { group });
      for (const info of listed) {
        if (info.name !== "duty" && info.title !== "duty") continue;
        try {
          const probe = await rt.probe(info.ref);
          if (probe.status !== "gone" && probe.liveness !== "exited") {
            d.store.setRole("duty", info.ref);
            return { ref: info.ref, reused: true };
          }
        } catch {}
      }
    } catch {}
  }
  const session =
    leadSession === null ? undefined : (leadSession ?? resolveLeadSession(root, lead, cwd, { now: d.now() }));
  const group = sessionScopeGroup(lead, root);
  const created = await openSession(
    rt,
    {
      name: "duty",
      role: "duty",
      container: "tab",
      cwd,
      env: { DORI_HOME: root },
      ...(group === undefined ? {} : { group }),
    },
    command(session),
  );
  try {
    await rt.rename?.(created, "duty");
  } catch {}
  markDutyStarting(root);
  recordDutyNotify(root, lead, session, supervised);
  d.store.setRole("duty", created);
  return { ref: created, reused: false };
}

const notifyPath = (home: string): string => join(home, "state", "duty-notify.json");
const notifyKey = (lead: SessionRef, session: string | undefined, supervised: boolean): string =>
  `${refText(lead)}|${session ?? ""}|${supervised ? "supervised" : "pane"}`;
function recordDutyNotify(home: string, lead: SessionRef, session: string | undefined, supervised: boolean): void {
  writeJson(notifyPath(home), { key: notifyKey(lead, session, supervised) });
}
function lastDutyNotify(home: string): string | undefined {
  try {
    const raw = readJson<{ key?: unknown }>(notifyPath(home));
    return typeof raw?.key === "string" ? raw.key : undefined;
  } catch {
    return undefined;
  }
}

export function notifyDutyLead(
  d: Deps,
  duty: SessionRef,
  lead: SessionRef,
  cwd: string,
  supervised: boolean,
  leadSession?: string | null,
): void {
  const session =
    leadSession === null ? undefined : (leadSession ?? resolveLeadSession(d.store.root, lead, cwd, { now: d.now() }));
  const key = notifyKey(lead, session, supervised);
  if (lastDutyNotify(d.store.root) === key) return;
  const parts = [
    `lead=${refText(lead)}`,
    ...(session === undefined ? [] : [`lead-session=${session}`]),
    ...(supervised ? ["duty 루프는 supervisor 유닛에서 계속 돈다. 새 `cli.ts duty`를 띄우지 마라."] : []),
  ];
  d.store.enqueue(duty, { at: d.now(), from: "up", text: parts.join(" ") });
  recordDutyNotify(d.store.root, lead, session, supervised);
}

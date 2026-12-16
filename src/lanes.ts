import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { briefRepoDeclaration, briefRepoHint, containsPath, laneRepoRefusal, repoHintFromBrief } from "./brief-repo.ts";
import { shq } from "./delivery.ts";
import { familyAddendum } from "./family-addendum.ts";
import { prompt, type Deps } from "./harness.ts";
import { laneCommand, type PaneShell } from "./pane-shell.ts";
import { repoHead, repoOrigin, resolveLaneRepo } from "./lane-repo.ts";
import { discardWorktree, worktreeRoot } from "./lane-worktree.ts";
import { ensureDoriOmoConfig } from "./omo-workspace.ts";
import { keptWorktree, retireLostLane, startTree } from "./lane-retire.ts";
import { tellLead } from "./inbox.ts";
import { Refusal } from "./refusal.ts";
import { refText } from "./refs.ts";
import { groupId } from "./runtime/group.ts";
import { openSession, type SessionRef } from "./runtime/types.ts";
import { KEY_RE, reservedKey, type Lane } from "./store-types.ts";
import { remoteTestTmp } from "./test-tmp.ts";
import { CEILING_VARS } from "./worker-limits.ts";

/** @public The type pruneLaneRecords returns; kept at its pre-split import path. */
export type { PruneResult } from "./lane-prune.ts";
export { pruneLaneRecords } from "./lane-prune.ts";

/** @public report and ready; kept at their pre-split import path. */
export { ready, report } from "./lane-report.ts";

/** @public The options dori done accepts; kept at its pre-split import path. */
export type { DoneOptions } from "./lane-close.ts";
export { done } from "./lane-close.ts";

/**
 * The agent's start line: a local lane keeps its POSIX form untouched, a lane on another machine is quoted for the shell
 * that machine's terminal runs (`sh` keeps the POSIX form there too).
 */
function startCommand(
  agentCmd: string,
  kickoff: string,
  model: string | undefined,
  shell: PaneShell | undefined,
): string {
  if (shell === undefined)
    return model === undefined ? `${agentCmd} ${shq(kickoff)}` : `${agentCmd} --model ${shq(model)} ${shq(kickoff)}`;
  return laneCommand(agentCmd, model === undefined ? [kickoff] : ["--model", model, kickoff], shell);
}

export async function startLane(
  d: Deps,
  key: string,
  briefFile: string,
  opts: {
    cwd?: string;
    repo?: string;
    group?: string;
    item?: string;
    model?: string;
    category?: string;
    /** hc machine to open the terminal on (`--on`); `--cwd` is then a path on that machine and no worktree is made. */
    machine?: string;
  } = {},
): Promise<Lane> {
  if (!KEY_RE.test(key)) throw new Refusal(`lane key must match ${KEY_RE}`);
  const reserved = reservedKey(key);
  if (reserved) throw new Refusal(reserved);
  const existing = d.store.lane(key);
  // A lost record is the one closed status a start may replace: the retry is the same piece of work under the same key.
  const retried = existing?.status === "lost" ? existing : undefined;
  if (existing && retried === undefined && existing.status !== "done" && existing.status !== "dropped")
    throw new Refusal(`lane ${key} is already open in ${refText(existing.sessionRef)}`);
  // A lane opened for a backlog item records the link, so closing it closes the item even when the keys differ. Only a
  // live item is linked: a lane reusing the key of a finished item is ordinary ad-hoc work.
  const linkedId = opts.item ?? key;
  const linkedItem = d.store.item(linkedId);
  const item =
    linkedItem !== undefined && (linkedItem.status === "open" || linkedItem.status === "running")
      ? linkedId
      : undefined;
  const machine = opts.machine?.trim();
  if (opts.machine !== undefined && (machine === undefined || !/^[A-Za-z0-9._-]+$/.test(machine)))
    throw new Refusal(`--on ${opts.machine} is not an hc machine name ([A-Za-z0-9._-] only)`);
  const hinted = machine === undefined ? repoHintFromBrief(briefFile) : undefined;
  // Checked before anything is written or opened: a missing brief was a raw ENOENT, and a missing cwd went on to the runtime.
  if (!existsSync(briefFile)) throw new Refusal(`no brief file ${briefFile}`);
  // A machine lane's cwd is a path on that machine, never resolved or probed on this host: that machine's own home, as
  // there, because hc expands no `~` over `--on`. Its kickoff is quoted for the shell that machine's terminal runs.
  const shell = machine === undefined ? undefined : ((await d.runtimes.runtime("hc").remoteShell?.(machine)) ?? "sh");
  const home =
    machine === undefined || opts.cwd !== undefined ? undefined : await d.runtimes.runtime("hc").remoteHome?.(machine);
  const cwd =
    machine === undefined ? resolve(opts.cwd ?? opts.repo ?? hinted ?? process.cwd()) : (opts.cwd ?? home ?? "~");
  const briefText = readFileSync(briefFile, "utf8");
  if (machine === undefined && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    // A body declaration that resolves to $DORI_HOME/teams/<team> names the checkout the operator has to create.
    const team = briefRepoDeclaration(briefText)?.hint;
    const teamPath = team === undefined ? undefined : resolve(d.store.root, team.repo);
    if (team !== undefined && teamPath !== undefined && containsPath(teamPath, cwd) && containsPath(cwd, teamPath))
      throw new Refusal(
        `no directory ${cwd}\n` +
          `the brief names ${team.marker} (origin ${team.origin}); clone that checkout into ${teamPath}, or pass --repo <checkout> to override it`,
      );
    throw new Refusal(`no directory ${cwd}`);
  }
  // r5: a remote lane has no hub worktree or repo record; gate, review and merge stay PR-based at the hub.
  const repo = machine === undefined ? await resolveLaneRepo(d, cwd) : undefined;
  // A design or omo-stats brief must not be lifted into another checkout: a hint locates one but never excuses a wrong one.
  const declared = opts.repo ?? hinted;
  const team = briefRepoHint(briefText);
  const origin = team !== undefined && repo !== undefined ? await repoOrigin(d, repo) : undefined;
  const refusal =
    machine === undefined
      ? laneRepoRefusal({
          brief: briefText,
          cwd,
          ...(repo !== undefined ? { repo } : {}),
          ...(origin !== undefined ? { origin } : {}),
          ...(declared !== undefined ? { declared } : {}),
        })
      : undefined;
  if (refusal !== undefined) throw new Refusal(refusal);
  const baseSha = machine === undefined && repo !== undefined ? await repoHead(d, repo) : undefined;
  // A repo we found but cannot read a HEAD from (an empty repository) must not turn into a lane that silently works in
  // the shared checkout: that is exactly the fallback isolation exists to prevent.
  if (repo !== undefined && baseSha === undefined)
    throw new Refusal(
      `cannot read HEAD in ${repo}, so a lane worktree cannot be based on it; the lane was not started and nothing ` +
        `was written to ${repo} (an empty repository needs one commit first)`,
    );
  // Read-only proof of a kept tree first: a refusal here has not closed the lost pane or archived anything yet.
  const kept = machine !== undefined || retried === undefined ? undefined : await keptWorktree(d, retried, repo);
  // Retired before any new tree is made: a retry that refuses here has created and destroyed nothing.
  const history = retried === undefined ? undefined : await retireLostLane(d, retried);
  const tree =
    machine === undefined
      ? await startTree(d, key, repo, baseSha, kept)
      : { worktree: undefined, baseSha: undefined, tipSha: undefined, created: false };
  const worktree = tree.worktree;
  const laneCwd = worktree ?? cwd;
  const briefPath = d.store.briefPath(key);
  const model = opts.model?.trim() || undefined;
  const category = opts.category?.trim() || undefined;
  let tuned: ReturnType<typeof familyAddendum>;
  let ref: SessionRef;
  try {
    // Local dori sessions read the harness workspace's omo config: keeps the mutation formatter from rewriting saves.
    if (machine === undefined)
      ensureDoriOmoConfig(d.store.root, worktree === undefined ? undefined : worktreeRoot(d), laneCwd);
    const footer =
      machine === undefined
        ? prompt("lane-footer.md", { key, dori: d.doriCmd, ...CEILING_VARS })
        : prompt("lane-footer-remote.md", { key, ...CEILING_VARS });
    tuned = familyAddendum(model, category);
    const addendum = tuned === undefined ? "" : `\n${tuned.text}\n`;
    await Bun.write(briefPath, `${briefText.trimEnd()}\n\n${footer}${addendum}`);

    // The group is the caller's own when it runs in a session of the selected runtime (a lane opened from the lead's
    // workspace stays there); otherwise herdr gets a new "dori" workspace and hc this home's group label.
    const rt = machine === undefined ? d.runtimes.default : d.runtimes.runtime("hc");
    const self = machine === undefined ? d.runtimes.selfAny(process.env) : undefined;
    const group =
      opts.group ??
      (self?.runtime === rt.kind ? self.group : undefined) ??
      (rt.kind === "herdr" ? await rt.createGroup("dori", laneCwd) : groupId(d.store.root));
    // The hub brief copy is not readable on another machine and v1 writes nothing there, so the brief rides in the kickoff.
    const kickoff =
      machine === undefined
        ? `Read your brief at ${briefPath} and execute it. Your lane key is ${key}.`
        : `Read your brief below and execute it. Your lane key is ${key}.\n\n${briefText.trimEnd()}\n\n${footer}${addendum}`;
    // The remote lane runs its tests there: the same relative test-tmp path, so its leftovers sit in that machine's
    // one root and its own `dori test-tmp prune` finds them. An unrelated local override is not forwarded.
    const remoteTmp = machine === undefined ? undefined : remoteTestTmp();
    ref = await openSession(
      rt,
      {
        name: key,
        role: "lane",
        container: "tab",
        cwd: laneCwd,
        env:
          machine === undefined
            ? { DORI_LANE: key, DORI_HOME: d.store.root }
            : { DORI_LANE: key, ...(remoteTmp === undefined ? {} : { DORI_TEST_TMP: remoteTmp }) },
        group,
        ...(machine !== undefined ? { machine } : {}),
      },
      startCommand(d.agentCmd, kickoff, model, shell),
    );
  } catch (e) {
    // No pane exists yet, so the tree this start made would only block a retry.
    if (tree.created && worktree !== undefined && repo !== undefined) await discardWorktree(d, repo, key, worktree);
    throw e;
  }

  const now = d.now();
  const lane: Lane = {
    key,
    sessionRef: ref,
    paneId: ref.id,
    tabId: ref.container ?? "",
    brief: briefPath,
    cwd,
    ...(machine !== undefined ? { machine } : {}),
    ...(item !== undefined ? { item } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(repo !== undefined && tree.baseSha !== undefined
      ? { repo, baseSha: tree.baseSha, tipSha: tree.tipSha ?? tree.baseSha }
      : {}),
    ...(model !== undefined ? { model } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(tuned !== undefined ? { addendum: tuned.family } : {}),
    status: "working",
    createdAt: now,
    lastActivityAt: now,
    nudges: 0,
    log: [
      {
        at: now,
        kind: "start",
        text:
          (tuned === undefined ? briefFile : `${briefFile} (family addendum: ${tuned.family})`) +
          (machine === undefined ? "" : ` (on ${machine})`) +
          (history === undefined ? "" : ` (retried lost lane; history ${history})`),
      },
    ],
  };
  d.store.saveLane(lane, { revive: true });
  await tellLead(d, `[START ${key}] lane opened in ${refText(ref)}`, key);
  const open = d.store.lanes().filter((l) => l.status === "working" || l.status === "waiting").length;
  d.usage.record({ name: "dori.lane_started", open_lanes: Math.min(open, 1000) });
  return lane;
}

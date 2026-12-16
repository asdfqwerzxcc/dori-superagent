// The herdr half of the fake exec: pane/tab commands answered over the World's panes map. It lives beside fake.ts so
// both files stay inside the 250-line rule; the World stays the only owner of the state it reads and writes.

import type { World } from "./fake.ts";
import { type Pane, paneList, paneScreen } from "./fake-panes.ts";

export const herdrOk = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ result }), stderr: "" });

export function herdrCall(world: World, argv: readonly string[]): { code: number; stdout: string; stderr: string } {
  const ok = herdrOk;
  const [group, verb, id] = argv;
  if (group === "pane" && verb === "process-info") {
    const target = world.panes.get(String(argv[3]));
    if (!target || world.processInfoFails) return { code: 1, stdout: "", stderr: "process-info failed" };
    const fg = target.foreground ?? (target.status === "shell" ? "-bash" : "omo");
    const procs = typeof fg === "string" ? [{ name: fg, argv: [fg] }] : fg;
    return ok({
      process_info: {
        pane_id: argv[3],
        shell_pid: target.shellPid ?? 100,
        foreground_process_group_id: target.pgid ?? 101,
        foreground_processes: procs.map((x, i) => ({ ...x, pid: 101 + i })),
      },
    });
  }
  if ((group === "tab" || group === "workspace") && verb === "create") {
    const pane = `w1:p${++world.next}`;
    world.addPane(pane, "shell");
    return ok({ root_pane: { pane_id: pane, tab_id: `w1:t${world.next}`, workspace_id: "w1" } });
  }
  if (group === "pane" && verb === "split") {
    const pane = `w1:p${++world.next}`;
    world.addPane(pane, "shell");
    return ok({ pane: { pane_id: pane, tab_id: "w1:t1", workspace_id: "w1" } });
  }
  if (group === "pane" && verb === "list") return ok({ panes: paneList(world.panes) });
  const pane: Pane | undefined = id ? world.panes.get(id) : undefined;
  if (!pane) return { code: 1, stdout: "", stderr: `pane_not_found ${id}` };
  if (group === "pane" && verb === "get") {
    const n = (world.gets.get(id!) ?? 0) + 1;
    world.gets.set(id!, n);
    world.getHook.get(id!)?.(n);
    return ok({
      pane: {
        pane_id: id,
        agent: pane.status === "shell" ? null : (pane.agent ?? "pi"),
        agent_status: pane.status,
        ...(pane.cwd === undefined ? {} : { cwd: pane.cwd }),
      },
    });
  }
  if (group === "pane" && verb === "read") {
    if (world.readFails) return { code: 1, stdout: "", stderr: "read failed" };
    const text = paneScreen({ ...pane, now: world.clock });
    return text === undefined ? { code: 1, stdout: "", stderr: "read failed" } : { code: 0, stdout: text, stderr: "" };
  }
  if (group === "pane" && verb === "run") {
    pane.ran.push(String(argv[3]));
    return ok({});
  }
  if (group === "pane" && verb === "rename") {
    pane.title = String(argv[3]);
    return ok({});
  }
  if (group === "tab" && verb === "rename") return ok({});
  if (group === "pane" && verb === "send-text") {
    pane.received.push(String(argv[3]));
    // The text is typed into the input: it is on the screen, but it is not a turn until an Enter submits it.
    pane.draft = String(argv[3]);
    return ok({});
  }
  if (group === "pane" && verb === "send-keys") {
    if (world.keyFails > 0) {
      world.keyFails--;
      return { code: 1, stdout: "", stderr: "key press failed" };
    }
    // A submitted draft becomes a turn; a swallowed Enter leaves it in the input.
    if (pane.draft !== undefined && !pane.swallow) {
      if (pane.transcript !== undefined) pane.transcript.push(` ${pane.draft}`);
      delete pane.draft;
    }
    return ok({});
  }
  if (group === "agent" && verb === "prompt") {
    const fail = world.promptFails.get(id!);
    if (fail) return { code: 1, stdout: "", stderr: fail };
    // A swallowed prompt is accepted and discarded: nothing reaches the transcript.
    if (!pane.swallow) {
      pane.received.push(String(argv[3]));
      if (pane.transcript !== undefined) pane.transcript.push(` ${String(argv[3])}`);
    }
    return ok({});
  }
  if (group === "pane" && verb === "close") {
    if (world.closeFails) return { code: 1, stdout: "", stderr: "close failed" };
    world.panes.delete(id!);
    return ok({});
  }
  return { code: 1, stdout: "", stderr: `unhandled ${argv.join(" ")}` };
}

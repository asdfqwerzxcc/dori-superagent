import type { Deps } from "../src/harness.ts";
import type { ProcNode } from "../src/process-tree.ts";
import type { Exec, ExecOptions } from "../src/runtime/exec.ts";
import { HcRuntime } from "../src/runtime/hc/index.ts";
import { HerdrRuntime } from "../src/runtime/herdr/index.ts";
import { Runtimes } from "../src/runtime/registry.ts";
import type { AgentStatus, SessionRef, TerminalKind } from "../src/runtime/types.ts";
import { Store, type HostLoad } from "../src/store.ts";
import type { SupervisedState } from "../src/supervise-home.ts";
import type { DutyCounts, TelemetryEvent, Usage } from "../src/telemetry.ts";
import { FakeHc } from "./fake-hc.ts";
import { isSandboxGit } from "./fake-sandbox-git.ts";
import { echoTurn, omoPane, paneScreen, type Pane, paneList } from "./fake-panes.ts";
import { recorderFor } from "./fake-usage.ts";
import { tempDir } from "./temp-registry.ts";

/** A herdr pane ref, the form every herdr-world test addresses sessions by. */
export const href = (id: string): SessionRef => ({ runtime: "herdr", id });
export type { Pane };
export { echoTurn, omoPane, paneScreen };

export class World {
  panes = new Map<string, Pane>();
  /** The hc terminals, for deps({ runtime: "hc" }); its calls are recorded in `calls` too. */
  hc = new FakeHc();
  calls: { cmd: string; argv: readonly string[]; cwd?: string }[] = [];
  clock = 1_000_000;
  host: HostLoad = { load1: 1, cores: 8, memFreePct: 50, memFreeMb: 4096 };
  next = 1;
  /** pane id -> herdr error text returned by `agent prompt` (exit 1) */
  promptFails = new Map<string, string>();
  /** pane id -> called with the 1-based count of `pane get` calls for that pane, before it answers */
  getHook = new Map<string, (n: number) => void>();
  private gets = new Map<string, number>();
  /** `pane process-info` fails (exit 1) for every pane */
  processInfoFails = false;
  /** Every `pane read` fails (exit 1): a pane whose screen cannot be read at all. */
  readFails = false;
  /**
   * The OS process tree a herdr probe reads (D2). The default is a live pane — a shell (100) with one agent child (101),
   * matching the default process-info — so a test that models a dead TUI or an unreadable host sets this explicitly.
   */
  tree: ProcNode[] | undefined = [
    { pid: 100, exe: "powershell.exe" },
    { pid: 101, parent: 100, exe: "omo.exe" },
  ];
  /** The provider the probe takes; it reads `tree` at call time, so a test can switch it inside one case. */
  treeProvider = async (): Promise<readonly ProcNode[] | undefined> => this.tree;
  /** The OS facts a ghost-shell sweep reads; unset, a sweep would touch this host's real process table. */
  ghost: Partial<import("../src/ghost-judge.ts").GhostIO> = {};
  /** The waits a `dori up` revive asked for, so a test can prove the second snapshot was taken. */
  sleeps: number[] = [];
  /** Called inside the fake sleep: a test changes the world between the first snapshot and the confirming one. */
  onSleep: (() => void) | undefined;
  /** a command named `slow-hook` awaits this before answering (a hook that hangs) */
  hang: Promise<void> | undefined;
  /** called when a hanging `slow-hook` is killed; the killed hook then exits 143 */
  onHookKill: (() => void) | undefined;
  /** number of upcoming `pane send-keys` calls that fail (exit 1) */
  keyFails = 0;
  /** `pane close` fails for every pane, like a runtime that is temporarily down. */
  closeFails = false;
  gh: (argv: readonly string[]) => { code: number; stdout: string; stderr?: string } = () => ({ code: 1, stdout: "" });
  /** answers for `git`; the default is "not a repository", as a lane started outside a checkout sees it. */
  git: (argv: readonly string[], stdin?: string) => { code: number; stdout: string; stderr?: string } = () => ({
    code: 128,
    stdout: "",
    stderr: "not a git repository",
  });
  /** answers for the review sandbox's own `git init`, `fetch` and `checkout`; the default is a clean checkout. */
  sandboxGit: (argv: readonly string[]) => { code: number; stdout: string; stderr?: string } = () => ({
    code: 0,
    stdout: "",
  });
  usage: TelemetryEvent[] = [];
  dutyCounts: DutyCounts[] = [];
  touches = 0;
  recorder: Usage = recorderFor(this);
  /** every command other than herdr, hc and gh: the reviewer, and lifecycle hooks */
  reviewer: (
    argv: readonly string[],
    options?: ExecOptions,
  ) => { code: number; stdout: string; stderr?: string } | Promise<{ code: number; stdout: string; stderr?: string }> =
    () => ({
      code: 0,
      stdout: "VERDICT: CLEAR",
    });

  addPane(id: string, status: AgentStatus = "idle"): Pane {
    const p = { status, received: [], ran: [] };
    this.panes.set(id, p);
    return p;
  }

  /** `dori up` asks the Deps for the supervised half of the stack; the fake records the call and answers off. */
  superviseCalls: { startMissing: boolean; hasLog: boolean }[] = [];
  /** A line the fake's supervisor logs through the opts logger, for the CLI wiring test. */
  superviseLog: string | undefined;
  supervised: SupervisedState = { health: [], ensureUp: { alive: false }, off: true };

  exec: Exec = async (cmd, argv, options) => {
    this.calls.push({ cmd, argv, ...(options?.cwd === undefined ? {} : { cwd: options.cwd }) });
    if (cmd === "slow-hook" && this.hang) {
      let killed = false;
      const kill = new Promise<void>((resolve) =>
        options?.onSpawn?.({
          kill: () => {
            killed = true;
            this.onHookKill?.();
            resolve();
          },
        }),
      );
      await Promise.race([this.hang, kill]);
      if (killed) return { code: 143, stdout: "", stderr: "terminated" };
    }
    if (cmd === "gh") {
      const r = this.gh(argv);
      return { code: r.code, stdout: r.stdout, stderr: r.stderr ?? "" };
    }
    if (cmd === "git" && isSandboxGit(argv)) return { stderr: "", ...this.sandboxGit(argv) };
    if (cmd === "git") return { stderr: "", ...this.git(argv, options?.stdin) };
    if (cmd === "hc") return this.hc.exec(cmd, argv);
    if (cmd !== "herdr") {
      // A real exec always reports its process, so a deadline can stop it; this fake does the same.
      options?.onSpawn?.({ kill: () => {} });
      return { stderr: "", ...(await this.reviewer(argv, options)) };
    }
    const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ result }), stderr: "" });
    const [group, verb, id] = argv;
    if (group === "pane" && verb === "process-info") {
      const target = this.panes.get(String(argv[3]));
      if (!target || this.processInfoFails) return { code: 1, stdout: "", stderr: "process-info failed" };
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
      const pane = `w1:p${++this.next}`;
      this.addPane(pane, "shell");
      return ok({ root_pane: { pane_id: pane, tab_id: `w1:t${this.next}`, workspace_id: "w1" } });
    }
    if (group === "pane" && verb === "split") {
      const pane = `w1:p${++this.next}`;
      this.addPane(pane, "shell");
      return ok({ pane: { pane_id: pane, tab_id: "w1:t1", workspace_id: "w1" } });
    }
    if (group === "pane" && verb === "list") return ok({ panes: paneList(this.panes) });
    const pane = id ? this.panes.get(id) : undefined;
    if (!pane) return { code: 1, stdout: "", stderr: `pane_not_found ${id}` };
    if (group === "pane" && verb === "get") {
      const n = (this.gets.get(id!) ?? 0) + 1;
      this.gets.set(id!, n);
      this.getHook.get(id!)?.(n);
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
      if (this.readFails) return { code: 1, stdout: "", stderr: "read failed" };
      const text = paneScreen({ ...pane, now: this.clock });
      return text === undefined
        ? { code: 1, stdout: "", stderr: "read failed" }
        : { code: 0, stdout: text, stderr: "" };
    }
    if (group === "pane" && verb === "run") {
      pane.ran.push(String(argv[3]));
      return ok({});
    }
    if (group === "pane" && verb === "send-text") {
      pane.received.push(String(argv[3]));
      // The text is typed into the input: it is on the screen, but it is not a turn until an Enter submits it.
      pane.draft = String(argv[3]);
      return ok({});
    }
    if (group === "pane" && verb === "send-keys") {
      if (this.keyFails > 0) {
        this.keyFails--;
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
      const fail = this.promptFails.get(id!);
      if (fail) return { code: 1, stdout: "", stderr: fail };
      // A swallowed prompt is accepted and discarded: nothing reaches the transcript.
      if (!pane.swallow) {
        pane.received.push(String(argv[3]));
        if (pane.transcript !== undefined) pane.transcript.push(` ${String(argv[3])}`);
      }
      return ok({});
    }
    if (group === "pane" && verb === "close") {
      if (this.closeFails) return { code: 1, stdout: "", stderr: "close failed" };
      this.panes.delete(id!);
      return ok({});
    }
    return { code: 1, stdout: "", stderr: `unhandled ${argv.join(" ")}` };
  };

  /** Deps over this world's recorders; `runtime` is the selected one (both are reachable by ref). */
  deps(opts: { runtime?: TerminalKind } = {}): Deps {
    const kind = opts.runtime ?? "herdr";
    const quiet = { env: {}, sleep: async () => {} };
    const self = this;
    return {
      store: new Store(tempDir("dori-test-")),
      runtimes: new Runtimes(kind, (k) =>
        k === "hc"
          ? new HcRuntime(this.exec, { ...quiet, log: () => {} })
          : new HerdrRuntime(this.exec, "", { ...quiet, tree: this.treeProvider }),
      ),
      choice: () => ({ kind, source: "config" }),
      exec: this.exec,
      now: () => this.clock,
      agentCmd: "omo",
      doriCmd: "dori",
      host: () => this.host,
      usage: this.recorder,
      sleep: async (ms) => {
        this.sleeps.push(ms);
        this.onSleep?.();
      },
      supervise: async (_home, opts) => {
        this.superviseCalls.push({ startMissing: opts?.startMissing ?? false, hasLog: opts?.log !== undefined });
        if (this.superviseLog !== undefined) opts?.log?.(this.superviseLog);
        return this.supervised;
      },
      get ghostIO() {
        return self.ghost;
      },
    };
  }
}

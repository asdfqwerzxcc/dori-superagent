import type { Exec } from "../exec.ts";
import { spawnExec } from "../exec.ts";
import type { PaneTree } from "../pane-liveness.ts";
import type {
  AgentIdentity,
  CloseScope,
  CreateSpec,
  DeliverOptions,
  DeliverOutcome,
  Key,
  Probe,
  ReadOptions,
  SessionInfo,
  SessionRef,
  SessionRuntime,
  SubmitResult,
  TerminalRecord,
} from "../types.ts";
import { deliver, keys, read, typeIntoShell } from "./deliver.ts";
import { probe } from "./probe.ts";
import { detectRemoteShell, type RemoteShell, remoteHome } from "./remote-shell.ts";
import { close, create, list, selfRef, start, terminals } from "./sessions.ts";

export type HcRuntimeOptions = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
  /** The host whose `hc run` argv shape applies (POSIX `env` vs. Windows PowerShell); defaults to this process. */
  readonly platform?: NodeJS.Platform;
  /** The OS process snapshot the D2 death proof reads; production takes the real one. */
  readonly tree?: PaneTree;
};

/** herdr-core (`hc`) behind the session runtime interface, one `hc --json` call per step. */
export class HcRuntime implements SessionRuntime {
  readonly kind = "hc";
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;
  private readonly platform: NodeJS.Platform;
  private readonly tree: PaneTree | undefined;
  /** The shell of each machine asked so far; a start of several lanes there asks the machine once. */
  private readonly remoteShells = new Map<string, Promise<RemoteShell>>();
  /** The home of each machine asked so far, with the shell it was asked in. */
  private readonly remoteHomes = new Map<string, Promise<string>>();

  constructor(
    private readonly exec: Exec = spawnExec,
    options: HcRuntimeOptions = {},
  ) {
    this.env = options.env ?? process.env;
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.log = options.log ?? ((line) => void process.stderr.write(`${line}\n`));
    this.platform = options.platform ?? process.platform;
    this.tree = options.tree;
  }

  self(): SessionRef | undefined {
    return selfRef(this.env);
  }

  /** hc has no workspaces: a group is only the `dori.group` label value. */
  async createGroup(label: string, _cwd: string): Promise<string> {
    return label;
  }

  async create(spec: CreateSpec): Promise<SessionRef> {
    if (spec.machine === undefined) return create(this.exec, spec, this.env["SHELL"] || "sh", this.platform);
    return create(this.exec, spec, await this.shellOn(spec.machine), this.platform);
  }

  /** The shell on `machine`, probed once per runtime; a failed probe is no fact about the machine, so the next start asks again. */
  async remoteShell(machine: string): Promise<RemoteShell> {
    return this.shellOn(machine);
  }

  /** The home of `machine`, asked once per runtime in the shell that machine runs. */
  async remoteHome(machine: string): Promise<string> {
    return this.homeOn(machine, await this.shellOn(machine));
  }

  private shellOn(machine: string): Promise<RemoteShell> {
    let pending = this.remoteShells.get(machine);
    if (pending === undefined) {
      pending = detectRemoteShell(this.exec, machine).then((found) => {
        this.log(`dori: remote shell on ${machine}: ${found.shell} (${found.evidence})`);
        return found.shell;
      });
      pending.catch(() => this.remoteShells.delete(machine));
      this.remoteShells.set(machine, pending);
    }
    return pending;
  }

  /** The home on `machine`, asked once per runtime in the shell that machine runs. */
  private homeOn(machine: string, shell: RemoteShell): Promise<string> {
    let pending = this.remoteHomes.get(machine);
    if (pending === undefined) {
      pending = remoteHome(this.exec, machine, shell);
      pending.catch(() => this.remoteHomes.delete(machine));
      this.remoteHomes.set(machine, pending);
    }
    return pending;
  }

  start(ref: SessionRef, command: string): Promise<void> {
    return start(this.exec, ref.id, command);
  }

  list(filter?: { readonly group?: string }): Promise<readonly SessionInfo[]> {
    return list(this.exec, filter?.group);
  }

  terminals(): Promise<readonly TerminalRecord[]> {
    return terminals(this.exec);
  }

  probe(ref: SessionRef): Promise<Probe> {
    return probe(this.exec, ref.id, this.tree === undefined ? {} : { tree: this.tree });
  }

  read(ref: SessionRef, lines: number, opts?: ReadOptions): Promise<string> {
    return read(this.exec, ref.id, lines, opts?.unwrapped ?? false);
  }

  deliver(ref: SessionRef, text: string, opts?: DeliverOptions): Promise<DeliverOutcome> {
    return deliver(this.exec, ref.id, text, opts, this.tree);
  }

  /**
   * Always `changed`, touching nothing: hc's send pastes and presses Enter in one step, so it never leaves typed text
   * waiting for an Enter. A `typed` entry can only come from another runtime (a migrated record), and pressing Enter
   * here would submit whatever a person has in this input instead (#108).
   */
  async submitTyped(_ref: SessionRef, _into: AgentIdentity): Promise<SubmitResult> {
    return "changed";
  }

  typeIntoShell(ref: SessionRef, text: string): Promise<boolean> {
    return typeIntoShell(this.exec, ref.id, text);
  }

  keys(ref: SessionRef, names: readonly Key[]): Promise<void> {
    return keys(this.exec, ref.id, names);
  }

  /** Kill then remove; hc has no container, so the scope does not change anything. */
  close(ref: SessionRef, _scope?: CloseScope): Promise<void> {
    return close(this.exec, ref.id, this.sleep, this.log);
  }
}

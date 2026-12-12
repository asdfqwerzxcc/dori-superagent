import type { Exec } from "../exec.ts";
import { spawnExec } from "../exec.ts";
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
} from "../types.ts";
import { deliver, keys, read, typeIntoShell } from "./deliver.ts";
import { probe } from "./probe.ts";
import { type RemoteShell, remoteShell } from "./remote-shell.ts";
import { close, create, list, selfRef, start } from "./sessions.ts";

export type HcRuntimeOptions = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
  /** The host whose `hc run` argv shape applies (POSIX `env` vs. Windows PowerShell); defaults to this process. */
  readonly platform?: NodeJS.Platform;
};

/** herdr-core (`hc`) behind the session runtime interface, one `hc --json` call per step. */
export class HcRuntime implements SessionRuntime {
  readonly kind = "hc";
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;
  private readonly platform: NodeJS.Platform;
  /** The shell of each machine asked so far; a start of several lanes there asks the machine once. */
  private readonly remoteShells = new Map<string, Promise<RemoteShell>>();

  constructor(
    private readonly exec: Exec = spawnExec,
    options: HcRuntimeOptions = {},
  ) {
    this.env = options.env ?? process.env;
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.log = options.log ?? ((line) => void process.stderr.write(`${line}\n`));
    this.platform = options.platform ?? process.platform;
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
  private shellOn(machine: string): Promise<RemoteShell> {
    let pending = this.remoteShells.get(machine);
    if (pending === undefined) {
      pending = remoteShell(this.exec, machine);
      pending.catch(() => this.remoteShells.delete(machine));
      this.remoteShells.set(machine, pending);
    }
    return pending;
  }

  start(ref: SessionRef, command: string): Promise<void> {
    return start(this.exec, ref.id, command);
  }

  list(filter?: { readonly group?: string }): Promise<readonly SessionInfo[]> {
    return list(this.exec, filter?.group);
  }

  probe(ref: SessionRef): Promise<Probe> {
    return probe(this.exec, ref.id);
  }

  read(ref: SessionRef, lines: number, opts?: ReadOptions): Promise<string> {
    return read(this.exec, ref.id, lines, opts?.unwrapped ?? false);
  }

  deliver(ref: SessionRef, text: string, opts?: DeliverOptions): Promise<DeliverOutcome> {
    return deliver(this.exec, ref.id, text, opts);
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

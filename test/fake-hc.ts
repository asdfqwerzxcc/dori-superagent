// A recorder standing in for the `hc` binary: argv in, the JSON `hc --json` prints out, over a terminals map.
import type { Exec, ExecResult } from "../src/runtime/exec.ts";
import { echoTurn, omoPane } from "./fake-panes.ts";

export type FakeStatus = { state: string; app?: string } | null;
export type FakeTerminal = {
  state: "live" | "finished";
  pid?: number;
  /** `hc get`'s created_ms: the moment the core spawned the shell. */
  created_ms?: number;
  reason?: string;
  title?: string;
  cwd?: string;
  status: FakeStatus;
  reported: boolean;
  turn: number;
  foreground: { name: string; argv: string[]; pid: number } | null;
  name?: string;
  labels: Record<string, string>;
  screen?: string;
  /** Transcript turns above the composer; with either layout field set, `read` renders an omo screen, not `screen`. */
  transcript?: string[];
  /** Text in omo's input box: on the screen, but not a turn until an Enter submits it. */
  draft?: string;
  /** Terminal width, as `hc get` reports it. */
  cols?: number;
};

export type FakeKnobs = {
  /** Every `send` answers this error kind (exit code from hc's table) and types nothing. */
  sendError?: string;
  /** Every `send` exits non-zero with no JSON at all (a transport failure). */
  sendGarbled?: boolean;
  /** Every `send` throws inside the runner (the process could not be read back). */
  sendThrows?: boolean;
  started?: boolean | null;
  /** How many `rm` calls answer `live` after a kill. */
  liveAfterKill?: number;
  /** The next `run` answers `name_taken`. */
  nameTaken?: boolean;
  /** `get` answers this error kind for every terminal. */
  getError?: string;
  /** `read` answers this error kind for every terminal. */
  readError?: string;
  /** What `ps` prints (the OS process table); unset, `ps` fails. */
  ps?: string;
  /** Every `send` exits 0 but the TUI discards the text: no turn appears and the screen never shows it. */
  swallow?: boolean;
  /** Every `kill` answers this error kind. */
  killError?: string;
  /** Programs `hc exec --on <machine>` finds there (a missing one is "cannot start <p>: program not found"); the default machine is POSIX (`uname`, `sh`). */
  execPrograms?: string[];
  /** What an `hc exec --on` prints on stdout, as raw text; the fake encodes it the way hc's JSON does (base64). */
  execStdout?: (args: readonly string[]) => string | undefined;
};

const EXIT: Readonly<Record<string, number>> = {
  usage: 2,
  not_found: 3,
  machine_unknown: 4,
  unavailable: 5,
  invalid_params: 6,
  needs_target: 7,
  config: 8,
  blocked: 9,
  status_mismatch: 10,
  finished: 11,
  live: 1,
  name_taken: 1,
};

const ok = (value: unknown): ExecResult => ({ code: 0, stdout: `${JSON.stringify(value)}\n`, stderr: "" });
const printed = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "" });
const fail = (kind: string, message: string): ExecResult => ({
  code: EXIT[kind] ?? 1,
  stdout: "",
  stderr: `${JSON.stringify({ error: { hint: `hint for ${kind}`, kind, message } })}\n`,
});

export function terminal(over: Partial<FakeTerminal> = {}): FakeTerminal {
  return {
    state: "live",
    pid: 900,
    title: "omo lane",
    cwd: "/w",
    status: { state: "idle", app: "omo" },
    reported: true,
    turn: 3,
    foreground: { name: "omo", argv: ["omo"], pid: 4242 },
    labels: {},
    ...over,
  };
}

export class FakeHc {
  readonly calls: string[][] = [];
  readonly sent: { id: string; text: string }[] = [];
  readonly terminals = new Map<string, FakeTerminal>();
  knobs: FakeKnobs = {};
  private next = 1;

  constructor(initial: Record<string, FakeTerminal> = {}) {
    for (const [id, t] of Object.entries(initial)) this.terminals.set(id, t);
    this.next = this.terminals.size + 1;
  }

  readonly exec: Exec = async (cmd, argv) => {
    if (cmd === "ps")
      return this.knobs.ps === undefined ? { code: 1, stdout: "", stderr: "ps: no table\n" } : printed(this.knobs.ps);
    if (cmd !== "hc" || argv[0] !== "--json") throw new Error(`unexpected call ${cmd} ${argv.join(" ")}`);
    const args = argv.slice(1);
    this.calls.push(args);
    const [verb, id] = args;
    if (verb === "run") return this.run(args);
    if (verb === "exec") return this.execOn(args);
    if (verb === "ls") return this.ls(args);
    const t = id === undefined ? undefined : this.terminals.get(id);
    if (verb === "get" && this.knobs.getError !== undefined) return fail(this.knobs.getError, "get refused");
    if (verb === "read" && this.knobs.readError !== undefined) return fail(this.knobs.readError, "read refused");
    if (t === undefined || id === undefined) return fail("not_found", `no terminal "${id ?? ""}"`);
    switch (verb) {
      case "get":
        return ok({ address: id, ...t });
      case "read": {
        const turns = this.sent.filter((s) => s.id === id).map((s) => ` ${s.text}`);
        if (t.transcript !== undefined || t.draft !== undefined)
          return ok({ text: omoPane(t.transcript ?? [], t.draft, Date.now()), complete: true, how: "screen" });
        const text =
          t.screen === undefined
            ? omoPane(turns, undefined, Date.now())
            : turns.reduce((shown, turn) => echoTurn(shown, turn.trimStart()), t.screen);
        return ok({ text, complete: true, how: "screen" });
      }
      case "send":
        return this.send(id, t, args);
      case "keys":
        if (t.state === "finished") return fail("finished", `${id} has finished`);
        // An Enter submits the draft into the transcript; a swallowed one leaves it in the input.
        if (
          t.transcript !== undefined &&
          t.draft !== undefined &&
          args.includes("enter") &&
          this.knobs.swallow !== true
        ) {
          t.transcript.push(` ${t.draft}`);
          delete t.draft;
        }
        return ok({ status: t.status?.state ?? null, turn: t.turn });
      case "kill":
        if (this.knobs.killError !== undefined) return fail(this.knobs.killError, "kill refused");
        t.state = "finished";
        return ok({ address: id, ...t });
      case "rm":
        return this.rm(id, t);
      default:
        return fail("usage", `unknown verb ${verb ?? ""}`);
    }
  };

  private run(args: string[]): ExecResult {
    if (this.knobs.nameTaken && args.includes("--name")) {
      this.knobs.nameTaken = false;
      return fail("name_taken", "that name is taken");
    }
    const labels: Record<string, string> = {};
    args.forEach((a, i) => {
      const v = args[i + 1];
      if (a === "--label" && v !== undefined) labels[v.split("=")[0] ?? ""] = v.split("=").slice(1).join("=");
    });
    const nameAt = args.indexOf("--name");
    const name = nameAt >= 0 ? args[nameAt + 1] : undefined;
    const onAt = args.indexOf("--on");
    const bare = `t${this.next++}`;
    const id = onAt >= 0 && args[onAt + 1] !== undefined ? `${args[onAt + 1]}/${bare}` : bare;
    this.terminals.set(
      id,
      terminal({ labels, status: null, reported: false, turn: 0, ...(name === undefined ? {} : { name }) }),
    );
    return ok({ address: id, state: "live", labels });
  }

  private execOn(args: string[]): ExecResult {
    const program = args[args.indexOf("--") + 1];
    if (program === undefined) return fail("usage", "exec needs a program");
    if (!(this.knobs.execPrograms ?? ["uname", "sh"]).includes(program)) {
      return { code: 1, stdout: "", stderr: `error: cannot start ${program}: program not found\n` };
    }
    const text = this.knobs.execStdout?.(args) ?? "";
    return ok({
      code: 0,
      ms: 1,
      signal: null,
      stderr: "",
      stdout: Buffer.from(text, "utf8").toString("base64"),
      timed_out: false,
      truncated: false,
    });
  }

  private ls(args: string[]): ExecResult {
    const want = args.flatMap((a, i) => (a === "--label" && args[i + 1] !== undefined ? [args[i + 1] ?? ""] : []));
    const rows = [...this.terminals.entries()]
      .filter(([, t]) => t.state === "live" || args.includes("--all"))
      .filter(([, t]) =>
        want.every((kv) => `${kv.split("=")[0]}=${t.labels[kv.split("=")[0] ?? ""] ?? "\u0000"}` === kv),
      )
      .map(([address, t]) => ({
        address,
        agent: t.foreground?.name,
        cwd: "/w",
        state: t.state,
        turn: t.turn,
        ...(t.name === undefined ? {} : { name: t.name }),
        ...(t.status === null ? {} : { status: t.status.state }),
      }));
    return ok({ hidden_finished: 0, machines: [], terminals: rows });
  }

  private send(id: string, t: FakeTerminal, args: string[]): ExecResult {
    const k = this.knobs;
    if (k.sendThrows) throw new Error("broken pipe");
    if (k.sendGarbled) return { code: 1, stdout: "", stderr: "connection reset\n" };
    if (k.sendError !== undefined) return fail(k.sendError, `send refused (${k.sendError})`);
    if (t.state === "finished") return fail("finished", `${id} has finished`);
    if (t.status?.state === "blocked" && !args.includes("--force")) return fail("blocked", `${id} is blocked`);
    const ifAt = args.indexOf("--if");
    const want = ifAt >= 0 ? args[ifAt + 1] : undefined;
    if (want !== undefined && t.status?.state !== want)
      return fail("status_mismatch", `${id} is ${t.status?.state ?? "unreported"}`);
    const text = args[args.length - 1] ?? "";
    if (k.swallow)
      return ok({
        status: t.status?.state ?? null,
        turn: t.turn + 1,
        started: k.started === undefined ? true : k.started,
      });
    this.sent.push({ id, text });
    t.turn += 1;
    if (t.transcript !== undefined) t.transcript.push(` ${text}`);
    return ok({ status: t.status?.state ?? null, turn: t.turn, started: k.started === undefined ? true : k.started });
  }

  private rm(id: string, t: FakeTerminal): ExecResult {
    const left = this.knobs.liveAfterKill ?? 0;
    if (t.state === "live" || left > 0) {
      if (left > 0) this.knobs.liveAfterKill = left - 1;
      return fail("live", `${id} is still running`);
    }
    this.terminals.delete(id);
    return ok({ removed: id });
  }
}

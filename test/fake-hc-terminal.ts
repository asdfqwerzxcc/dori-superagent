// The shape of one fake hc terminal and its knobs: the record `FakeHc` answers `hc get` with, kept apart from the
// command surface so both stay inside the 250-line rule.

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

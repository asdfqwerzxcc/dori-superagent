import type { Exec } from "../exec.ts";
import type { CreateSpec, SessionInfo, SessionRef, TerminalRecord } from "../types.ts";
import { hcCall, isKind } from "./exec.ts";
import { statusWord } from "./probe.ts";
import { POWERSHELL } from "./remote-shell.ts";

const NAME_MAX = 32;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const RM_RETRIES = 5;
export const RM_RETRY_MS = 200;

/**
 * hc's name rule (0.1.17): 1-32 of a-z 0-9 - _ . starting with a letter or digit, and never id-shaped (`t7`,
 * `machine/t7`), because a name is resolved before an id. Lowercased, other characters become `-`, leading separators
 * are dropped; undefined when nothing usable is left (the terminal then has no name, only its labels).
 */
export function slugName(name: string): string | undefined {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/^[._-]+/, "")
    .slice(0, NAME_MAX);
  if (slug === "" || /^t[0-9]+$/.test(slug)) return undefined;
  return slug;
}

const rows = (result: Record<string, unknown>): Record<string, unknown>[] =>
  Array.isArray(result["terminals"])
    ? result["terminals"].filter((t): t is Record<string, unknown> => typeof t === "object" && t !== null)
    : [];
const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
// Addresses with a machine prefix (`machine/t7`) are another core's terminals, mirrored into this core's list.
const isLocal = (address: string | undefined): address is string => address !== undefined && !address.includes("/");

async function liveNames(exec: Exec): Promise<Set<string>> {
  const names = new Set<string>();
  for (const t of rows(await hcCall(exec, ["ls"]))) {
    const name = str(t["name"]);
    if (isLocal(str(t["address"])) && t["state"] === "live" && name !== undefined) names.add(name);
  }
  return names;
}

/** One PowerShell single-quoted word: an apostrophe doubles. */
const psQuote = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/**
 * The program that starts a pane's shell with `env` set. POSIX: the `env` utility (one argv element per K=V) then the
 * shell. Windows has neither `env` nor `sh`: PowerShell assigns each `$env:K` and, with -NoExit, stays as the shell.
 * `hc run` has no `--env`, so the env travels in the program itself.
 */
export function envProgramArgv(env: Readonly<Record<string, string>>, shell: string, windows: boolean): string[] {
  const pairs = Object.entries(env);
  if (windows) {
    const script = pairs.map(([k, v]) => `$env:${k}=${psQuote(v)}`).join("; ");
    return ["powershell", "-NoProfile", "-NoExit", ...(script === "" ? [] : ["-Command", script])];
  }
  return ["env", ...pairs.map(([k, v]) => `${k}=${v}`), shell];
}

/**
 * The `hc run` argv for a spec: labels for grouping, then the env-carrying program (POSIX `env`, or PowerShell on
 * Windows). `platform` exists so the POSIX argv stays pinned whatever host runs the tests.
 */
export function createArgv(
  spec: CreateSpec,
  shell: string,
  name: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string[] {
  for (const key of Object.keys(spec.env))
    if (!ENV_KEY.test(key)) throw new Error(`env key ${JSON.stringify(key)} is not a shell variable name`);
  const labels = [
    `dori.group=${spec.group ?? "dori"}`,
    `dori.role=${spec.role}`,
    `dori.name=${spec.name}`,
    ...(spec.role === "lane" ? [`dori.lane=${spec.name}`] : []),
  ];
  return [
    "run",
    ...(spec.machine === undefined ? [] : ["--on", spec.machine]),
    "--bg",
    "--no-parent",
    "--no-notify",
    // hc expands no `~` on another machine; omitting --cwd is that machine's home.
    ...(spec.machine !== undefined && spec.cwd === "~" ? [] : ["--cwd", spec.cwd]),
    ...labels.flatMap((l) => ["--label", l]),
    ...(name === undefined ? [] : ["--name", name]),
    "--",
    // A remote shell decides the program: `sh` keeps the POSIX `env` argv (the v1 `--on` contract); a PowerShell
    // machine (Windows) gets the same program a local Windows lane does, whatever platform the hub is on.
    ...envProgramArgv(spec.env, shell, spec.machine === undefined ? platform === "win32" : shell === POWERSHELL),
  ];
}

/**
 * A terminal running the user's shell with the env set, no parent and no notes (Dori's inbox is the only delivery
 * path). The slug name is used only when no live terminal holds it; a name taken in between is retried without one.
 * Identity is the address plus labels, never the name.
 */
export async function create(
  exec: Exec,
  spec: CreateSpec,
  shell: string,
  platform: NodeJS.Platform = process.platform,
): Promise<SessionRef> {
  const slug = slugName(spec.name);
  // On another machine the local `ls` cannot see its names; hc answers name_taken there and the retry below drops the name.
  const name =
    spec.machine !== undefined ? slug : slug !== undefined && !(await liveNames(exec)).has(slug) ? slug : undefined;
  let result: Record<string, unknown>;
  try {
    result = await hcCall(exec, createArgv(spec, shell, name, platform));
  } catch (e) {
    if (name === undefined || !isKind(e, "name_taken")) throw e;
    result = await hcCall(exec, createArgv(spec, shell, undefined, platform));
  }
  const raw = str(result["address"]);
  if (raw === undefined) throw new Error("hc run did not return an address");
  const id = spec.machine !== undefined && !raw.startsWith(`${spec.machine}/`) ? `${spec.machine}/${raw}` : raw;
  return { runtime: "hc", id, group: spec.group ?? "dori" };
}

/** Types the command into the session's shell: a shell reports no status, so there is no `--if` gate. */
export async function start(exec: Exec, id: string, command: string): Promise<void> {
  await hcCall(exec, ["send", id, "--", command]);
}

/** This core's live terminals, all of them or those labelled `dori.group=<group>`. */
export async function list(exec: Exec, group: string | undefined): Promise<SessionInfo[]> {
  const result = await hcCall(exec, ["ls", ...(group === undefined ? [] : ["--label", `dori.group=${group}`])]);
  const out: SessionInfo[] = [];
  for (const t of rows(result)) {
    const id = str(t["address"]);
    if (!isLocal(id) || t["state"] !== "live") continue;
    const [name, cwd, status, agent] = [str(t["name"]), str(t["cwd"]), statusWord(t["status"]), str(t["agent"])];
    out.push({
      ref: { runtime: "hc", id, ...(group === undefined ? {} : { group }) },
      ...(name === undefined ? {} : { name }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(status === undefined ? {} : { status }),
      ...(agent === undefined ? {} : { agent }),
    });
  }
  return out;
}

/**
 * Kill, then remove the record. A program that takes a moment to die makes `rm` answer `live`: retried 5 times
 * 200 ms apart; still live after that is logged (the kill was sent), not thrown. An unknown terminal is already closed.
 */
export async function close(
  exec: Exec,
  id: string,
  sleep: (ms: number) => Promise<void>,
  log: (line: string) => void,
): Promise<void> {
  try {
    await hcCall(exec, ["kill", id]);
  } catch (e) {
    if (isKind(e, "not_found")) return;
    throw e;
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await hcCall(exec, ["rm", id]);
      return;
    } catch (e) {
      if (isKind(e, "not_found")) return;
      if (!isKind(e, "live")) throw e;
      if (attempt >= RM_RETRIES) {
        log(`dori: hc terminal ${id} still running after kill; left in place`);
        return;
      }
      await sleep(RM_RETRY_MS);
    }
  }
}

/** `hc get` for one address as a record; a failed read leaves the terminal in the list without its pid. */
async function recordOf(exec: Exec, id: string, state: "live" | "finished"): Promise<TerminalRecord> {
  try {
    const t = await hcCall(exec, ["get", id]);
    const pid = typeof t["pid"] === "number" && t["pid"] > 0 ? t["pid"] : undefined;
    const created = typeof t["created_ms"] === "number" && t["created_ms"] > 0 ? t["created_ms"] : undefined;
    const reason = str(t["reason"]);
    const name = str(t["name"]);
    return {
      id,
      state,
      ...(pid === undefined ? {} : { pid }),
      ...(created === undefined ? {} : { createdAt: created }),
      ...(reason === undefined ? {} : { reason }),
      ...(name === undefined ? {} : { name }),
    };
  } catch {
    return { id, state };
  }
}

/**
 * Every local terminal this core records, finished ones included, each with its shell pid and creation time. One
 * `ls --all`, then one `get` per terminal in parallel: `ls` rows carry no pid, and a finished terminal's pid is what
 * tells a ghost shell (alive after its terminal ended) from a stranger that reused the number.
 */
export async function terminals(exec: Exec): Promise<readonly TerminalRecord[]> {
  const listed = rows(await hcCall(exec, ["ls", "--all"]));
  const local = listed.flatMap((t) => {
    const id = str(t["address"]);
    if (!isLocal(id)) return [];
    return [{ id, state: t["state"] === "live" ? ("live" as const) : ("finished" as const) }];
  });
  return Promise.all(local.map((t) => recordOf(exec, t.id, t.state)));
}

export function selfRef(env: Readonly<Record<string, string | undefined>>): SessionRef | undefined {
  const id = env["HC_TERMINAL_ID"];
  return id === undefined || id === "" ? undefined : { runtime: "hc", id };
}

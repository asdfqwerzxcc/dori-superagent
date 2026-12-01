import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readJson } from "./json-file.ts";
import { Refusal } from "./refusal.ts";

export type ExecRequest = { id: string; command: string; argv: string[]; cwd?: string };
export type ExecReply = { id: string; exitCode: number; stdout: string; stderr: string };
export type ExecFailure = { id: string; error: string };
export type ExecAnswer = ExecReply | ExecFailure;
export type ExecAllowEntry = { command: string; prefix?: string[] };

const MAX_ID = 128;
const MAX_COMMAND = 4096;
const MAX_ARGV = 256;
const MAX_ARG = 32768;
const MAX_OUTPUT = 1_048_576;
export const EXEC_TIMEOUT_MS = 120_000;

export const execAllowPath = (home: string): string => join(home, "config", "link-exec.json");
export const DEFAULT_EXEC_ALLOW: readonly ExecAllowEntry[] = [{ command: "dori" }];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const parseExecRequest = (raw: unknown): ExecRequest => {
  if (!isRecord(raw)) throw new Refusal("exec request must be a JSON object");
  const id = raw["id"];
  if (typeof id !== "string" || id === "" || id.length > MAX_ID)
    throw new Refusal("exec request.id must be a non-empty string");
  const command = raw["command"];
  if (typeof command !== "string" || command === "" || command.length > MAX_COMMAND)
    throw new Refusal("exec request.command must be a non-empty string");
  const argv = raw["argv"];
  if (!Array.isArray(argv) || argv.length > MAX_ARGV) throw new Refusal("exec request.argv must be an array");
  const args: string[] = [];
  for (const [index, value] of argv.entries()) {
    if (typeof value !== "string" || value.length > MAX_ARG)
      throw new Refusal(`exec request.argv[${index}] must be a string`);
    args.push(value);
  }
  const cwd = raw["cwd"];
  if (cwd !== undefined && (typeof cwd !== "string" || cwd === "" || !isAbsolute(cwd)))
    throw new Refusal("exec request.cwd must be an absolute path");
  return { id, command, argv: args, ...(cwd === undefined ? {} : { cwd }) };
};

export const isExecFailure = (answer: ExecAnswer): answer is ExecFailure => "error" in answer;

export const parseExecAnswer = (raw: unknown): ExecAnswer => {
  if (!isRecord(raw)) throw new Refusal("exec reply must be a JSON object");
  const id = raw["id"];
  if (typeof id !== "string") throw new Refusal("exec reply.id must be a string");
  const error = raw["error"];
  if (error !== undefined) {
    if (typeof error !== "string" || error === "") throw new Refusal("exec reply.error must be a non-empty string");
    return { id, error };
  }
  const exitCode = raw["exitCode"];
  const stdout = raw["stdout"];
  const stderr = raw["stderr"];
  if (typeof exitCode !== "number" || !Number.isInteger(exitCode))
    throw new Refusal("exec reply.exitCode must be an integer");
  if (typeof stdout !== "string" || typeof stderr !== "string")
    throw new Refusal("exec reply stdout and stderr must be strings");
  return { id, exitCode, stdout, stderr };
};

const parseAllowEntry = (raw: unknown, at: string): ExecAllowEntry => {
  if (typeof raw === "string") {
    if (raw === "") throw new Refusal(`${at} must not be empty`);
    return { command: raw };
  }
  if (!isRecord(raw)) throw new Refusal(`${at} must be a command string or { command, prefix }`);
  const command = raw["command"];
  if (typeof command !== "string" || command === "") throw new Refusal(`${at}.command must be a non-empty string`);
  const prefix = raw["prefix"];
  if (prefix === undefined) return { command };
  if (!Array.isArray(prefix) || prefix.some((value) => typeof value !== "string"))
    throw new Refusal(`${at}.prefix must be an array of strings`);
  return { command, prefix: prefix as string[] };
};

export const parseExecAllow = (raw: unknown, path: string): ExecAllowEntry[] => {
  if (!isRecord(raw) || !Array.isArray(raw["allow"]))
    throw new Refusal(`${path} must be an object with an allow array`);
  return raw["allow"].map((entry, index) => parseAllowEntry(entry, `${path} allow[${index}]`));
};

export const readExecAllow = (home: string): readonly ExecAllowEntry[] => {
  const path = execAllowPath(home);
  if (!existsSync(path)) return DEFAULT_EXEC_ALLOW;
  try {
    return parseExecAllow(readJson<unknown>(path), path);
  } catch (e) {
    throw e instanceof Refusal ? new Refusal(`${path}: ${e.message}`) : new Refusal(`${path}: ${String(e)}`);
  }
};

const normalizePath = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);

export const resolveCommand = (command: string): string | undefined => {
  const found = isAbsolute(command) ? (existsSync(command) ? command : undefined) : (Bun.which(command) ?? undefined);
  return found === undefined ? undefined : normalizePath(found);
};

export const allowMatch = (
  entries: readonly ExecAllowEntry[],
  command: string,
  argv: readonly string[],
): ExecAllowEntry | undefined => {
  const resolved = resolveCommand(command);
  if (resolved === undefined) return undefined;
  return entries.find((entry) => {
    if (resolveCommand(entry.command) !== resolved) return false;
    const prefix = entry.prefix ?? [];
    return prefix.length <= argv.length && prefix.every((value, index) => argv[index] === value);
  });
};

export type RunResult = { exitCode: number; stdout: string; stderr: string };

const capped = (text: string): string =>
  text.length <= MAX_OUTPUT ? text : `${text.slice(0, MAX_OUTPUT)}\n[output truncated at ${MAX_OUTPUT} characters]`;

export const runAllowed = async (
  entry: ExecAllowEntry,
  request: ExecRequest,
  timeoutMs = EXEC_TIMEOUT_MS,
): Promise<RunResult> => {
  const executable = resolveCommand(entry.command);
  if (executable === undefined)
    throw new Refusal(`allowlisted command ${entry.command} is not installed on this device`);
  const proc = Bun.spawn([executable, ...request.argv], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return {
      exitCode,
      stdout: capped(stdout),
      stderr: capped(timedOut ? `${stderr}\n[timed out after ${timeoutMs} ms]` : stderr),
    };
  } finally {
    clearTimeout(timer);
  }
};

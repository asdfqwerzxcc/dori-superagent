import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Args, need, one } from "./cli-args.ts";
import type { Deps } from "./harness.ts";
import { Refusal } from "./refusal.ts";

/** What a real-machine pass must cover before a build may reach the owner (#313). */
export const CHECKS = ["install", "service", "new-dori", "first-answer"] as const;
const PLATFORMS = ["mac", "linux", "windows"];
const NAME_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;
const COMMIT_RE = /^[0-9a-f]{7,40}$/;

type BuildPass = {
  readonly version: string;
  readonly commit: string;
  readonly platform: string;
  readonly sha256?: string;
  readonly machine: string;
  readonly passed: readonly string[];
  readonly servicePath: string;
  readonly evidence: string;
  readonly lane?: string;
  readonly at: number;
};

const named = (v: string | undefined, what: string): string => {
  const s = need(v, what);
  if (!NAME_RE.test(s)) throw new Refusal(`${what} ${JSON.stringify(s)} must match ${NAME_RE}`);
  return s;
};

const commitOf = (a: Args): string => {
  const c = need(one(a, "commit"), "--commit").toLowerCase();
  if (!COMMIT_RE.test(c)) throw new Refusal(`--commit must be 7-40 hex characters of the build's commit`);
  return c;
};

const platformOf = (a: Args): string => {
  const p = need(one(a, "platform"), "--platform");
  if (!PLATFORMS.includes(p)) throw new Refusal(`--platform must be one of ${PLATFORMS.join(", ")}`);
  return p;
};

const sha256Of = (a: Args): string => {
  const sha = need(one(a, "sha256"), "--sha256").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Refusal("--sha256 must be 64 hex characters");
  return sha;
};

/** A short and a full sha name the same build; two different commits never prefix each other at 7+ characters. */
const sameCommit = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

const dir = (d: Deps, version: string): string => join(d.store.root, "builds", version);

function passesOf(d: Deps, version: string): BuildPass[] {
  const at = dir(d, version);
  if (!existsSync(at)) return [];
  return readdirSync(at)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      const file = join(at, f);
      try {
        return JSON.parse(readFileSync(file, "utf8")) as BuildPass;
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
        throw new Refusal(`invalid build pass record ${file}: invalid JSON`);
      }
    });
}

const missingOf = (p: BuildPass): string[] => [
  ...CHECKS.filter((c) => !p.passed.includes(c)),
  ...(p.servicePath ? [] : ["service process path"]),
  ...(p.sha256 ? [] : ["artifact sha256"]),
];

function recordPass(d: Deps, version: string, a: Args): BuildPass {
  const lane = need(process.env["DORI_LANE"], "DORI_LANE (only a QA lane may record a build pass)");
  const passed = need(one(a, "passed"), "--passed")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = passed.filter((c) => !(CHECKS as readonly string[]).includes(c));
  if (unknown.length) throw new Refusal(`unknown check ${unknown.join(", ")}: --passed takes ${CHECKS.join(",")}`);
  const servicePath = one(a, "service-path") ?? "";
  if (passed.includes("service") && !servicePath)
    throw new Refusal("service passed needs --service-path: the process path the service manager runs");
  const evidence = resolve(need(one(a, "evidence"), "--evidence"));
  const st = statSync(evidence, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size === 0) throw new Refusal(`--evidence ${evidence} must be a non-empty regular file`);
  const sha256 = sha256Of(a);
  const pass: BuildPass = {
    version: named(version, "version"),
    commit: commitOf(a),
    platform: platformOf(a),
    sha256,
    machine: named(one(a, "machine"), "--machine"),
    passed,
    servicePath,
    evidence,
    lane,
    at: d.now(),
  };
  mkdirSync(dir(d, pass.version), { recursive: true });
  const file = join(dir(d, pass.version), `${pass.platform}-${pass.machine}-${pass.commit}-${sha256}.json`);
  writeFileSync(`${file}.tmp`, JSON.stringify(pass, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
  return pass;
}

/** The complete pass for this exact build, or a Refusal that says what is missing. */
function requirePass(d: Deps, version: string, commit: string, platform: string, sha256: string): BuildPass {
  const all = passesOf(d, version);
  const mine = all.filter((p) => p.platform === platform && sameCommit(p.commit, commit));
  const full = mine.find((p) => missingOf(p).length === 0 && p.sha256 === sha256);
  if (full) return full;
  const build = `${version} (${commit}, ${platform})`;
  const how =
    `A QA lane records it after a real-machine run of this exact build:\n` +
    `  dori build pass ${version} --commit ${commit} --platform ${platform} --machine M ` +
    `--passed ${CHECKS.join(",")} --service-path PATH --evidence FILE --sha256 ${sha256}`;
  if (mine.some((p) => missingOf(p).length === 0))
    throw new Refusal(
      `build ${build} has no complete real-machine pass for sha256 ${sha256}. ` +
        `Recorded artifact sha256: ${mine.map((p) => p.sha256 ?? "not recorded").join(", ")}\n${how}`,
    );
  if (mine.length)
    throw new Refusal(
      `build ${build} has no complete real-machine pass. Missing:\n` +
        mine.map((p) => `  ${p.machine}: ${missingOf(p).join(", ")}`).join("\n") +
        `\n${how}`,
    );
  const others = all.map((p) => `  ${p.commit} ${p.platform} on ${p.machine}`).join("\n");
  throw new Refusal(
    `no real-machine pass for build ${build}.` +
      (others ? ` Passes on record for ${version} are for other builds:\n${others}` : "") +
      `\n${how}`,
  );
}

/** The URL itself is never echoed: a presigned build link must stay out of logs. */
function httpsUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Refusal("--url is not a URL: give the https:// build link");
  }
  if (url.protocol !== "https:") throw new Refusal(`--url must be https:, got ${url.protocol}`);
  return url;
}

async function hcOn(d: Deps, machine: string, argv: readonly string[], timeout = 60, stdin?: string): Promise<string> {
  const full = [
    "exec",
    "--on",
    machine,
    "--timeout",
    String(timeout),
    ...(stdin === undefined ? [] : ["-i"]),
    "--",
    ...argv,
  ];
  const r = await d.exec("hc", full, stdin === undefined ? undefined : { stdin });
  // A downloader diagnostic can echo its private config, so only its exit code may reach the transcript.
  if (r.code !== 0)
    throw new Refusal(
      `${argv[0]} on ${machine} failed (${r.code})${stdin === undefined ? `: ${(r.stderr || r.stdout).trim()}` : ""}`,
    );
  return r.stdout;
}

/**
 * `dori build handoff`: the only way a build goes to the owner. Refuses unless this exact build passed on a real
 * machine; then downloads it into --to's Downloads and checks its sha256 without printing the link.
 */
async function handoff(d: Deps, version: string, a: Args): Promise<string> {
  const commit = commitOf(a);
  const platform = platformOf(a);
  const url = need(one(a, "url"), "--url");
  const parsed = httpsUrl(url);
  const sha = sha256Of(a);
  const pass = requirePass(d, named(version, "version"), commit, platform, sha);
  const proof = `passed on ${pass.machine} (service ${pass.servicePath}; evidence ${pass.evidence})`;
  const to = need(one(a, "to"), "--to");
  const name = named(one(a, "name") ?? parsed.pathname.split("/").at(-1), "--name (the file name)");
  const file = `Downloads/${name}`;
  const part = `${file}.part`;
  const machine = named(to, "--to");
  const dropPart = async (why: string): Promise<never> => {
    const r = await d.exec("hc", ["exec", "--on", machine, "--timeout", "60", "--", "rm", "-f", part]);
    const cleanup = r.code === 0 ? `removed ${part}` : `could not remove ${part} (${r.code}): remove it by hand`;
    throw new Refusal(`${why}; ${cleanup}, nothing handed over`);
  };
  try {
    await hcOn(
      d,
      machine,
      ["curl", "-q", "-gfsSL", "--proto", "=https", "-o", part, "--config", "-"],
      600,
      `url = ${JSON.stringify(url)}\n`,
    );
    const got = (await hcOn(d, machine, ["shasum", "-a", "256", part])).trim().split(/\s+/)[0];
    if (got !== sha) throw new Refusal(`sha256 of ${part} on ${machine} is ${got}, expected ${sha}`);
    await hcOn(d, machine, ["mv", "-f", part, file]);
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    return dropPart(e.message);
  }
  return `HANDOFF ${version} ${commit} ${platform} ${proof}\ndownloaded to ${to}:~/${file} (sha256 ${sha} ok)`;
}

export async function runBuild(d: Deps, a: Args, sub: string | undefined): Promise<number> {
  const version = need(a.pos[2], "version");
  if (sub === "pass") {
    const p = recordPass(d, version, a);
    const missing = missingOf(p);
    console.log(
      `PASS_RECORDED ${p.version} ${p.commit} ${p.platform} on ${p.machine}` +
        (missing.length ? ` (incomplete, missing: ${missing.join(", ")})` : ""),
    );
    return 0;
  }
  if (sub === "handoff") {
    console.log(await handoff(d, version, a));
    return 0;
  }
  throw new Refusal(`unknown build command ${sub}: use dori build pass | handoff`);
}

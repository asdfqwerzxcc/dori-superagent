// Where workflow jobs run and where keys live (dori-bot#2567, sisyphuslabs CI policy of 2026-12-14):
// - compute (install, build, test, deploy tooling) runs on our runners: InstaBox, Blacksmith or self-hosted;
// - a job that holds a signing, publish or deploy credential (a key job) runs on GitHub-hosted ubuntu-latest and
//   does only that: no install, build or test step;
// - a GitHub-hosted label anywhere else needs a written reason, or must be a public repository's fork-PR fallback.
// Every secret a workflow reads is classified as a key or a plain secret in scripts/workflow-runner-policy.ts, so a
// new secret cannot slip next to compute unreviewed. The engine is the same file in every sisyphuslabs repository
// that carries the guard; only the policy file differs.
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { POLICY } from "./workflow-runner-policy.ts";

/** The per-repository half of the guard; each entry that relaxes a rule carries its reason. */
export type RunnerPolicy = {
  /** A public repository: jobs reachable from fork PRs pick our runner only for same-repository events. */
  readonly public: boolean;
  /** Secret names that sign, publish or deploy; a job reading one is a key job. */
  readonly keySecrets: readonly string[];
  /** Every other secret a workflow reads, with why it may sit next to compute. */
  readonly plainSecrets: Readonly<Record<string, string>>;
  /** GITHUB_TOKEN write scopes that publish in this repository (e.g. contents for GitHub releases). */
  readonly keyWriteScopes: readonly string[];
  /** `file.yml#job` key jobs that stay off GitHub-hosted runners, with the reason. */
  readonly keyJobsOffHosted: Readonly<Record<string, string>>;
  /** `file.yml#job` jobs without a key that may still use a GitHub-hosted label, with the reason. */
  readonly hostedJobs: Readonly<Record<string, string>>;
};

const HOSTED_LABEL = /(?:^|[^.\w-])((?:ubuntu|macos|windows)-[\w.-]+)/gi;
const OWN_LABEL = /\b(?:instabox-[\w-]+|blacksmith-[\w-]+|self-hosted)\b/i;
const SECRET = /\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)/g;
// A same-repository test in a runner expression: PRs from forks fall back to the hosted label.
const FORK_CHECK = /head(?:_repository|\.repo)\.full_name\s*==\s*github\.repository/;
const FORK_EVENTS = new Set(["pull_request", "pull_request_target", "issue_comment", "workflow_run"]);
// What a key job may not do: install dependencies, build, test, lint or run a package-manager tool.
const BUILD_STEP =
  /\b(?:bun|npm|pnpm|yarn)\s+(?:install|ci|i|add)\b|\b(?:bun|npm|pnpm|yarn)\s+run\s+(?:check|test|build|typecheck|lint|fmt)\b|\bbun\s+(?:test|build|lint|fmt)\b|\b(?:npx|bunx)\s|\b(?:cargo|go)\s+(?:build|test)\b|\bdocker\s+build\b/;
const MAX_KEY_STEPS = 10;
export const POLICY_FILE = "scripts/workflow-runner-policy.ts";

type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const record = (value: unknown): Fields => (isFields(value) ? value : {});

function triggers(on: unknown): string[] {
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.filter((event): event is string => typeof event === "string");
  return Object.keys(record(on));
}

function writeScopes(permissions: unknown): Set<string> {
  if (permissions === "write-all") return new Set(["*"]);
  return new Set(
    Object.entries(record(permissions))
      .filter(([, level]) => level === "write")
      .map(([scope]) => scope),
  );
}

function secretNames(value: unknown): Set<string> {
  const names = new Set<string>();
  for (const match of JSON.stringify(value ?? null).matchAll(SECRET)) {
    const name = (match[1] ?? "").toUpperCase();
    if (name !== "GITHUB_TOKEN") names.add(name);
  }
  return names;
}

const steps = (job: Fields): Fields[] => {
  const list = job["steps"];
  return Array.isArray(list) ? list.map(record) : [];
};

const stepLabel = (step: Fields, index: number): string => {
  const name = step["name"];
  return typeof name === "string" ? name : `step ${index + 1}`;
};

const jobsOf = (workflow: Fields): [string, Fields][] =>
  Object.entries(record(workflow["jobs"])).map(([id, job]) => [id, record(job)]);

/** Every problem in one workflow file, each prefixed with `file` and the job id. */
export function workflowErrors(file: string, text: string, policy: RunnerPolicy = POLICY): string[] {
  const workflow = record(Bun.YAML.parse(text));
  const events = triggers(workflow["on"]);
  const forkReachable = policy.public && events.some((event) => FORK_EVENTS.has(event));
  const keySecrets = new Set(policy.keySecrets.map((name) => name.toUpperCase()));
  const plainSecrets = new Set(Object.keys(policy.plainSecrets).map((name) => name.toUpperCase()));
  const errors: string[] = [];
  for (const [id, job] of jobsOf(workflow)) {
    const where = `${file}: job ${id}`;
    const key = `${file.replace(/^\.github\/workflows\//, "")}#${id}`;
    const secrets = new Set([...secretNames(job), ...secretNames(workflow["env"])]);
    for (const name of secrets)
      if (!keySecrets.has(name) && !plainSecrets.has(name))
        errors.push(
          `${where} reads secret ${name}, which ${POLICY_FILE} classifies as neither a key nor a plain secret`,
        );
    const scopes = writeScopes(job["permissions"] ?? workflow["permissions"]);
    const keyScopes = policy.keyWriteScopes.filter((scope) => scopes.has(scope) || scopes.has("*"));
    const keys = [...secrets].filter((name) => keySecrets.has(name));
    const isKeyJob = keys.length > 0 || keyScopes.length > 0;
    const reusable = job["uses"];
    if (typeof reusable === "string") {
      if (isKeyJob) errors.push(`${where} hands a key to reusable workflow ${reusable}; call the key step directly`);
      continue;
    }
    const selection = JSON.stringify([job["runs-on"] ?? null, record(job["strategy"])["matrix"] ?? null]);
    const hosted = [...new Set([...selection.matchAll(HOSTED_LABEL)].map((match) => match[1] ?? ""))];
    const own = OWN_LABEL.test(selection);
    const forkFallback = policy.public && own && FORK_CHECK.test(selection);
    const what = [...keys, ...keyScopes.map((scope) => `${scope}: write`)].join(", ");
    if (isKeyJob) {
      if (own || hosted.length === 0) {
        if (policy.keyJobsOffHosted[key] === undefined)
          errors.push(`${where} holds ${what} on a non-hosted runner; move the key step to its own ubuntu-latest job`);
      } else {
        const all = steps(job);
        if (all.length > MAX_KEY_STEPS)
          errors.push(
            `${where} holds ${what} in ${all.length} steps (limit ${MAX_KEY_STEPS}); keep the key job minimal`,
          );
        all.forEach((step, index) => {
          const run = step["run"];
          if (typeof run === "string" && BUILD_STEP.test(run))
            errors.push(
              `${where} holds ${what} and builds or tests in "${stepLabel(step, index)}"; do that on our runners`,
            );
        });
      }
    } else if (hosted.length > 0 && !forkFallback && policy.hostedJobs[key] === undefined) {
      for (const label of hosted) errors.push(`${where} requests GitHub-hosted runner ${label} without a key`);
    }
    if (forkReachable && own && !forkFallback)
      errors.push(`${where} runs on our runner for fork-reachable events; select it with a same-repository check`);
  }
  return errors;
}

/** Allow-list entries in `policy` that no workflow job in `root` matches any more. */
async function staleEntries(root: string, files: string[], policy: RunnerPolicy): Promise<string[]> {
  const jobs = new Set<string>();
  for (const name of files) {
    const workflow = record(Bun.YAML.parse(await readFile(join(root, ".github/workflows", name), "utf8")));
    for (const [id] of jobsOf(workflow)) jobs.add(`${name}#${id}`);
  }
  return [...Object.keys(policy.keyJobsOffHosted), ...Object.keys(policy.hostedJobs)]
    .filter((entry) => !jobs.has(entry))
    .map((entry) => `${POLICY_FILE}: ${entry} names no workflow job; remove the entry`);
}

export async function workflowRunnerErrors(root: string, policy: RunnerPolicy = POLICY): Promise<string[]> {
  const dir = join(root, ".github/workflows");
  const files = (await readdir(dir)).filter((name) => /\.ya?ml$/.test(name)).toSorted();
  const errors: string[] = [];
  for (const name of files)
    errors.push(...workflowErrors(`.github/workflows/${name}`, await readFile(join(dir, name), "utf8"), policy));
  errors.push(...(await staleEntries(root, files, policy)));
  return errors;
}

if (import.meta.main) {
  const errors = await workflowRunnerErrors(resolve(import.meta.dir, ".."));
  for (const error of errors) console.error(error);
  if (errors.length > 0) {
    console.error(
      `Compute runs on InstaBox, Blacksmith or self-hosted labels; signing, publish and deploy keys run in a minimal ubuntu-latest job. Exceptions need a reason in ${POLICY_FILE}.`,
    );
    process.exit(1);
  }
  console.log("workflow runners: compute on our runners, keys in minimal hosted jobs");
}

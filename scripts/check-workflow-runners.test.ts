import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type RunnerPolicy, workflowErrors, workflowRunnerErrors } from "./check-workflow-runners.ts";

const policy: RunnerPolicy = {
  public: false,
  keySecrets: ["DEPLOY_TOKEN"],
  plainSecrets: { READ_TOKEN: "read-only" },
  keyWriteScopes: ["contents"],
  keyJobsOffHosted: { "w.yml#on-our-runner": "reason" },
  hostedJobs: { "w.yml#allowed": "reason" },
};
const open = { ...policy, public: true };
const workflow = (job: string, on = "push", id = "a") =>
  `on: ${on}\njobs:\n  ${id}:\n${job}\n    steps:\n      - run: true\n`;
const errors = (text: string, p: RunnerPolicy = policy) => workflowErrors(".github/workflows/w.yml", text, p);

test.each([
  ["a plain label", "    runs-on: ubuntu-latest", "ubuntu-latest"],
  ["a pinned image", "    runs-on: ubuntu-24.04", "ubuntu-24.04"],
  ["a label in a list", "    runs-on: [macos-15]", "macos-15"],
  ["an expression fallback", "    runs-on: ${{ vars.RUNNER || 'windows-latest' }}", "windows-latest"],
  ["an object form", "    runs-on:\n      labels: [ubuntu-latest-4-cores]", "ubuntu-latest-4-cores"],
  [
    "a matrix value",
    "    runs-on: ${{ matrix.os }}\n    strategy:\n      matrix:\n        os: [instabox-medium, ubuntu-latest]",
    "ubuntu-latest",
  ],
])("rejects %s on a job without a key", (_, job, label) => {
  expect(errors(workflow(job))).toEqual([
    `.github/workflows/w.yml: job a requests GitHub-hosted runner ${label} without a key`,
  ]);
});

test.each([
  ["InstaBox", "    runs-on: instabox-medium"],
  ["Blacksmith", "    runs-on: blacksmith-4vcpu-ubuntu-2404"],
  ["self-hosted", "    runs-on: [self-hosted, staging-deploy]"],
])("allows compute on %s", (_, job) => {
  expect(errors(workflow(job))).toEqual([]);
});

test("a hosted job without a key passes only with a written reason", () => {
  expect(errors(workflow("    runs-on: ubuntu-latest", "push", "allowed"))).toEqual([]);
});

test("a key secret on our runner is refused unless the policy names the job", () => {
  const job = "    runs-on: instabox-small\n    env:\n      T: ${{ secrets.DEPLOY_TOKEN }}";
  expect(errors(workflow(job))).toEqual([
    ".github/workflows/w.yml: job a holds DEPLOY_TOKEN on a non-hosted runner; move the key step to its own ubuntu-latest job",
  ]);
  expect(errors(workflow(job, "push", "on-our-runner"))).toEqual([]);
});

test("a key write scope makes a key job", () => {
  const job = "    runs-on: instabox-small\n    permissions:\n      contents: write";
  expect(errors(workflow(job))).toEqual([
    ".github/workflows/w.yml: job a holds contents: write on a non-hosted runner; move the key step to its own ubuntu-latest job",
  ]);
});

test("a minimal hosted key job passes; one that installs or tests does not", () => {
  const head = "    runs-on: ubuntu-latest\n    environment: prod\n    env:\n      T: ${{ secrets.DEPLOY_TOKEN }}";
  const minimal = `on: push\njobs:\n  a:\n${head}\n    steps:\n      - uses: actions/download-artifact@x\n      - run: sha256sum -c sums\n      - run: ./publish.sh\n`;
  expect(errors(minimal)).toEqual([]);
  for (const run of [
    "bun install --frozen-lockfile",
    "bun run check",
    "bun lint --no-script",
    "bun fmt --no-script --check",
    "bun test",
    "npm ci",
    "bunx wrangler deploy",
  ]) {
    const grown = minimal.replace("./publish.sh", run);
    expect(errors(grown)).toEqual([
      `.github/workflows/w.yml: job a holds DEPLOY_TOKEN and builds or tests in "step 3"; do that on our runners`,
    ]);
  }
});

test("every secret must be classified", () => {
  const job =
    "    runs-on: instabox-small\n    env:\n      A: ${{ secrets.READ_TOKEN }}\n      B: ${{ secrets.NEW_TOKEN }}\n      C: ${{ secrets.GITHUB_TOKEN }}";
  expect(errors(workflow(job))).toEqual([
    ".github/workflows/w.yml: job a reads secret NEW_TOKEN, which scripts/workflow-runner-policy.ts classifies as neither a key nor a plain secret",
  ]);
});

test("a key handed to a reusable workflow is refused", () => {
  const text =
    "on: push\njobs:\n  call:\n    uses: ./.github/workflows/other.yml\n    secrets:\n      t: ${{ secrets.DEPLOY_TOKEN }}\n";
  expect(errors(text)).toEqual([
    ".github/workflows/w.yml: job call hands a key to reusable workflow ./.github/workflows/other.yml; call the key step directly",
  ]);
  expect(errors("on: push\njobs:\n  call:\n    uses: ./.github/workflows/other.yml\n")).toEqual([]);
});

test("a public repository keeps fork PRs on hosted runners", () => {
  const fork =
    "    runs-on: ${{ (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && 'instabox-medium' || 'ubuntu-latest' }}";
  expect(errors(workflow(fork, "[push, pull_request]"), open)).toEqual([]);
  expect(errors(workflow("    runs-on: instabox-medium", "[push, pull_request]"), open)).toEqual([
    ".github/workflows/w.yml: job a runs on our runner for fork-reachable events; select it with a same-repository check",
  ]);
  expect(errors(workflow("    runs-on: instabox-medium", "push"), open)).toEqual([]);
  // The fork fallback counts only in a public repository.
  expect(errors(workflow(fork, "[push, pull_request]"))).toEqual([
    ".github/workflows/w.yml: job a requests GitHub-hosted runner ubuntu-latest without a key",
  ]);
});

test("an exception that names no workflow job is refused", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-policy-"));
  try {
    await mkdir(join(root, ".github/workflows"), { recursive: true });
    await writeFile(join(root, ".github/workflows/w.yml"), workflow("    runs-on: ubuntu-latest", "push", "allowed"));
    expect(await workflowRunnerErrors(root, policy)).toEqual([
      "scripts/workflow-runner-policy.ts: w.yml#on-our-runner names no workflow job; remove the entry",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("this repository's workflows follow the runner and key policy", async () => {
  expect(await workflowRunnerErrors(resolve(import.meta.dir, ".."))).toEqual([]);
});

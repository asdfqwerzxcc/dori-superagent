// dori-superagent's half of scripts/check-workflow-runners.ts: which secrets are keys, and every reasoned exception.
// This fork keeps every CI job on GitHub-hosted runners because it has no InstaBox or Blacksmith runners provisioned.
import type { RunnerPolicy } from "./check-workflow-runners.ts";

export const POLICY: RunnerPolicy = {
  public: true,
  keySecrets: [],
  plainSecrets: {},
  keyWriteScopes: [],
  keyJobsOffHosted: {},
  hostedJobs: {
    "ci.yml#check": "fork keeps CI on GitHub-hosted runners because InstaBox runners are not provisioned for this fork",
    "ci.yml#save-hook-omo-e2e":
      "fork-only omo write-hook e2e job stays on GitHub-hosted ubuntu-latest for the same reason",
    "ci.yml#test-macos":
      "fork keeps CI on GitHub-hosted runners because InstaBox runners are not provisioned for this fork",
    "ci.yml#e2e-herdr":
      "fork keeps CI on GitHub-hosted runners because InstaBox runners are not provisioned for this fork",
    "ci.yml#e2e-hc":
      "fork keeps CI on GitHub-hosted runners because InstaBox runners are not provisioned for this fork",
  },
};

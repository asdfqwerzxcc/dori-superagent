# Lane brief: fix-flaky-login

Placement: web

Goal: the login test in tests/auth/login.test.ts fails about 1 run in 20. Find why and fix the cause, not the symptom.

Inputs: CI runs of the last week; the test file; src/auth/session.ts.

Deliverable: one PR that fixes the root cause, with a test that fails before the fix and passes after.

Stop condition: the PR is open, its checks are green, and you have sent READY with the PR link as evidence.

Constraints: no retries or longer timeouts as the fix; do not touch unrelated tests.

QA triage: every finding must include this line before a fix lane is opened. Choose one location and name the
authoritative owner in the reason:

`Fix location: web | engine | server | app:vault | app:bridge | app:confirm; Why: <root cause and owner>`

For example: `Fix location: engine; Why: the engine's key-login contract cannot accept the optional endpoint.`

An `app:*` finding must explain why the fix belongs in the vault, a thin native bridge, or a destructive or
permission confirmation. Where QA saw the failure does not decide where to fix it. Keep `Placement: none` on a
QA-only brief; classify each finding separately and copy the chosen location and reason into its fix brief.
For an engine or server fix, retain `Fix location:` and use `Placement: none` for the product placement gate.

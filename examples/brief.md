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

Copy the following QA sections into every QA brief. Fill expected values directly in the brief,
including provider names; do not send the lane to another lane's notes to discover them. Use `not applicable`
with a reason for a component the scenario does not use.

## QA runtime record

Before judging any result, record what is actually running. Repeat this record immediately before the final
report; if anything changed, identify which results belong to each runtime.

| Component | Expected | Observed signal and evidence |
|---|---|---|
| App | Version, build commit and artifact SHA-256 | Installed version and running executable path |
| Background service | Version and executable path | Running process version, PID, executable path and start time |
| Service manager | launchd label or systemd unit and target user | State and managed PID from launchd/systemd, matched to the service process |
| Staging web | Commit expected to be served | Commit actually served by the app's web endpoint and the signal used to read it |

Use existing version records, service state and build ledgers. A process start time alone does not identify
the active service. An unknown or mismatched component prevents a pass for that runtime.

## QA deciding signals

Every claim in a QA report must name the signal read, its observed value and its evidence location. Mark an
unverified cause as a hypothesis. Before asking the owner to unlock a screen, restart an app or take another
action, the lead must read the deciding signal itself.

| Claim | Deciding signal |
|---|---|
| Screen is locked | Session lock flag; on macOS, `CGSSessionScreenIsLocked` from `ioreg IOConsoleUsers`. A frontmost app name cannot decide this. |
| Service switched | App log's `switched` entry plus launchd's managed PID and executable path (systemd's managed PID and path on Linux). |
| Extension loaded | Bundled extension code path in the running app; a browser's extensions list cannot establish absence. |
| Window recovered automatically | The window actually redrew, accepts interaction and retains its prior state, including model sign-in. A recovery log line alone cannot establish a pass. |

## QA sensitive screens

Before a screenshot, full accessibility-tree read or full-text read on any screen, read only its heading through
a heading-role/title query and check it against the sensitive list below. Do not fetch the full tree or text and
filter it afterward. Repeat this check after every navigation, dialog or screen change. If the heading is missing,
unrecognized or insufficient to classify the screen, keep access restricted to button and heading roles/titles.

Sensitive screens include:

- Sign-in and device approval screens.
- Confirmation-code screens, including codes displayed outside an input.
- Recovery-phrase screens, explicitly the new Dori screen immediately after selecting "대화 시작하기":
  it displays the 24-word recovery phrase.
- Passkey prompts.
- Invite screens and conversations showing invite links.

On these screens, take no screenshots and read only button and heading roles/titles. Never read text values,
input values, static/body text, recovery words, codes, passkey material or invite URLs. New-Dori onboarding after
"대화 시작하기", and conversations that may contain invite links, remain sensitive even if their headings look
ordinary. Screenshots are allowed only after the heading check identifies an allowed screen, such as settings,
model cards or conversation lists, and the scenario contains no sensitive content.

## QA exposure report

If a screenshot or tool read exposes sensitive content, stop captures and broad reads immediately. Report the
slip to the lead with `dori report <lane> --status waiting --text '<safe incident summary>'`. Include the UTC
time, machine, lane, screen type, operation, affected transcript/tool-call or file location, and containment
already completed. Never repeat the secret or attach the capture. A transcript exposure is reportable even
when no file was saved and nothing reached Slack.

Delete only captures created by this lane; do not claim that removing a file erases a transcript. Ask the lead
to arrange revocation or replacement of exposed credentials, invite links or the test Dori. Record what remains
exposed and wait for the lead's disposition before resuming the affected QA.

## QA Slack cleanup

If a QA Dori joined Slack, leave its joined channels, sign it out and deactivate it before deleting the Dori.
Record each cleanup result. If a step is blocked, report the blocker to the lead and keep the Dori until cleanup
can finish.

## Real-machine pass

A QA brief that runs a desktop build on a real machine must end with this record. A build reaches
the owner only through `dori build handoff`, which refuses without a complete pass for the same version, commit,
platform and artifact SHA-256. Lab and release files can share a commit; record the hash of the file actually tested.
Record what passed, even when something failed, so the hand-off says what is missing:

`dori build pass <version> --commit <commit sha> --platform mac|linux|windows --machine <machine> --sha256 <tested file sha256> --passed install,service,new-dori,first-answer --service-path <process path the service manager runs> --evidence <notes file>`

List in `--passed` only the checks you saw pass on this exact build: installed, background service running under the
service manager from the new build's process path, a new Dori created, and its first answer.

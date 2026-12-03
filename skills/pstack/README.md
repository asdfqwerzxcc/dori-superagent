# pstack (vendored)

Agent Skills by Lauren Tan (@poteto) — https://github.com/cursor/plugins/tree/main/pstack, mirrored at
https://github.com/backnotprop/pstack. MIT, see `LICENSE` in this folder.

Vendored 2026-12-03 at pstack v0.15.50 (59 skills) so every machine that clones this repo has the same
set. Skills load on demand: only each `SKILL.md` description is visible until a task matches it, so the
always-on cost is the description lines, not the bodies.

Useful entries for this harness (see the lead's digest):
- `reframe` — the expert words for what you are building (also installed standalone at ~/.agents/skills/reframe)
- `technical-writing` — Diátaxis + Google developer style + STE
- `benchmark-checklist` — vet a performance number before reporting it
- `create-verification-skill` — build a project-local verification skill with a feature map
- `blast-radius` — prove what a change could break outside the diff
- `correct` — turn a repeated correction into structure
- `why` — pull the rationale out of commits and PR discussion
- `principle-guard-the-context-window`, `principle-separate-before-serializing-shared-state`

Naming: our own `~/.agents/skills/unslop` is a UI redesign skill and is unrelated to pstack's prose
`unslop`; the mirrored copy here is named `prose-unslop` in ~/.agents/skills to avoid the collision.

Subagents: the two real agents live at pstack's repo root (`agents/poteto-agent.md`, `agents/comment-sicko.md`)
and are not vendored here; the per-skill `agents/openai.yaml` files are Codex invocation stubs, not subagents.

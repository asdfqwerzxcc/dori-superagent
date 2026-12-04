# Prose audit — the "delete the prose, keep only what pays" protocol

Lee pasted this prompt on 2026-12-04 as a **reference to reuse later**, not a job for today:
"이 저장소의 에이전트가 읽는 모든 비정형 텍스트(AGENTS.md, 스킬, 커서 규칙, 아키텍처/명세 마크다운 문서)를 감사하고, 가능한 한 많은 부분을 실행 가능한 코드, 타입, 린트, 테스트로 대체하세요. 그런 다음 어떤 텍스트가 실제로 컨텍스트 윈도우를 차지할 가치가 있는지 실증적으로 입증하세요."

## The four phases it asks for

1. **Inventory.** List every document, rule and skill file an agent reads, with its byte size. Classify each claim as: repeats code or types (delete); mechanically enforceable (convert to linter, compiler check, typed API or test, then delete the prose); irreducible judgment (keep only if concise).
2. **Clean and enforce.** Move enforceable rules into CI/lint/tests **first**, delete the now-useless prose, then shrink the root instruction to what automated checks cannot catch.
3. **Blind removal evaluation.** Pick one or two representative real tasks with objective scoring. Pre-register the decision rule (for example: "if the bigger text set's median is not at least 2 points higher than the smaller set, drop the bigger set"). Run 3 fresh isolated repetitions per condition on clean commits that differ only in the text under test: **A** full current instructions/skills, **B** domain-only instructions, **C** minimal root instructions (zero skills/extra docs). Audit transcripts for leakage - prove which files were actually opened versus merely present in the system prompt. Score blind: strip branch names, SHAs and notes; use a separate judge model plus automated probe tests.
4. **Scorecard.** Report never-opened docs/skills, where extra text helped or hurt, delete everything that failed the pre-registered rule, and turn recurring failure modes into tests or lint **rather than new prose**.

## How to run it against our harness (adaptation notes)

- Isolation: each repetition in its own worktree **and** its own `DORI_HOME`, so lane history and memory never leak between conditions.
- Never modify product code to make a condition look better; the only variable is the text under test.
- Automated probes are the primary score; the judge model only breaks ties or explains. Disagreement triggers a re-run, not a decision.
- Land in stages: enforce → delete → re-measure, with a rollback commit at each boundary.
- Output lives at `docs/prose-audit/<date>.md`: inventory table with byte sizes, per-condition scores, transcript-open vs prompt-present evidence, and the deletion list.

## Why it is worth keeping as reference

Our own instruction surface has grown a lot (agreements, skills, prompts, briefs). This protocol is the honest way to ask "which of these lines still earn their context?" - and it insists on measurement instead of taste.

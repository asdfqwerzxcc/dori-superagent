type Verdict = "CLEAR" | "BLOCK";
type VerdictScan = { kind: "none" } | { kind: "verdict"; verdict: Verdict };

/**
 * How much of the end of a reviewer's output may decide: the pane's bottom, not its history. A reviewer that quotes its
 * prompt or an earlier verdict higher up cannot be read as answering with it.
 */
export const VERDICT_TAIL_LINES = 80;

/** The original contract: a column-zero line, trailing rationale allowed (`VERDICT: CLEAR — 4 LOW findings`). */
const PLAIN_VERDICT = /^VERDICT:\s*(CLEAR|BLOCK)(?![A-Za-z0-9])(?![_-][A-Za-z0-9])/;

/** The incident's shape: nothing but the verdict once markdown emphasis and backticks are removed. */
const EMPHASISED_VERDICT = /^VERDICT\s*:\s*(CLEAR|BLOCK)$/;

/** A bullet, list, or blockquote marker never introduces a verdict, even when its mark could pass as emphasis. */
const MARKER = /^\s*(?:[-+]|\*|\d+[.)]|>)\s/;

/** One line as an answer: column zero, outside a fence, and one of the two accepted shapes. */
function verdictOf(raw: string): Verdict | undefined {
  if (MARKER.test(raw) || /^\s/.test(raw)) return undefined;
  const plain = PLAIN_VERDICT.exec(raw);
  if (plain !== null) return plain[1] as Verdict;
  const emphasis = EMPHASISED_VERDICT.exec(raw.replace(/[`*_]/g, "").trim());
  return emphasis !== null && /[`*_]/.test(raw) ? (emphasis[1] as Verdict) : undefined;
}

/**
 * The verdict is the answer's last non-empty line, inside the last `tailLines` lines. Everything above is scrollback:
 * an echoed prompt, a quoted earlier verdict or a reviewer's own reasoning can never decide, and a reviewer that puts
 * anything after its verdict has not answered — that is a verdict-less turn, which the caller restarts once and then
 * records as failed rather than guessing.
 */
export function scanVerdicts(stdout: string, tailLines = VERDICT_TAIL_LINES): VerdictScan {
  const all = stdout.split(/\r?\n/);
  const window = Number.isFinite(tailLines) && tailLines > 0 ? all.slice(-Math.max(1, tailLines)) : all;
  let fence: string | undefined;
  let answer: string | undefined;
  for (const raw of window) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(raw)?.[1];
    if (mark) {
      // A fence closes only on the same marker character with at least the opening run's length.
      if (fence === undefined) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length) fence = undefined;
      continue;
    }
    if (raw.trim() === "") continue;
    answer = fence === undefined ? raw : undefined;
  }
  const verdict = answer === undefined ? undefined : verdictOf(answer);
  return verdict === undefined ? { kind: "none" } : { kind: "verdict", verdict };
}

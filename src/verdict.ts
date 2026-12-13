type Verdict = "CLEAR" | "BLOCK";
type VerdictScan = { kind: "none" } | { kind: "verdict"; verdict: Verdict };

/** The original contract: a column-zero line, trailing rationale allowed (`VERDICT: CLEAR — 4 LOW findings`). */
const PLAIN_VERDICT = /^VERDICT:\s*(CLEAR|BLOCK)(?![A-Za-z0-9])(?![_-][A-Za-z0-9])/;

/** The incident's shape: nothing but the verdict once markdown emphasis and backticks are removed. */
const EMPHASISED_VERDICT = /^VERDICT\s*:\s*(CLEAR|BLOCK)$/;

/** A bullet, list, or blockquote marker never introduces a verdict, even when its mark could pass as emphasis. */
const MARKER = /^\s*(?:[-+]|\*|\d+[.)]|>)\s/;

/** An opening or closing code fence, by the run's character and length. */
const FENCE = /^\s*(`{3,}|~{3,})/;

/** One line as an answer: column zero and one of the two accepted shapes. */
function verdictOf(raw: string): Verdict | undefined {
  if (MARKER.test(raw) || /^\s/.test(raw)) return undefined;
  const plain = PLAIN_VERDICT.exec(raw);
  if (plain !== null) return plain[1] as Verdict;
  const emphasis = EMPHASISED_VERDICT.exec(raw.replace(/[`*_]/g, "").trim());
  return emphasis !== null && /[`*_]/.test(raw) ? (emphasis[1] as Verdict) : undefined;
}

/**
 * Whether the line at `at` sits inside a fenced block, from the fence marks in every line above it. The state is taken
 * from the top of the output, never from a window: a fence opened far above the answer is still open, and reading only
 * the last lines would take a quoted verdict inside it for an answer.
 */
function insideFence(lines: readonly string[], at: number): boolean {
  const open: { ch: string; len: number }[] = [];
  for (let i = 0; i < at; i++) {
    const mark = FENCE.exec(lines[i] ?? "")?.[1];
    if (mark === undefined) continue;
    const top = open.at(-1);
    if (top === undefined) open.push({ ch: mark[0]!, len: mark.length });
    else if (mark[0] === top.ch && mark.length >= top.len) open.pop();
  }
  return open.length > 0;
}

/**
 * The verdict is the answer's last non-empty line, and only when nothing but blank lines follows it and no fence stands
 * around it. Everything above is scrollback: an echoed prompt, a quoted earlier verdict or a reviewer's own reasoning
 * can never decide, and a reviewer that puts anything after its verdict has not answered — that is a verdict-less turn,
 * which the caller restarts once and then records as failed rather than guessing.
 */
export function scanVerdicts(stdout: string): VerdictScan {
  const lines = stdout.split(/\r?\n/);
  let last = lines.length - 1;
  while (last >= 0 && (lines[last] ?? "").trim() === "") last--;
  if (last < 0 || insideFence(lines, last)) return { kind: "none" };
  const verdict = verdictOf(lines[last]!);
  return verdict === undefined ? { kind: "none" } : { kind: "verdict", verdict };
}

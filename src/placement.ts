import { existsSync, readFileSync } from "node:fs";
import { Refusal } from "./refusal.ts";

const PLACEMENTS = ["web", "app:vault", "app:bridge", "app:confirm", "none"] as const;
const ALLOWED = "web | app:vault | app:bridge | app:confirm | none";

/**
 * Why a brief may not open a lane, or undefined when it says where the change lives: a `Placement:` line with one of
 * PLACEMENTS, and for an app:* placement a non-empty `Why app:` line. Shared by start, backlog add, import and the loop.
 */
export function placementProblem(text: string): string | undefined {
  const placement = /^Placement:[ \t]*(.*)$/m.exec(text)?.[1]?.trim();
  if (!placement)
    return (
      `the brief has no 'Placement:' line. Say in one line where the change lives.\n` +
      `Placement: ${ALLOWED}\n(none means no product code changes: QA, research, docs)`
    );
  if (!(PLACEMENTS as readonly string[]).includes(placement))
    return `'Placement: ${placement}' is not a value. Use one of: ${ALLOWED}`;
  if (placement.startsWith("app:") && !/^Why app:[ \t]*\S/m.test(text))
    return `Placement ${placement} also needs a 'Why app:' line: one line on why the change belongs in the app, not the web.`;
  return undefined;
}

/** The problem with a brief file's placement; a missing file is left to the caller's own "no brief file" check. */
export const briefPlacementProblem = (briefFile: string): string | undefined =>
  existsSync(briefFile) ? placementProblem(readFileSync(briefFile, "utf8")) : undefined;

export function requirePlacement(briefFile: string): void {
  const problem = briefPlacementProblem(briefFile);
  if (problem) throw new Refusal(problem);
}

/** The hourly loop's candidates whose brief passes the gate; each refusal becomes one finding in `findings`. */
export function placementReady<T extends { readonly id: string; readonly brief: string }>(
  items: readonly T[],
  findings: string[],
): T[] {
  return items.filter((item) => {
    const problem = briefPlacementProblem(item.brief);
    if (problem === undefined) return true;
    findings.push(`${item.id} needs Placement, not started: ${problem.replaceAll("\n", " ")} -> fix ${item.brief}`);
    return false;
  });
}

/**
 * The brief's own placement lines, copied verbatim from a source text: import moves them above the quoted issue body so
 * the lane gate reads them as the brief's voice, not as imported content.
 */
export const placementLines = (text: string): string[] => {
  const placement = /^Placement:[ \t]*(.*)$/m.exec(text)?.[1]?.trim();
  if (!placement) return [];
  const lines = [`Placement: ${placement}`];
  const why = /^Why app:[ \t]*(\S.*)$/m.exec(text)?.[1]?.trim();
  if (placement.startsWith("app:") && why !== undefined) lines.push(`Why app: ${why}`);
  return lines;
};

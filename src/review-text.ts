// How much of a lane brief the reviewer prompt carries, and where the lane contract begins.

/** A lane brief is capped so a huge brief cannot crowd out the reviewer's attention; the contract footer is kept whole. */
const BRIEF_CAP = 12_000;
const FOOTER_MARK = "## Lane rules (added by dori for lane ";
const ADDENDUM_MARK = "\n## Family addendum:";

/** The reviewer's contract: the rendered lane brief without the family addendum (procedural tuning, not the brief). */
export function laneContract(text: string): string {
  const at = text.indexOf(ADDENDUM_MARK);
  return (at < 0 ? text : text.slice(0, at)).trimEnd();
}

/** Cap the user brief but keep the lane contract `startLane` appends: the footer is the contract's final copy. */
export function capBrief(text: string): string {
  if (text.length <= BRIEF_CAP) return text;
  const at = text.lastIndexOf(FOOTER_MARK);
  if (at < 0) return `${text.slice(0, BRIEF_CAP)}\n... [brief truncated at ${BRIEF_CAP} characters]`;
  const body = text.slice(0, at).trimEnd();
  const footer = text.slice(at);
  const room = Math.max(0, BRIEF_CAP - footer.length);
  const kept =
    body.length <= room ? body : `${body.slice(0, room)}\n... [brief truncated; the lane contract follows unchanged]`;
  return `${kept}\n\n${footer}`;
}

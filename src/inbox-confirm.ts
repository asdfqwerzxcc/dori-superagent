// Confirms that an accepted inject reached the session as a turn. The pane's composer is never evidence: text sitting
// in the draft is exactly what a swallowed Enter leaves behind (the 2026-12-06 LEAD_PUSH failure).
import type { Deps } from "./harness.ts";
import { refText } from "./refs.ts";
import { composerDraft, outsideComposer } from "./runtime/screen.ts";
import type { SessionRef, SessionRuntime } from "./runtime/types.ts";
import type { ConfirmBaseline } from "./store-types.ts";

/** Re-reads of a just-injected message before it counts as unconfirmed, and the wait between them. */
const CONFIRM_ATTEMPTS = 6;
const CONFIRM_DELAY_MS = 250;
/** Recent rows a pane is read with: enough to hold the echo of a submitted message above omo's composer. */
const CONFIRM_LINES = 120;
/** A needle shorter than this matches too easily to prove anything, so a body of such lines confirms nothing. */
const MIN_NEEDLE = 4;
/** A needle longer than this is also searched by its head, in case a TUI cut the row where the pane ends. */
const NEEDLE_HEAD = 60;
const NEEDLES_MAX = 3;

/**
 * How a delivery is being confirmed, decided before the inject. `transcript`: the runtime named its session's own
 * transcript (omo-host), so the body must appear there as a turn. `pane`: any other runtime, so the body must appear
 * on the screen outside omo's composer.
 */
export type Confirmation = {
  readonly evidence: "transcript" | "pane";
  /** The body is now a turn, more often than before the inject. Never true from a draft or an unreadable source. */
  landed(): Promise<boolean>;
  /** The body is still sitting in the pane's composer: its Enter is missing, and only that may be retried. */
  pending(): Promise<boolean>;
  /** Why no read can prove anything now (the evidence is unreadable), or undefined while it can be read. */
  unreadable(): Promise<string | undefined>;
  /** False when the body has no needle at all: nothing can ever confirm it, so its batch is held instead of retried. */
  readonly confirmable: boolean;
  /** What this confirmation read before the inject, for a retry that must tell a late first copy from none at all. */
  readonly baseline?: ConfirmBaseline;
};

/**
 * Takes the baseline for confirming one inject, before it is typed. A runtime that exposes its own transcript is
 * confirmed from it; otherwise the pane is read, and only the rows above omo's composer count. One stderr line names
 * the source actually used, so a log shows why a delivery was believed.
 */
export async function beginConfirmation(
  d: Deps,
  rt: SessionRuntime,
  ref: SessionRef,
  body: string,
): Promise<Confirmation> {
  const needles = confirmationNeedles(body);
  const transcript = rt.transcript?.bind(rt);
  if (transcript !== undefined) {
    const before = countNeedles(await readTranscript(transcript, ref), needles);
    if (before !== undefined) {
      process.stderr.write(`dori: inbox ${refText(ref)} confirming delivery via session transcript\n`);
      return {
        evidence: "transcript",
        confirmable: needles.length > 0,
        baseline: { evidence: "transcript", needles, count: before },
        landed: () =>
          confirmed(d, async () => {
            const now = countNeedles(await readTranscript(transcript, ref), needles);
            return now !== undefined && now > before;
          }),
        // A host session has no draft to hold text: an unconfirmed inject there is queued again whole.
        pending: async () => false,
        unreadable: async () =>
          (await readTranscript(transcript, ref)) === undefined ? "the session transcript cannot be read" : undefined,
      };
    }
  }
  const before = await countOutsideComposer(rt, ref, needles);
  process.stderr.write(`dori: inbox ${refText(ref)} confirming delivery via pane, omo composer excluded\n`);
  return {
    evidence: "pane",
    confirmable: needles.length > 0,
    ...(before === undefined ? {} : { baseline: { evidence: "pane", needles, count: before } }),
    landed: () =>
      confirmed(d, async () => {
        // An unreadable baseline proves nothing: the inject stays unconfirmed rather than believed.
        if (before === undefined) return false;
        const now = await countOutsideComposer(rt, ref, needles);
        return now !== undefined && now > before;
      }),
    pending: async () => {
      const screen = await readPane(rt, ref);
      return screen !== undefined && draftHolds(composerDraft(screen), needles);
    },
    unreadable: async () => {
      const screen = await readPane(rt, ref);
      if (screen === undefined) return "the pane cannot be read";
      return outsideComposer(screen) === undefined ? "omo's composer box top is not on screen" : undefined;
    },
  };
}

/**
 * The body's lines worth searching for: whitespace-normalized, case-folded, at least `MIN_NEEDLE` long, and each said
 * once, so a repeated line ("ok", "ok") never becomes a needle that an old copy of it could satisfy. Longest first,
 * at most `NEEDLES_MAX`; an empty list means the body cannot confirm itself and the delivery stays unconfirmed.
 */
export function confirmationNeedles(body: string): readonly string[] {
  const lines = body
    .split("\n")
    .map(norm)
    .filter((line) => line !== "");
  const seen = new Map<string, number>();
  for (const line of lines) seen.set(line, (seen.get(line) ?? 0) + 1);
  const pool = [...new Set(lines.filter((line) => line.length >= MIN_NEEDLE && seen.get(line) === 1))];
  return pool.sort((a, b) => b.length - a.length).slice(0, NEEDLES_MAX);
}

/** Whitespace collapsed to one space and case folded: a TUI's wrapping never changes the words, only their rows. */
const norm = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

/** The head fallback is for a row a TUI cut at the pane's edge, where the whole needle can never appear. */
const shows = (row: string, needle: string): boolean =>
  row.includes(needle) || (needle.length > NEEDLE_HEAD && row.includes(needle.slice(0, NEEDLE_HEAD)));

export function countNeedles(text: string | undefined, needles: readonly string[]): number | undefined {
  if (text === undefined) return undefined;
  const seen = norm(text);
  let count = 0;
  for (const needle of needles) {
    // Occurrences, not the needle's presence: a second identical message must raise the count again.
    const whole = seen.split(needle).length - 1;
    const head = needle.length > NEEDLE_HEAD ? seen.split(needle.slice(0, NEEDLE_HEAD)).length - 1 : 0;
    count += Math.max(whole, head);
  }
  return count;
}

/**
 * Whether the evidence a failed attempt used now shows one more copy than its baseline: the late arrival a retry must
 * never duplicate. undefined when that evidence cannot be read now, which is doubt, not permission to type again.
 */
export async function lateCopy(
  rt: SessionRuntime,
  ref: SessionRef,
  baseline: ConfirmBaseline,
): Promise<boolean | undefined> {
  let now: number | undefined;
  if (baseline.evidence === "transcript") {
    const transcript = rt.transcript?.bind(rt);
    if (transcript !== undefined) now = countNeedles(await readTranscript(transcript, ref), baseline.needles);
  } else now = await countOutsideComposer(rt, ref, baseline.needles);
  return now === undefined ? undefined : now > baseline.count;
}

/** The pane's rows above the composer, searched for the needles; undefined when the pane cannot be read. */
async function countOutsideComposer(
  rt: SessionRuntime,
  ref: SessionRef,
  needles: readonly string[],
): Promise<number | undefined> {
  const screen = await readPane(rt, ref);
  if (screen === undefined) return undefined;
  const rows = outsideComposer(screen);
  if (rows === undefined) return undefined;
  // The rows are joined before searching so a message the TUI wrapped over several rows still matches whole.
  return countNeedles(rows.join("\n"), needles);
}

/** True only when every needle is in the draft: a partial draft must not be submitted by an Enter-only retry. */
const draftHolds = (draft: string, needles: readonly string[]): boolean => {
  if (needles.length === 0) return false;
  const text = norm(draft);
  return needles.every((needle) => shows(text, needle));
};

async function readPane(rt: SessionRuntime, ref: SessionRef): Promise<string | undefined> {
  try {
    return await rt.read(ref, CONFIRM_LINES);
  } catch {
    return undefined;
  }
}

async function readTranscript(
  transcript: NonNullable<SessionRuntime["transcript"]>,
  ref: SessionRef,
): Promise<string | undefined> {
  try {
    return (await transcript(ref, CONFIRM_LINES)).join("\n");
  } catch {
    return undefined;
  }
}

/** The first read that shows the landing wins; a slow redraw is waited out, and the last verdict stands. */
async function confirmed(d: Deps, check: () => Promise<boolean>): Promise<boolean> {
  const sleep = d.sleep ?? ((ms: number) => Bun.sleep(ms));
  for (let attempt = 0; attempt < CONFIRM_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(CONFIRM_DELAY_MS);
    if (await check()) return true;
  }
  return false;
}

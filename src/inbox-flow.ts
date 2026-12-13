// The inbox delivery flow's decision table: every event a flush sees — the gate's word, a submit result, what the
// runtime did with the body, the evidence a failed attempt left — maps to the next state here and nowhere else.
// `inbox-flow-run.ts` (queued → sending) and `inbox-flow-held.ts` (the held states) only observe the events and carry
// the decision out through the four ports declared below.
import type { Confirmation } from "./inbox-confirm.ts";
import type { AgentIdentity, AgentStatus, DeliverOutcome, SessionRef, SubmitResult } from "./runtime/types.ts";
import type { ConfirmBaseline, DeliveryAttempt, QueuedMessage } from "./store-types.ts";

// A session with no running agent (`shell`) is never ready: text typed into a bare shell runs as a command (#66).
// `error` waits like `blocked`: the agent needs a person before it reads anything.
const READY_TO_READ: readonly AgentStatus[] = ["idle", "done"];

/** `from` on the one notice a held batch owes the lead: a batch of notices itself never owes another. */
export const NOTICE_FROM = "dori-delivery";

/** The queue files: where messages wait between flushes, and the writes that change what waits there. */
export type InboxFiles = {
  /** The session this inbox was forwarded to by a migration, or undefined. */
  forwardOf(ref: SessionRef): SessionRef | undefined;
  /** True while a migration owns this session: its inbox is left alone. */
  migrating(ref: SessionRef): boolean;
  queued(ref: SessionRef): QueuedMessage[];
  /** True when an old inbox forwarded into `ref` still holds entries to merge. */
  forwardPending(ref: SessionRef): boolean;
  /** Merges old inboxes forwarded into `ref`; call it under `ref`'s inbox lock. */
  mergeForwarded(ref: SessionRef): void;
  /** Drops the batch (delivered) or marks it with the failed attempt; messages queued meanwhile stay. */
  save(ref: SessionRef, batch: readonly QueuedMessage[], attempt?: DeliveryAttempt): void;
  /** Takes the attempt mark off a batch the runtime never took: those messages are queued exactly as they were. */
  unmark(ref: SessionRef, batch: readonly QueuedMessage[]): void;
  /** Drops the owed-notice marker from every held entry that carried it: the notice went out. */
  noticeSent(ref: SessionRef, text: string): void;
};

/** One flush of a session at a time, across processes. */
export type InboxLock = { take(ref: SessionRef, now: number): (() => void) | undefined };

/** The readiness gate's word for the flow. `hold`: a readable screen with no composer, whatever the status says. */
export type InboxGate = {
  readonly status: AgentStatus;
  /** Readiness came from the screen while the runtime still says working: hc must gate its send on that word. */
  readonly fromBusy: boolean;
  readonly hold?: boolean;
};

/** The session: the readiness gate, the evidence a delivery is confirmed against, and the two ways text goes in. */
export type InboxEvidence = {
  /** The runtime's own name, for the notice a failed delivery owes. */
  kind(ref: SessionRef): string;
  gate(ref: SessionRef, waiting: number): Promise<InboxGate>;
  begin(ref: SessionRef, body: string): Promise<Confirmation>;
  lateCopy(ref: SessionRef, baseline: ConfirmBaseline): Promise<boolean | undefined>;
  deliver(ref: SessionRef, body: string, fromBusy: boolean): Promise<DeliverOutcome>;
  submitTyped(ref: SessionRef, into: AgentIdentity): Promise<SubmitResult>;
};

/** The lead's notice channel: one notice per held batch, owed until it went out. */
export type InboxNotice = {
  /** Every notice a held entry still owes, once per distinct text. */
  owed(ref: SessionRef, held: readonly QueuedMessage[]): Promise<void>;
  send(ref: SessionRef, text: string): Promise<void>;
};

export type FlushOutcome = "delivered" | "queued" | "no-agent" | "held";

/** What a flush of one session is allowed to know: the clock and the four ports. */
export type InboxFlow = {
  readonly now: () => number;
  readonly files: InboxFiles;
  readonly lock: InboxLock;
  readonly evidence: InboxEvidence;
  readonly notice: InboxNotice;
};

/** What the gate's word lets a batch do next. */
export type Move = "refuse" | "held" | "agent-left" | "wait" | "enter" | "send";

/**
 * The gate's switch. Gone is refused before the held check, so a gone session with only held messages says so instead of
 * delivery-ambiguous forever (#108). A screen with no composer takes nothing, whatever its word says, and an Enter-only
 * retry is gated by the draft check itself, so a typed batch keeps its one chance.
 */
export function move(gate: InboxGate, typed: number, queued: number): Move {
  if (gate.status === "gone") return "refuse";
  if (queued === 0) return "held";
  if (gate.status === "shell") return "agent-left";
  if (gate.hold === true && typed === 0) return "wait";
  if (!READY_TO_READ.includes(gate.status)) return "wait";
  return typed > 0 ? "enter" : "send";
}

export type SubmitNext = "no-agent" | "changed" | "verify";

/** The submit switch: what pressing Enter on typed text means for the batch. */
export function afterSubmit(result: SubmitResult): SubmitNext {
  switch (result) {
    case "wait":
      return "no-agent";
    case "changed":
      return "changed";
    case "submitted":
      return "verify";
  }
}

export type DeliveryNext =
  | { readonly kind: "settle"; readonly into?: AgentIdentity }
  | { readonly kind: "unmark"; readonly outcome: "no-agent" | "queued" }
  | { readonly kind: "record"; readonly failure: unknown; readonly into?: AgentIdentity };

/** The delivery switch: what a runtime's answer means for the batch, and what it carries into that state. */
export function afterDelivery(out: DeliverOutcome): DeliveryNext {
  switch (out.kind) {
    case "delivered":
      return { kind: "settle", ...(out.into === undefined ? {} : { into: out.into }) };
    case "no-agent":
      return { kind: "unmark", outcome: "no-agent" };
    case "not-ready":
      return { kind: "unmark", outcome: "queued" };
    case "typed":
      return { kind: "record", failure: out.failure, into: out.into };
    case "ambiguous":
      return { kind: "record", failure: out.failure };
  }
}

/** What an attempt was, where the text is, and what its evidence could be read for. */
export type AttemptFacts = {
  readonly confirmable: boolean;
  readonly into?: AgentIdentity;
  readonly pending: boolean;
  readonly unreadable?: string;
  readonly tried: boolean;
};

/** Why a failed attempt is held: the reason decides the mark (and the words) it is recorded with. */
export type HeldReason = "unconfirmable" | "left-input" | "unreadable" | "already-typed";

export type AttemptNext =
  | { readonly kind: "held"; readonly reason: HeldReason }
  | { readonly kind: "typed"; readonly into: AgentIdentity }
  | { readonly kind: "retry" };

/**
 * The failed-attempt switch. A body still in the draft keeps only its Enter (stays typed); typed text gone from the
 * input is held; a delivered body is typed once more while its evidence can be read, then held; unreadable evidence, or
 * a type a dead flush already made, is held at once; and a body with no needle can never prove itself, so it is held.
 */
export function afterUnconfirmed(f: AttemptFacts): AttemptNext {
  if (!f.confirmable) return { kind: "held", reason: "unconfirmable" };
  if (f.into !== undefined) return f.pending ? { kind: "typed", into: f.into } : { kind: "held", reason: "left-input" };
  if (f.unreadable !== undefined) return { kind: "held", reason: "unreadable" };
  if (f.tried) return { kind: "held", reason: "already-typed" };
  return { kind: "retry" };
}

/** What a retry found: a copy that arrived, a spent budget, doubt, or an empty baseline. */
export type RetryFacts = {
  readonly arrived: number;
  readonly total: number;
  readonly spent: boolean;
  readonly doubt: boolean;
};

/**
 * The retry switch, run before a retry types anything: a copy that arrived since the failed attempt settles the batch
 * instead of duplicating it; a `sending` record left by a dead flush counts as the attempt it was, and when that was the
 * budget's one retry the batch is held; unreadable evidence is doubt, never permission to type again. `send`: type once
 * more with a fresh baseline.
 */
export function afterRetry(f: RetryFacts): "delivered" | "queued" | "held" | "send" {
  if (f.arrived > 0) return f.arrived === f.total ? "delivered" : "queued";
  if (f.spent) return "held";
  return f.doubt ? "held" : "send";
}

/** The hand-offs a body gets: its first attempt, and the one retry the budget allows. */
export const attemptTries = (queued: readonly QueuedMessage[]): 1 | 2 =>
  queued.some((m) => m.attempt?.state === "retry" || m.attempt?.state === "sending") ? 2 : 1;

/** The notice a held batch owes the lead, or undefined when the batch is notices itself and must not notice again. */
export const noticeOwed = (batch: readonly QueuedMessage[], text: string): string | undefined =>
  batch.every((m) => m.from === NOTICE_FROM) ? undefined : text;

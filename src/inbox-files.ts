import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InboxFiles } from "./inbox-flow.ts";
import { refFromText, sameSession } from "./refs.ts";
import type { SessionRef } from "./runtime/types.ts";
import { migrating } from "./store-journal.ts";
import type { DeliveryAttempt, QueuedMessage } from "./store-types.ts";

// Inbox files: one JSONL queue per session. A herdr pane keeps the name it had before runtimes existed (`w1_p3.jsonl`),
// so queues written by an older binary drain; every other runtime is prefixed (`hc--t7.jsonl`). A `.forward` file beside
// an inbox (`w1_p3.jsonl.forward`, holding a ref) says that session moved: new messages go to the ref's inbox, and
// entries an older writer still appends to the old file are merged into it by the next flush.

const HC_PREFIX = "hc--";
const SUFFIX = ".jsonl";

export function inboxFile(root: string, ref: SessionRef): string {
  // A remote hc id (`<machine>/t7`) would otherwise name a subdirectory; `%2F` is safe on every filesystem we write to.
  const name = ref.runtime === "herdr" ? ref.id.replaceAll(":", "_") : `${HC_PREFIX}${ref.id.replaceAll("/", "%2F")}`;
  return join(root, "inbox", `${name}${SUFFIX}`);
}

function refOfFile(name: string): SessionRef {
  const stem = name.slice(0, -SUFFIX.length);
  return stem.startsWith(HC_PREFIX)
    ? { runtime: "hc", id: stem.slice(HC_PREFIX.length).replaceAll("%2F", "/") }
    : { runtime: "herdr", id: stem.replaceAll("_", ":") };
}

/** Every session that has an inbox file, empty or not. */
export const inboxRefs = (root: string): SessionRef[] =>
  readdirSync(join(root, "inbox"))
    .filter((f) => f.endsWith(SUFFIX))
    .map(refOfFile);

export function readQueue(path: string): QueuedMessage[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as QueuedMessage);
}

export const writeQueue = (path: string, msgs: readonly QueuedMessage[]): void =>
  writeFileSync(path, msgs.map((m) => `${JSON.stringify(m)}\n`).join(""));

export const appendQueue = (path: string, msg: QueuedMessage): void => appendFileSync(path, `${JSON.stringify(msg)}\n`);

/** The session this inbox was forwarded to, or undefined. */
export function forwardOf(root: string, ref: SessionRef): SessionRef | undefined {
  const marker = `${inboxFile(root, ref)}.forward`;
  if (!existsSync(marker)) return undefined;
  const text = readFileSync(marker, "utf8").trim();
  return text === "" ? undefined : refFromText(text);
}

/** The old inbox files whose `.forward` marker names `ref`. */
function forwardedInto(root: string, ref: SessionRef): string[] {
  const dir = join(root, "inbox");
  return readdirSync(dir)
    .filter((f) => f.endsWith(`${SUFFIX}.forward`))
    .map((f) => join(dir, f.slice(0, -".forward".length)))
    .filter((old) => {
      const to = readFileSync(`${old}.forward`, "utf8").trim();
      return to !== "" && sameSession(refFromText(to), ref);
    });
}

/** True when an old inbox forwarded into `ref` still holds entries to merge. */
export const forwardPending = (root: string, ref: SessionRef): boolean =>
  forwardedInto(root, ref).some((old) => readQueue(old).length > 0 || readQueue(`${old}.merging`).length > 0);

const keyOf = (m: QueuedMessage): string => `${m.at}\u0000${m.from}\u0000${m.text}`;

/** The queue-file port over one store, plus the three writes that change what waits there. */
export function inboxFiles(store: InboxFileStore): InboxFiles {
  return {
    forwardOf: (ref) => store.forwardOf(ref),
    migrating: (ref) => migrating(store.root, ref),
    queued: (ref) => store.queued(ref),
    forwardPending: (ref) => store.forwardPending(ref),
    mergeForwarded: (ref) => store.mergeForwarded(ref),
    save: (ref, batch, attempt) => saveBatch(store, ref, batch, attempt),
    unmark: (ref, batch) => unmarkBatch(store, ref, batch),
    noticeSent: (ref, text) => clearNoticeMark(store, ref, text),
  };
}

/** What the file port needs of the store: its root and the queue it keeps. */
type InboxFileStore = {
  readonly root: string;
  queued(ref: SessionRef): QueuedMessage[];
  saveInbox(ref: SessionRef, msgs: readonly QueuedMessage[]): void;
  forwardOf(ref: SessionRef): SessionRef | undefined;
  forwardPending(ref: SessionRef): boolean;
  mergeForwarded(ref: SessionRef): void;
};

/**
 * Re-reads the inbox and drops the batch (delivered) or marks it with the failed attempt; messages queued meanwhile stay.
 */
function saveBatch(
  store: InboxFileStore,
  ref: SessionRef,
  batch: readonly QueuedMessage[],
  attempt?: DeliveryAttempt,
): void {
  const left = [...batch];
  const rest = store.queued(ref).flatMap((m) => {
    const i = left.findIndex((b) => b.at === m.at && b.from === m.from && b.text === m.text);
    if (i < 0) return [m];
    left.splice(i, 1);
    return attempt === undefined ? [] : [{ ...m, attempt }];
  });
  store.saveInbox(ref, rest);
}

/** Takes the attempt mark off a batch the runtime never took: those messages are queued exactly as they were. */
function unmarkBatch(store: InboxFileStore, ref: SessionRef, batch: readonly QueuedMessage[]): void {
  const left = [...batch];
  store.saveInbox(
    ref,
    store.queued(ref).flatMap((m) => {
      const i = left.findIndex((b) => b.at === m.at && b.from === m.from && b.text === m.text);
      if (i < 0) return [m];
      left.splice(i, 1);
      const { attempt: _, ...fresh } = m;
      return [fresh];
    }),
  );
}

/** Drops the owed-notice marker from every held entry that carried it: the notice went out. */
function clearNoticeMark(store: InboxFileStore, ref: SessionRef, text: string): void {
  store.saveInbox(
    ref,
    store.queued(ref).map((m) => {
      if (m.attempt?.notice?.text !== text) return m;
      const { notice: _, ...attempt } = m.attempt;
      return { ...m, attempt };
    }),
  );
}

/**
 * Moves the entries of every old inbox forwarded into `ref` to the end of ref's inbox. Call it under ref's inbox lock.
 * The old file is renamed aside first, so an append that races the merge lands in a fresh old file for the next one;
 * an entry already in ref's inbox (a merge cut short after its append) is not added again.
 */
export function mergeForwarded(root: string, ref: SessionRef): void {
  const into = inboxFile(root, ref);
  for (const old of forwardedInto(root, ref)) {
    const aside = `${old}.merging`;
    for (let pass = 0; pass < 2; pass++) {
      if (!existsSync(aside)) {
        try {
          renameSync(old, aside);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") break;
          throw e;
        }
      }
      const seen = new Set(readQueue(into).map(keyOf));
      for (const m of readQueue(aside)) {
        if (seen.has(keyOf(m))) continue;
        seen.add(keyOf(m));
        appendQueue(into, m);
      }
      rmSync(aside, { force: true });
    }
  }
}

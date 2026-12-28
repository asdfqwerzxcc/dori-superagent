type Part = { type: "text"; text: string };
export type Message = {
  role: string;
  content: unknown;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  usage?: { totalTokens?: number; cacheRead?: number; cost?: { total?: number } };
};
export type Action = { action: string; key: string; note: string; offset: number };
type Output = { tool: string; body: string };
const visible = (value: unknown): value is Part =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  value.type === "text" &&
  "text" in value &&
  typeof value.text === "string" &&
  !("hidden" in value && value.hidden);
const textOf = (content: unknown) =>
  Array.isArray(content)
    ? content
        .filter(visible)
        .map((p) => p.text)
        .join("\n")
    : typeof content === "string"
      ? content
      : "";

function excerpt(body: string, query: string, start: number) {
  const at = query ? body.indexOf(query, start) : start;
  if (at < 0) return { status: "no_match" };
  const from = query ? Math.max(start, at - 100) : start;
  const end = Math.min(from + 6000, body.length);
  return { text: body.slice(from, end), from, next: end < body.length ? end : null };
}

export class WorkingView {
  private readonly folded = new Map<string, string>();
  private readonly undo: Map<string, string | undefined>[] = [];
  private outputs = new Map<string, Output>();
  private messages: readonly Message[] = [];
  private plan: { name: string; query: string; remaining: number } | undefined;
  private readonly retained = new Map<string, Output>();
  private held = 0;

  project(messages: Message[]) {
    const outputs = new Map<string, Output>();
    const counts = new Map<string, number>();
    for (const m of messages)
      if (m.role === "toolResult" && m.toolCallId) counts.set(m.toolCallId, (counts.get(m.toolCallId) ?? 0) + 1);
    const result = messages.map((m) => {
      const id = m.toolCallId;
      if (!id || m.role !== "toolResult") return m;
      if (
        counts.get(id) !== 1 ||
        m.isError ||
        !Array.isArray(m.content) ||
        !m.content.length ||
        !m.content.every(visible)
      ) {
        this.forget(id);
        return m;
      }
      const entry = { tool: m.toolName ?? "", body: textOf(m.content) };
      const prior = this.outputs.get(id) ?? this.retained.get(id);
      if (prior && (prior.body !== entry.body || prior.tool !== entry.tool)) this.forget(id);
      outputs.set(id, entry);
      const plan = this.plan;
      const tool = entry.tool.toLowerCase();
      if (!prior && plan && tool !== "dori_context" && (plan.name === "*" || tool === plan.name)) {
        if (!--plan.remaining) this.plan = undefined;
        if (this.retained.size < 32 && this.held + entry.body.length <= 2000000) {
          this.held += entry.body.length;
          this.retained.set(id, entry);
          this.folded.set(
            id,
            JSON.stringify({
              captured: id,
              length: entry.body.length,
              selection: plan.query ? excerpt(entry.body, plan.query, 0) : undefined,
            }),
          );
        }
      }
      const note = this.folded.get(id);
      return note === undefined ? m : { ...m, content: [{ type: "text", text: note }] };
    });
    for (const key of this.outputs.keys()) if (!outputs.has(key)) this.invalidate(key);
    this.outputs = outputs;
    this.messages = messages;
    return result;
  }

  private invalidate(key: string) {
    this.folded.delete(key);
    if (this.undo.some((change) => change.has(key))) this.undo.length = 0;
  }

  private forget(key: string) {
    this.invalidate(key);
    const old = this.retained.get(key);
    if (old) {
      this.held -= old.body.length;
      this.retained.delete(key);
    }
  }

  meter() {
    return {
      results: this.outputs.size,
      folded: this.folded.size,
      captured: this.retained.size,
      retainedChars: this.held,
      armed: this.plan?.remaining ?? 0,
    };
  }

  run({ action, key, note, offset }: Action): unknown {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof key !== "string" ||
      typeof note !== "string" ||
      note.length > 1200
    )
      return { status: "invalid_arguments" };
    if (action === "transcript") {
      const rows = this.messages.flatMap((m, turn): object[] => {
        if (m.role === "toolResult") return [{ turn, id: m.toolCallId, tool: m.toolName }];
        return m.role === "user" || m.role === "assistant" ? [{ turn, role: m.role, text: textOf(m.content) }] : [];
      });
      return excerpt(JSON.stringify(rows), note, offset);
    }
    if (action === "inspect") {
      const output = this.outputs.get(key) ?? this.retained.get(key);
      return output ? excerpt(output.body, note, offset) : { status: "unknown_result" };
    }
    if (action === "capture") {
      if (!key) {
        this.plan = undefined;
        return { status: "cancelled" };
      }
      if (offset > 32 || key.length > 128 || key.toLowerCase() === "dori_context")
        return { status: "invalid_arguments" };
      this.plan = { name: key.toLowerCase(), query: note, remaining: offset || 1 };
      return { status: "armed" };
    }
    if (action === "release") {
      if (!this.retained.has(key)) return { status: "not_retained" };
      this.forget(key);
      return { status: "released" };
    }
    if (action === "undo") {
      const last = this.undo.pop();
      if (!last) return { status: "no_change" };
      for (const [id, before] of last) {
        if (before === undefined) this.folded.delete(id);
        else this.folded.set(id, before);
      }
      return { status: "ok" };
    }
    if (action !== "fold" && action !== "restore") return { status: "unknown_action" };
    const ids = [...this.outputs.keys()];
    const at = ids.indexOf(key),
      count = offset || 1;
    if (at < 0 || count > 128 || at + count > ids.length || (action === "fold" && !note.trim()))
      return { status: "invalid_range" };
    const changes = new Map<string, string | undefined>();
    for (const id of ids.slice(at, at + count)) {
      changes.set(id, this.folded.get(id));
      if (action === "restore") this.folded.delete(id);
      else this.folded.set(id, JSON.stringify({ folded: id, note: id === key ? note : "See " + key }));
    }
    this.undo.push(changes);
    if (this.undo.length > 32) this.undo.shift();
    return { status: "ok", count };
  }
}

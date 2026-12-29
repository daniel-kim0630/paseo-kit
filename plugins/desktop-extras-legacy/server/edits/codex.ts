import { countLines, exactly, readPatch, type Counts } from "./count";
import { titleOf, type Edit, type Journal } from "./journal";
import { asObject, asString, parseJson, type LineParser } from "./log-file";

type Json = Record<string, unknown>;

export interface CodexJournal extends Journal {
  /** The threads of its subagents, which have their own logs. */
  children: Set<string>;
}

const MARKERS = [
  '"FileChange"',
  '"UserMessage"',
  '"SubAgentActivity"',
  '"CollabAgentToolCall"',
  '"patch_apply_end"',
  '"user_message"',
  '"task_started"',
  '"turn_context"',
  '"name":"apply_patch"',
  '"custom_tool_call_output"',
].map((marker) => Buffer.from(marker));

type Change = Counts & Pick<Edit, "path" | "movedFrom" | "kind">;

/** `{type: "add", …}`, or `{add: {…}}` in older logs. */
function readChange(path: string, value: unknown): Change | null {
  const raw = asObject(value);
  if (!raw) return null;
  const type = asString(raw.type) ?? ["add", "delete", "update"].find((name) => name in raw);
  const body = asObject(raw[type ?? ""]) ?? raw;
  const lines = countLines(typeof body.content === "string" ? body.content : "");
  if (type === "add") return { ...exactly(lines, 0), path, movedFrom: null, kind: "new" };
  if (type === "delete") return { ...exactly(0, lines), path, movedFrom: null, kind: "deleted" };
  if (type !== "update") return null;
  const counts = exactly(0, 0);
  for (const part of readPatch(asString(body.unified_diff) ?? "")) {
    counts.added += part.added;
    counts.removed += part.removed;
  }
  const target = asString(body.move_path);
  return { ...counts, path: target ?? path, movedFrom: target ? path : null, kind: "edited" };
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.map((part) => asString(asObject(part)?.text) ?? "").join("\n");
}

/** Reads a rollout log of Codex. */
export function createCodexJournal(): { state: CodexJournal; parse: LineParser } {
  const state: CodexJournal = { turns: [], edits: [], children: new Set() };
  /** The turn Codex is in, which starts before its message is logged. */
  let current: string | null = null;
  /** Turns whose edits are logged as such, so that the calls behind them are not counted again. */
  const reported = new Set<string | null>();
  /** Calls of `apply_patch` that have no result yet, for versions that log no edits. */
  const calls = new Map<string, Change[]>();

  function startTurn(text: string, turnId: string | null, at: number | null): void {
    const id = turnId ?? current ?? `message-${state.turns.length}`;
    // More messages can join a running turn.
    if (state.turns.at(-1)?.id !== id) state.turns.push({ id, at, title: titleOf(text) });
  }

  function add(changes: Change[], callId: string, turnId: string | null, at: number | null): void {
    const turn = turnId ?? state.turns.at(-1)?.id ?? null;
    for (const change of changes) {
      state.edits.push({ ...change, id: `${callId}:${change.path}`, at, turnId: turn });
    }
  }

  function readChanges(changes: unknown, callId: string, turnId: string | null, at: number | null) {
    if (!reported.has(turnId)) {
      reported.add(turnId);
      state.edits = state.edits.filter((edit) => edit.turnId !== turnId || turnId === null);
    }
    const read = Object.entries(asObject(changes) ?? {}).flatMap(
      ([path, value]) => readChange(path, value) ?? [],
    );
    add(read, callId, turnId, at);
  }

  function readItem(item: Json, turnId: string | null, at: number | null): void {
    if (item.type === "UserMessage") startTurn(textOf(item.content), turnId, at);
    else if (item.type === "FileChange" && item.status === "completed") {
      readChanges(item.changes, asString(item.id) ?? `${state.edits.length}`, turnId, at);
    } else if (item.type === "SubAgentActivity") {
      const child = asString(item.agent_thread_id);
      if (child) state.children.add(child);
    } else if (item.type === "CollabAgentToolCall" && Array.isArray(item.receiver_thread_ids)) {
      for (const child of item.receiver_thread_ids) if (asString(child)) state.children.add(child);
    }
  }

  return {
    state,
    parse(line) {
      if (!MARKERS.some((marker) => line.includes(marker))) return;
      const row = parseJson(line);
      const payload = asObject(row?.payload);
      if (!row || !payload) return;
      const time = Date.parse(asString(row.timestamp) ?? "");
      const at = Number.isNaN(time) ? null : time;
      const turnId = asString(payload.turn_id) ?? current;
      const callId = asString(payload.call_id) ?? "";
      if (row.type === "turn_context" || payload.type === "task_started") {
        current = turnId;
      } else if (payload.type === "item_completed") {
        const item = asObject(payload.item);
        if (item) readItem(item, turnId, at);
      } else if (payload.type === "user_message") {
        startTurn(asString(payload.message) ?? "", turnId, at);
      } else if (payload.type === "patch_apply_end") {
        if (payload.success === true) readChanges(payload.changes, callId, turnId, at);
      } else if (payload.type === "custom_tool_call" && payload.name === "apply_patch") {
        if (reported.has(turnId)) return;
        const files = readPatch(asString(payload.input) ?? "");
        calls.set(
          callId,
          files.flatMap(({ path, ...file }) => (path ? { ...file, path } : [])),
        );
      } else if (payload.type === "custom_tool_call_output") {
        const changes = calls.get(callId);
        if (!changes) return;
        calls.delete(callId);
        const succeeded = JSON.stringify(payload.output ?? "").includes("Success. Updated");
        if (succeeded && !reported.has(turnId)) add(changes, callId, turnId, at);
      }
    },
  };
}

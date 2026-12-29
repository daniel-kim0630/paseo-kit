import { compareTexts, countLines, exactly, type Counts } from "./count";
import { titleOf, type Edit, type Journal } from "./journal";
import { asObject, asString, parseJson, type LineParser } from "./log-file";

type Json = Record<string, unknown>;

const TYPE_KEY = Buffer.from('"type"');
const USER_VAL = Buffer.from('"user"');
const TOOL_RESULT = Buffer.from('"tool_result"');
const PATCH = Buffer.from('"structuredPatch"');
const NOTEBOOK = Buffer.from('"notebook_path"');
/** Copies of whole requests, which make up most of a log. */
const API_REQUEST = /^\s*\{\s*"type"\s*:\s*"api-request"/;

function countHunks(hunks: unknown[]): Counts {
  let added = 0;
  let removed = 0;
  for (const hunk of hunks) {
    const lines = asObject(hunk)?.lines;
    if (!Array.isArray(lines)) continue;
    for (const line of lines) {
      if (typeof line !== "string") continue;
      if (line.startsWith("+")) added += 1;
      else if (line.startsWith("-")) removed += 1;
    }
  }
  return exactly(added, removed);
}

/** The result of Write, Edit or MultiEdit; null when nothing changed. */
function readResult(result: Json): (Counts & Pick<Edit, "path" | "kind">) | null {
  const notebook = asString(result.notebook_path);
  if (notebook) {
    if (typeof result.original_file !== "string" || typeof result.updated_file !== "string") {
      return null;
    }
    const counts = compareTexts(result.original_file, result.updated_file);
    return { ...counts, path: notebook, kind: "edited" };
  }
  const path = asString(result.filePath);
  if (!path || !Array.isArray(result.structuredPatch)) return null;
  const content = typeof result.content === "string" ? result.content : null;
  if (result.type === "create") {
    return { ...exactly(countLines(content ?? ""), 0), path, kind: "new" };
  }
  let counts = countHunks(result.structuredPatch);
  if (result.structuredPatch.length === 0) {
    // Nothing changed, or Claude Code gave up on the diff.
    const { originalFile, oldString, newString } = result;
    if (content !== null && typeof originalFile === "string") {
      counts = compareTexts(originalFile, content);
    } else if (content !== null) {
      counts = { added: countLines(content), removed: 0, approximate: true };
    } else if (typeof oldString === "string" && typeof newString === "string") {
      counts = { ...compareTexts(oldString, newString), approximate: true };
    }
  }
  if (counts.added + counts.removed === 0) return null;
  return { ...counts, path, kind: "edited" };
}

/** What the user wrote, or null for rows Claude Code adds by itself. */
function promptOf(row: Json): string | null {
  if (row.isMeta === true || row.isSidechain === true || row.isCompactSummary === true) return null;
  const content = asObject(row.message)?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map(asObject)
            .filter((part) => part?.type === "text")
            .map((part) => asString(part?.text) ?? "")
            .join("\n")
        : null;
  if (text === null || /^\s*(?:<local-command-|\[Request interrupted)/.test(text)) return null;
  return text;
}

/** Reads a log of Claude Code: `<session>.jsonl`, or one of its `subagents/agent-*.jsonl`. */
export function createClaudeJournal(): { state: Journal; parse: LineParser } {
  const state: Journal = { turns: [], edits: [] };
  const atOf = (row: Json) => {
    const at = Date.parse(asString(row.timestamp) ?? "");
    return Number.isNaN(at) ? null : at;
  };
  return {
    state,
    parse(line) {
      // Most rows are neither; look before parsing, allowing arbitrary JSON whitespace.
      const head = line.subarray(0, 80).toString("latin1");
      if (API_REQUEST.test(head) || !line.includes(TYPE_KEY) || !line.includes(USER_VAL)) return;
      const isEdit = line.includes(PATCH) || line.includes(NOTEBOOK);
      if (!isEdit && line.includes(TOOL_RESULT)) return;
      const row = parseJson(line);
      if (row?.type !== "user") return;
      const result = isEdit ? asObject(row.toolUseResult) : null;
      if (result) {
        const edit = readResult(result);
        if (!edit) return;
        const content = asObject(row.message)?.content;
        const block = Array.isArray(content) ? asObject(content[0]) : null;
        const id = asString(block?.tool_use_id) ?? asString(row.uuid) ?? `${state.edits.length}`;
        const turnId = state.turns.at(-1)?.id ?? null;
        state.edits.push({ ...edit, id, at: atOf(row), turnId, movedFrom: null });
        return;
      }
      const prompt = promptOf(row);
      if (prompt === null) return;
      // One message can take several rows, which share its id. Older versions have no such id.
      const id = asString(row.promptId) ?? asString(row.uuid) ?? `${state.turns.length}`;
      if (state.turns.at(-1)?.id === id) return;
      state.turns.push({ id, at: atOf(row), title: titleOf(prompt) });
    },
  };
}

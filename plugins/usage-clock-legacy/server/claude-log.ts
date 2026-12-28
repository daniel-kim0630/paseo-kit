import { asNumber, asObject, asString, parseJson, type LineParser } from "./log-file";
import { normalizeModel, type Request } from "./pricing";

export interface ClaudeRequest extends Request {
  /** Identifies the reply across logs: resumed and forked sessions copy earlier rows. */
  key: string;
  at: number;
}

/** The prompt cache one model holds for a conversation, as of its last request. */
export interface CacheUse {
  model: string;
  /** What was asked for, when a fallback model answered. */
  requestedModel: string | null;
  /** The request's start: the TTL counts from there, not from the end of the reply. */
  startedAt: number;
  ttlMinutes: 5 | 60;
  request: ClaudeRequest;
}

/** The main conversation as of its last reply, cached or not. */
interface ClaudeContext {
  /** Null after a compaction, until the next reply. */
  tokens: number | null;
  model: string;
  requestedModel: string | null;
}

export interface ClaudeLogState {
  requests: Map<string, ClaudeRequest>;
  /** By normalized model, since the last compaction. */
  caches: Map<string, CacheUse>;
  latest: CacheUse | null;
  /** Compacted, with no cached reply since. */
  compacted: boolean;
  context: ClaudeContext | null;
}

const COMPACT = Buffer.from('"compact_boundary"');
const USAGE = Buffer.from('"usage"');
const API_REQUEST = '{"type":"api-request",';
const USER = Buffer.from('"type":"user"');
const ASSISTANT = Buffer.from('"type":"assistant"');

const timestampOf = (row: Record<string, unknown> | null): number => {
  const text = asString(row?.timestamp);
  return text ? Date.parse(text) : NaN;
};

export function createClaudeLog(): { state: ClaudeLogState; parse: LineParser } {
  const state: ClaudeLogState = {
    requests: new Map(),
    caches: new Map(),
    latest: null,
    compacted: false,
    context: null,
  };
  // When each request was sent; newer Claude Code versions log it.
  let sent: { id: string; at: number } | null = null;
  // Otherwise the prompt or tool result right before a reply stands in. Parsed only when needed.
  let prompt: Buffer | null = null;
  const starts = new Map<string, number>();

  function startOf(key: string, row: Record<string, unknown>, at: number): number {
    const known = starts.get(key);
    if (known !== undefined) return known;
    let start = NaN;
    if (sent && sent.id === asString(row.requestRef)) start = sent.at;
    else if (prompt) start = timestampOf(parseJson(prompt));
    // Rows of one reply share its start; a later row must not count from a later prompt.
    const result = Number.isNaN(start) || start > at ? at : start;
    starts.clear();
    starts.set(key, result);
    return result;
  }

  function readReply(line: Buffer): void {
    const row = parseJson(line);
    const message = asObject(row?.message);
    const usage = asObject(message?.usage);
    const model = asString(message?.model);
    const at = timestampOf(row);
    if (!row || row.type !== "assistant" || !message || !usage || Number.isNaN(at)) return;
    // Claude Code's own notices, such as API errors.
    if (!model || model === "<synthetic>") return;
    const id = asString(message.id);
    const key = id ? `${id}:${asString(row.requestId) ?? ""}` : `${asString(row.uuid)}`;
    const byTtl = asObject(usage.cache_creation);
    const write1h = asNumber(byTtl?.ephemeral_1h_input_tokens);
    const request: ClaudeRequest = {
      key,
      at,
      model,
      input: asNumber(usage.input_tokens),
      output: asNumber(usage.output_tokens),
      cacheRead: asNumber(usage.cache_read_input_tokens),
      cacheWrite: asNumber(usage.cache_creation_input_tokens),
      cacheWrite1h: write1h,
      webSearches: asNumber(asObject(usage.server_tool_use)?.web_search_requests),
      fast: usage.speed === "fast",
      usOnly: usage.inference_geo === "us",
    };
    // A reply is logged once per content block, with its output count growing.
    const known = state.requests.get(key);
    if (!known || request.output >= known.output) {
      state.requests.set(key, known ? { ...request, at: known.at } : request);
    }

    // Subagent turns have their own prompt and cache.
    if (row.isSidechain === true) return;
    const { input, output, cacheRead, cacheWrite } = state.requests.get(key) ?? request;
    const tokens = input + output + cacheRead + cacheWrite;
    const requestedModel = asString(row.requestedModel);
    if (tokens > 0) state.context = { tokens, model, requestedModel };
    if (request.cacheRead + request.cacheWrite === 0) return;
    const name = normalizeModel(model);
    const requested = asString(row.promptCacheRequested);
    const write5m = asNumber(byTtl?.ephemeral_5m_input_tokens);
    let ttlMinutes: 5 | 60;
    if (requested === "1h" || requested === "5m") ttlMinutes = requested === "1h" ? 60 : 5;
    // Mixed writes put the shorter TTL last, on the conversation itself.
    else if (write1h > 0 || write5m > 0) ttlMinutes = write5m > 0 ? 5 : 60;
    // A pure read says nothing about the TTL and renews whatever was written before.
    else ttlMinutes = state.caches.get(name)?.ttlMinutes ?? 5;
    const use: CacheUse = {
      model,
      requestedModel,
      startedAt: startOf(key, row, at),
      ttlMinutes,
      request: state.requests.get(key) ?? request,
    };
    state.caches.set(name, use);
    state.latest = use;
    state.compacted = false;
  }

  return {
    state,
    parse(line) {
      // Most of a log is tool output and request dumps; look before parsing.
      const head = line.subarray(0, 400).toString("latin1");
      if (head.startsWith(API_REQUEST)) {
        const id = /"id":"([^"]+)"/.exec(head)?.[1];
        const at = Date.parse(/"timestamp":"([^"]+)"/.exec(head)?.[1] ?? "");
        if (id && !Number.isNaN(at)) sent = { id, at };
        return;
      }
      if (line.includes(ASSISTANT) && line.includes(USAGE)) {
        readReply(line);
      } else if (line.includes(COMPACT)) {
        const row = parseJson(line);
        if (row?.type === "system" && row.subtype === "compact_boundary") {
          // The next request sends a summary in place of the cached conversation.
          state.caches.clear();
          state.compacted = state.latest !== null;
          if (state.context) state.context = { ...state.context, tokens: null };
        }
      } else if (line.includes(USER)) {
        prompt = Buffer.from(line);
      }
    },
  };
}

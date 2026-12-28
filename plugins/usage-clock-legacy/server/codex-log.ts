import type { LimitWindow } from "../contracts.shared";
import { asNumber, asObject, asString, parseJson, type LineParser } from "./log-file";
import type { Request } from "./pricing";

export interface CodexRequest extends Request {
  at: number;
  /** The response id, or the thread's running totals: found in a parent thread, it is a copy. */
  key: string;
}

export interface CodexLimitsReading {
  observedAt: number;
  windows: { minutes: number; usedPercent: number; resetsAt: number | null }[];
  detail: string | null;
}

export interface CodexLogState {
  requests: CodexRequest[];
  /** The thread this one was forked or spawned from; its history may be copied into this log. */
  parentId: string | null;
  limits: CodexLimitsReading | null;
}

type Json = Record<string, unknown>;

interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function tokensOf(value: unknown): Tokens | null {
  const raw = asObject(value);
  if (!raw) return null;
  return {
    // Includes what was read from and written to the cache.
    input: asNumber(raw.input_tokens),
    output: asNumber(raw.output_tokens),
    cacheRead: asNumber(raw.cached_input_tokens),
    cacheWrite: asNumber(raw.cache_write_input_tokens),
  };
}

const keyOf = (tokens: Tokens) => Object.values(tokens).join("/");

function readWindow(value: unknown, defaultMinutes: number) {
  const raw = asObject(value);
  if (!raw || typeof raw.used_percent !== "number") return [];
  const resetsAt = asNumber(raw.resets_at);
  return [
    {
      minutes: asNumber(raw.window_minutes) || defaultMinutes,
      usedPercent: Math.max(0, raw.used_percent),
      resetsAt: resetsAt > 0 ? resetsAt * 1000 : null,
    },
  ];
}

function readLimits(value: unknown, observedAt: number): CodexLimitsReading | null {
  const raw = asObject(value);
  // Older logs have no limit_id. Other ids are limits of single models or features.
  if (!raw || (raw.limit_id ?? "codex") !== "codex") return null;
  const windows = [...readWindow(raw.primary, 300), ...readWindow(raw.secondary, 10_080)].sort(
    (a, b) => a.minutes - b.minutes,
  );
  const credits = asObject(raw.credits);
  const plan = asString(raw.plan_type);
  const parts = [plan ? `${plan} plan` : null];
  if (credits?.unlimited === true) parts.push("unlimited credits");
  else if (credits?.has_credits === true && asString(credits.balance)) {
    parts.push(`${asString(credits.balance)} credits left`);
  }
  const detail = parts.filter(Boolean).join(" · ") || null;
  return windows.length > 0 || detail ? { observedAt, windows, detail } : null;
}

const MARKERS = [
  '"token_count"',
  '"token_usage_record"',
  '"turn_context"',
  '"session_meta"',
  '"thread_settings_applied"',
].map((marker) => Buffer.from(marker));

export function createCodexLog(): { state: CodexLogState; parse: LineParser } {
  const state: CodexLogState = { requests: [], parentId: null, limits: null };
  let model = "unknown";
  let fast = false;
  let sawMeta = false;
  /** Response IDs already recorded from `token_usage_record`; prevents duplicate replay counting. */
  const seenResponseIds = new Set<string>();
  /**
   * Pairs a `token_usage_record` with its corresponding `token_count` event (whichever arrives
   * first) 1-for-1 within a short window, so duplicate events for the same response are merged while
   * distinct requests that happen to share identical token counts are never dropped.
   */
  const PAIR_WINDOW_MS = 60_000;
  const unmatchedRecords = new Map<string, number[]>();
  const unmatchedCounts = new Map<string, { index: number; at: number }[]>();
  let previous: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  function takeNear<T>(
    map: Map<string, T[]>,
    tokenKey: string,
    at: number,
    timeOf: (entry: T) => number,
  ): T | undefined {
    const queue = map.get(tokenKey);
    if (!queue || queue.length === 0) return undefined;
    const matchIndex = queue.findIndex((entry) => Math.abs(at - timeOf(entry)) <= PAIR_WINDOW_MS);
    if (matchIndex === -1) return undefined;
    const [matched] = queue.splice(matchIndex, 1);
    if (queue.length === 0) map.delete(tokenKey);
    return matched;
  }

  function pushQueue<T>(map: Map<string, T[]>, tokenKey: string, entry: T): void {
    const queue = map.get(tokenKey);
    if (queue) queue.push(entry);
    else map.set(tokenKey, [entry]);
  }

  function add(used: Tokens, at: number, key: string, recordedModel?: string | null): number | null {
    const cacheRead = Math.min(used.cacheRead, used.input);
    const cacheWrite = Math.min(used.cacheWrite, used.input - cacheRead);
    if (used.input + used.output === 0) return null;
    return (
      state.requests.push({
        at,
        key,
        model: recordedModel ?? model,
        fast,
        input: used.input - cacheRead - cacheWrite,
        output: used.output,
        cacheRead,
        cacheWrite,
        cacheWrite1h: 0,
      }) - 1
    );
  }

  function readTokens(payload: Json, at: number): void {
    const info = asObject(payload.info);
    const total = tokensOf(info?.total_token_usage);
    const last = tokensOf(info?.last_token_usage);
    let used = last;
    if (total) {
      const delta: Tokens = {
        input: total.input - previous.input,
        output: total.output - previous.output,
        cacheRead: total.cacheRead - previous.cacheRead,
        cacheWrite: total.cacheWrite - previous.cacheWrite,
      };
      previous = total;
      // The same totals again: only the rate limits were updated.
      if (Object.values(delta).every((value) => value === 0)) return;
      const grew = Object.values(delta).every((value) => value >= 0);
      used = last ?? (grew ? delta : total);
    }
    if (!used) return;
    const tokenKey = keyOf(used);
    // If the matching token_usage_record already arrived, consume it instead of counting twice.
    if (takeNear(unmatchedRecords, tokenKey, at, (ts) => ts) !== undefined) return;
    const index = add(used, at, total ? keyOf(total) : "");
    if (index !== null) pushQueue(unmatchedCounts, tokenKey, { index, at });
  }

  /** Newer versions also log each response by itself, and compactions only there. */
  function readRecord(payload: Json, at: number): void {
    const used = tokensOf(payload.usage);
    if (!used) return;
    const responseId = asString(payload.response_id) ?? "";
    if (responseId) {
      if (seenResponseIds.has(responseId)) return;
      seenResponseIds.add(responseId);
    }
    const recordedModel = asString(payload.model);
    const tokenKey = keyOf(used);
    // If token_count arrived first for this same response, enrich it in place instead of duplicating.
    const prior = takeNear(unmatchedCounts, tokenKey, at, (entry) => entry.at);
    if (prior !== undefined) {
      const existing = state.requests[prior.index];
      if (existing) {
        if (responseId) existing.key = responseId;
        if (recordedModel) existing.model = recordedModel;
      }
      return;
    }
    const index = add(used, at, responseId, recordedModel);
    if (index !== null) pushQueue(unmatchedRecords, tokenKey, at);
  }

  return {
    state,
    parse(line) {
      // The row type and event type come first, well before any long text.
      const head = line.subarray(0, 300);
      if (!MARKERS.some((marker) => head.includes(marker))) return;
      const row = parseJson(line);
      const payload = asObject(row?.payload);
      if (!row || !payload) return;
      if (row.type === "session_meta") {
        // A fork's log repeats its parent's header after its own.
        if (sawMeta) return;
        sawMeta = true;
        const spawn = asObject(asObject(asObject(payload.source)?.subagent)?.thread_spawn);
        state.parentId = asString(payload.forked_from_id) ?? asString(spawn?.parent_thread_id);
      } else if (row.type === "turn_context") {
        model = asString(payload.model) ?? model;
      } else if (row.type === "event_msg" && payload.type === "thread_settings_applied") {
        const settings = asObject(payload.thread_settings);
        // A changed model only applies from the next turn, whose own row names it.
        if (model === "unknown") model = asString(settings?.model) ?? model;
        fast = settings?.service_tier === "priority" || settings?.service_tier === "fast";
      } else if (row.type === "token_usage_record" || payload.type === "token_count") {
        const at = Date.parse(asString(row.timestamp) ?? "");
        if (Number.isNaN(at)) return;
        if (row.type === "token_usage_record") return readRecord(payload, at);
        readTokens(payload, at);
        state.limits = readLimits(payload.rate_limits, at) ?? state.limits;
      }
    },
  };
}

function windowLabel(minutes: number): string {
  if (minutes === 10_080) return "Weekly";
  const hours = Math.max(1, Math.round(minutes / 60));
  return hours < 48 ? `${hours}-hour` : `${Math.round(hours / 24)}-day`;
}

/** A window whose reset time has passed is empty again. */
export function currentWindows(reading: CodexLimitsReading, now: number): LimitWindow[] {
  return reading.windows.map(({ minutes, usedPercent, resetsAt }) => {
    const over = now >= (resetsAt ?? reading.observedAt + minutes * 60_000);
    return {
      label: windowLabel(minutes),
      usedPercent: over ? 0 : usedPercent,
      resetsAt: over ? null : resetsAt,
      resetsText: over ? "has reset since" : null,
    };
  });
}

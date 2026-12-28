import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

export const T0 = Date.parse("2026-12-28T10:00:00.000Z");
export const MINUTE = 60_000;
export const iso = (at: number) => new Date(at).toISOString();

export async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "usage-clock-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export const jsonl = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

export async function writeLog(file: string, rows: unknown[]): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, jsonl(rows));
  return file;
}

/** Feeds rows to a log parser the way LogFile does. */
export function feed<State>(
  { state, parse }: { state: State; parse(line: Buffer): void },
  rows: unknown[],
): State {
  for (const row of rows) parse(Buffer.from(JSON.stringify(row)));
  return state;
}

interface Reply {
  id?: string;
  at?: number;
  model?: string;
  input?: number;
  output?: number;
  read?: number;
  write5m?: number;
  write1h?: number;
  row?: Record<string, unknown>;
  usage?: Record<string, unknown>;
}

export function reply({
  id = "msg_1",
  at = T0,
  model = "claude-opus-5-6",
  input = 10,
  output = 100,
  read = 0,
  write5m = 0,
  write1h = 0,
  row = {},
  usage = {},
}: Reply = {}) {
  return {
    type: "assistant",
    timestamp: iso(at),
    requestId: `req_${id}`,
    message: {
      id,
      model,
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: write5m + write1h,
        cache_creation: { ephemeral_5m_input_tokens: write5m, ephemeral_1h_input_tokens: write1h },
        ...usage,
      },
    },
    ...row,
  };
}

export const user = (at: number) => ({
  type: "user",
  timestamp: iso(at),
  message: { role: "user", content: "hi" },
});

export const compaction = (at: number) => ({
  type: "system",
  subtype: "compact_boundary",
  timestamp: iso(at),
});

export const codexTokens = (input: number, cached: number, output: number) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  cache_write_input_tokens: 0,
  output_tokens: output,
});

type CodexTokens = ReturnType<typeof codexTokens>;

export const codexMeta = (id: string, parent?: string) => ({
  timestamp: iso(T0),
  type: "session_meta",
  payload: { id, ...(parent ? { forked_from_id: parent } : {}) },
});

export const codexTurn = (model: string) => ({
  timestamp: iso(T0),
  type: "turn_context",
  payload: { model },
});

export const codexCount = (total: CodexTokens, last: CodexTokens, limits?: unknown, at = T0) => ({
  timestamp: iso(at),
  type: "event_msg",
  payload: {
    type: "token_count",
    info: { total_token_usage: total, last_token_usage: last },
    rate_limits: limits ?? null,
  },
});

export const codexRecord = (id: string, usage: CodexTokens, model?: string) => ({
  timestamp: iso(T0),
  type: "token_usage_record",
  payload: { response_id: id, ...(model ? { model } : {}), usage },
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { createClaudeLog } from "../server/claude-log";
import { createCodexLog } from "../server/codex-log";
import { DEFAULT_CONFIG } from "../server/config";
import { claudeContext, codexContext } from "../server/context-window";
import {
  codexCount,
  codexMeta,
  codexTokens,
  codexTurn,
  compaction,
  feed,
  reply,
  T0,
} from "./fixtures";

const contextOf = (
  rows: unknown[],
  selected: string | null = null,
  contextWindows: Record<string, number> = {},
  env: NodeJS.ProcessEnv = {},
) =>
  claudeContext(
    feed(createClaudeLog(), rows),
    selected,
    { ...DEFAULT_CONFIG, contextWindows },
    env,
  );
const windowOf = (
  model: string,
  ...rest: [(string | null)?, Record<string, number>?, NodeJS.ProcessEnv?]
) => contextOf([reply({ model })], ...rest)?.window;

test("counts the whole conversation as of the last main reply, cached or not", () => {
  const rows = [
    reply({ input: 10, read: 80_000, write1h: 3_890, output: 100 }),
    reply({ id: "side", read: 500_000, row: { isSidechain: true } }),
  ];
  assert.equal(contextOf(rows)?.tokens, 84_000);
  assert.equal(contextOf([...rows, reply({ id: "small", input: 50, output: 5 })])?.tokens, 55);
  assert.equal(contextOf([]), null);
  // The size after a compaction is unknown until the next reply.
  const compacted = [...rows, compaction(T0)];
  assert.deepEqual(contextOf(compacted), {
    tokens: null,
    window: 1_000_000,
    model: "claude-opus-5-6",
  });
  assert.equal(contextOf([...compacted, reply({ id: "next", input: 7, output: 3 })])?.tokens, 10);
});

test("knows which Claude models have a 1M window by themselves", () => {
  const long = ["claude-opus-5-6", "claude-opus-4-7", "claude-sonnet-5", "claude-haiku-5-5"];
  for (const model of [...long, "claude-fable-5", "us.anthropic.claude-opus-5-6-v1:0"]) {
    assert.equal(windowOf(model), 1_000_000, model);
  }
  const standard = ["claude-opus-4-6", "claude-sonnet-4-6", "claude-opus-4-20250514"];
  for (const model of [...standard, "claude-haiku-4-5-20251001", "claude-3-5-sonnet-20241022"]) {
    assert.equal(windowOf(model), 200_000, model);
  }
  assert.equal(windowOf("my-gateway-model"), null);
});

test("goes by the selected model, its [1m] suffix and Claude Code's variables", () => {
  assert.equal(windowOf("claude-opus-4-6", "claude-opus-4-6[1m]"), 1_000_000);
  assert.equal(windowOf("claude-opus-4-6", "opus[1m]"), 1_000_000);
  assert.equal(windowOf("claude-opus-4-6", "opus"), 200_000);
  assert.equal(windowOf("claude-opus-5-6", "claude-sonnet-4-6"), 200_000);
  assert.equal(windowOf("claude-opus-4-6", "sonnet"), 1_000_000);
  assert.equal(windowOf("claude-opus-4-6", "default"), 200_000);
  const off = { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" };
  assert.equal(windowOf("claude-opus-5-6", null, {}, off), 200_000);
  const own = { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "400000" };
  assert.equal(windowOf("my-gateway-model", null, {}, own), 400_000);
  assert.equal(windowOf("claude-opus-5-6", null, {}, own), 1_000_000);
});

test("a conversation longer than 200K shows that the 1M window is on unless disabled", () => {
  assert.equal(contextOf([reply({ model: "claude-opus-4-6", read: 210_000 })])?.window, 1_000_000);
  const off = { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" };
  assert.equal(
    contextOf([reply({ model: "claude-opus-5-6", read: 210_000 })], null, {}, off)?.window,
    200_000,
  );
  for (const bad of ["-1000", "0", "500", "Infinity", "NaN"]) {
    assert.equal(
      windowOf("my-gateway-model", null, {}, { CLAUDE_CODE_MAX_CONTEXT_TOKENS: bad }),
      null,
      bad,
    );
  }
});

test("usage-clock.json overrides the window, by model before by agent", () => {
  const windows = { claude: 300_000, "claude-opus-4-6": 500_000 };
  assert.equal(windowOf("claude-opus-4-6", null, windows), 500_000);
  assert.equal(windowOf("claude-opus-4-6", "claude-opus-4-6[1m]", windows), 500_000);
  assert.equal(windowOf("claude-opus-5-6", null, windows), 300_000);
  assert.equal(windowOf("claude-opus-5-6", null, { codex: 1000 }), 1_000_000);
});

test("Codex: the newest log of a thread counts, and the override wins", () => {
  const state = (at: number, input: number) =>
    feed(createCodexLog(), [
      codexMeta("a"),
      codexTurn("gpt-6.3-astra"),
      codexCount(codexTokens(input, 0, 0), codexTokens(input, 0, 0), null, at),
    ]);
  const states = [state(T0 + 1, 500), state(T0, 900)];
  const context = (contextWindows = {}) =>
    codexContext(states, null, { ...DEFAULT_CONFIG, contextWindows });
  assert.deepEqual(context(), { tokens: 500, window: null, model: "gpt-6.3-astra" });
  assert.equal(context({ codex: 400_000 })?.window, 400_000);
  assert.equal(context({ codex: 400_000, "gpt-6.3-astra": 1_000_000 })?.window, 1_000_000);
  assert.equal(codexContext([], null, DEFAULT_CONFIG), null);
});

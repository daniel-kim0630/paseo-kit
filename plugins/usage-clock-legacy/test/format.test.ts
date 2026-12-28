import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clockExplanation,
  clockLabel,
  formatCost,
  formatCountdown,
  formatDuration,
  formatPercent,
  formatPeriod,
  formatReset,
  formatTokens,
  pillText,
} from "../client/format";
import type { AgentStatus, CacheClock } from "../contracts.shared";
import { MINUTE, T0 } from "./fixtures";

const clock = (state: CacheClock["state"] = "warm"): CacheClock => ({
  state,
  ttlMinutes: 5,
  startedAt: T0,
  expiresAt: T0 + 5 * MINUTE,
  model: "claude-opus-5-6",
  contextTokens: 1000,
  lastHitRate: 0.9,
  warmCost: 0.1,
  coldCost: 1,
});

test("numbers stay short and never round to a false extreme", () => {
  assert.deepEqual(
    [0, 999, 999.6, 9_996, 142_000, 999_600, 1_260_000_000].map(formatTokens),
    ["0", "999", "1.00K", "10.0K", "142K", "1.00M", "1.26B"],
  );
  assert.deepEqual([0, 0.001, 1.239, 99.999, 1234].map(formatCost), [
    "$0",
    "<$0.01",
    "$1.24",
    "$100",
    "$1.2K",
  ]);
  assert.deepEqual([0, 0.001, 0.925, 0.999, 1].map(formatPercent), [
    "0%",
    "<1%",
    "93%",
    "99%",
    "100%",
  ]);
});

test("times", () => {
  assert.equal(formatCountdown(52 * MINUTE + 9_100), "52:10");
  assert.equal(formatCountdown(1), "0:01");
  assert.equal(formatCountdown(-5), "0:00");
  assert.deepEqual([45_000, 12 * MINUTE, 185 * MINUTE, 98 * 60 * MINUTE].map(formatDuration), [
    "45s",
    "12m",
    "3h 5m",
    "4d 2h",
  ]);
  assert.equal(formatPeriod("2026-12-08"), "8 Dec");
  assert.equal(formatPeriod("2026-12"), "Dec 2026");
});

test("resets", () => {
  const window = { label: "x", usedPercent: 1, resetsAt: null, resetsText: null };
  assert.equal(formatReset(window, T0), "");
  assert.equal(formatReset({ ...window, resetsText: "soon" }, T0), "resets soon");
  assert.equal(formatReset({ ...window, resetsText: "has reset since" }, T0), "has reset since");
  assert.equal(formatReset({ ...window, resetsAt: T0 - 1 }, T0), "has reset since");
  assert.match(formatReset({ ...window, resetsAt: T0 + 60 * MINUTE }, T0), /^resets .*\(in 1h\)$/);
});

test("a warm clock turns cold on time; the other states stay", () => {
  assert.equal(clockLabel(clock(), T0 + MINUTE), "4:00");
  assert.equal(clockLabel(clock(), T0 + 5 * MINUTE), "Cold");
  assert.equal(clockLabel(clock("compacted"), T0), "Compacted");
  assert.equal(clockLabel(clock("model-changed"), T0), "New model");
  assert.match(clockExplanation(clock(), T0 + 7 * MINUTE), /Went cold 2m ago/);
});

test("the pill leads with the clock for Claude and with tokens for Codex", () => {
  const usage = { input: 8_000, output: 2_000, cacheWrite: 0, cacheRead: 132_000, cost: 0.8 };
  const status = (rest: Partial<AgentStatus>): AgentStatus => ({
    agentId: "a",
    source: "codex",
    usage,
    models: [{ agent: "codex", model: "gpt-6.3-astra", usage, priced: true }],
    clock: null,
    ...rest,
  });
  assert.equal(pillText(status({}), T0), "142K · 94% · $0.80");
  assert.equal(pillText(status({ source: "claude", clock: clock() }), T0), "5:00 · 94% · $0.80");
  const unpriced = [{ agent: "codex" as const, model: "x", usage, priced: false }];
  assert.equal(pillText(status({ models: unpriced }), T0), "142K · 94%");
  assert.equal(pillText(status({ usage: null }), T0), null);
});

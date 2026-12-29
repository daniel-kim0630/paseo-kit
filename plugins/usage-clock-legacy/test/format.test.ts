import assert from "node:assert/strict";
import { test } from "node:test";
import {
  balanceDetail,
  balanceText,
  cacheChipText,
  clockExplanation,
  clockLabel,
  contextText,
  formatAmount,
  formatContext,
  formatCost,
  formatCountdown,
  formatCredits,
  formatDuration,
  formatPercent,
  formatPeriod,
  formatReset,
  formatTokens,
  limitsChipText,
  pillText,
  sessionChipText,
} from "../client/format";
import {
  limitTag,
  type AgentStatus,
  type Balance,
  type CacheClock,
  type LimitWindow,
  type ProviderLimits,
} from "../contracts.shared";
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
  assert.deepEqual([0, 999, 999.6, 9_996, 142_000, 999_600, 1_260_000_000].map(formatTokens), [
    "0",
    "999",
    "1.00K",
    "10.0K",
    "142K",
    "1.00M",
    "1.26B",
  ]);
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
    context: null,
    ...rest,
  });
  assert.equal(pillText(status({}), T0), "142K · 94% · $0.80");
  assert.equal(pillText(status({ source: "claude", clock: clock() }), T0), "5:00 · 94% · $0.80");
  const unpriced = [{ agent: "codex" as const, model: "x", usage, priced: false }];
  assert.equal(pillText(status({ models: unpriced }), T0), "142K · 94%");
  assert.equal(pillText(status({ usage: null }), T0), null);
});

test("context sizes and amounts are short, and amounts never round up", () => {
  assert.deepEqual([0, 850, 84_400, 828_400, 999_600, 1_000_000, 1_048_576].map(formatContext), [
    "0",
    "850",
    "84k",
    "828k",
    "1M",
    "1M",
    "1.05M",
  ]);
  assert.deepEqual(
    [0, 0.4, 42.9, 1240].map((value) => formatAmount(value, "credits")),
    ["0 cr", "<1 cr", "42 cr", "1,240 cr"],
  );
  assert.deepEqual(
    [0, 0.001, 4.53, 4.5, 18.99, 1234567].map((value) => formatAmount(value, "$")),
    ["0 $", "<0.01 $", "4.53 $", "4.50 $", "18 $", "1,234,567 $"],
  );
  assert.equal(formatAmount(18, "€"), "18 €");
});

test("recognizes the period of a limit by its label", () => {
  const tags = {
    "Current session": "5h",
    "5-hour": "5h",
    "Current week (all models)": "7d",
    Weekly: "7d",
    "3-day": "3d",
    "Daily spend limit": "1d",
    Monthly: "M",
    "Current month (all models)": "M",
    "Monthly spend limit": "M",
    "Monthly credit budget": "M",
    "Spend limit": "Spend",
    "Current week (Opus only)": null,
    "Something else": null,
  };
  for (const [label, tag] of Object.entries(tags)) assert.equal(limitTag(label), tag, label);
});

const status = (rest: Partial<AgentStatus> = {}): AgentStatus => {
  const usage = { input: 8_000, output: 2_000, cacheWrite: 0, cacheRead: 132_000, cost: 0.8 };
  return {
    agentId: "a",
    source: "claude",
    usage,
    models: [{ agent: "claude", model: "claude-opus-5-6", usage, priced: true }],
    clock: clock(),
    context: { tokens: 84_000, window: 200_000, model: "claude-opus-5-6" },
    ...rest,
  };
};

test("the first chip has the clock and the context window", () => {
  assert.equal(cacheChipText(status(), T0), "5:00 · 42% · 84k/200k");
  const codex = { tokens: 180_000, window: 1_000_000, model: "gpt-6.3-astra" };
  assert.equal(cacheChipText(status({ clock: null, context: codex }), T0), "18% · 180k/1M");
  const compacted = status({
    clock: clock("compacted"),
    context: { tokens: null, window: 200_000, model: "x" },
  });
  assert.equal(cacheChipText(compacted, T0), "Compacted");
  assert.equal(contextText({ tokens: 84_000, window: null, model: "x" }), "84k");
  assert.equal(cacheChipText(status({ clock: null, context: null }), T0), null);
});

test("the second chip has the session's hit rate and cost, with credits for Codex, else its tokens", () => {
  assert.equal(sessionChipText(status()), "94% · $0.80");
  assert.equal(sessionChipText(status({ source: "codex" })), "94% · 20 cr · $0.80");
  assert.equal(
    sessionChipText(
      status({
        source: "codex",
        models: [{ agent: "codex", model: "unknown", usage: status().usage!, priced: false }],
      }),
    ),
    "94%",
  );
  assert.deepEqual([0, 0.01, 0.02, 0.8, 48].map(formatCredits), [
    "0 cr",
    "<1 cr",
    "1 cr",
    "20 cr",
    "1,200 cr",
  ]);
  const usage = { input: 0, output: 2_000, cacheWrite: 0, cacheRead: 0, cost: 0 };
  assert.equal(sessionChipText(status({ usage, models: [] })), "2.00K");
  assert.equal(sessionChipText(status({ usage: null })), null);
});

const limit = (
  label: string,
  usedPercent: number,
  resetsAt: number | null = null,
): LimitWindow => ({
  label,
  usedPercent,
  resetsAt,
  resetsText: null,
});
const balance = (rest: Partial<Balance>): Balance => ({
  label: "Credits",
  unit: "credits",
  remaining: null,
  used: null,
  limit: null,
  unlimited: false,
  source: "plan",
  ...rest,
});
const plan = (windows: LimitWindow[], balances: Balance[] = []): ProviderLimits => ({
  windows,
  balances,
  detail: null,
  observedAt: T0,
  problem: null,
  refreshing: false,
});

test("the third chip has every period once, with the month next to the balance", () => {
  const both = plan(
    [
      limit("Monthly", 30),
      limit("Current session", 9),
      limit("Current week (all models)", 22),
      limit("Current week (Opus only)", 99),
      limit("Monthly credit limit", 42),
    ],
    [balance({ remaining: 42.5 }), balance({ label: "Budget", unit: "$", remaining: 18.2 })],
  );
  assert.equal(limitsChipText(both, T0), "5h 91% · 7d 78% · M 58% · Bal 42 cr / 18 $");
  assert.equal(limitsChipText(plan([limit("Monthly", 58)]), T0), "M 42%");
  assert.equal(limitsChipText(plan([limit("Monthly", 130)]), T0), "M 0%");
  assert.equal(limitsChipText(plan([]), T0), null);
  assert.equal(limitsChipText(null, T0), null);
  // The number of a window that has reset since is not shown.
  assert.equal(limitsChipText(plan([limit("Current session", 90, T0 - 1)]), T0), null);
});

test("the balance names what is known, credits first, the smallest per unit", () => {
  const text = (...balances: Balance[]) => balanceText(plan([], balances));
  assert.equal(
    text(balance({ unit: "$", remaining: 18 }), balance({ remaining: 42 })),
    "Bal 42 cr / 18 $",
  );
  assert.equal(text(balance({ remaining: 42 })), "Bal 42 cr");
  assert.equal(text(balance({ unit: "$", remaining: 18 })), "Bal 18 $");
  assert.equal(text(balance({ remaining: 500 }), balance({ remaining: 42 })), "Bal 42 cr");
  assert.equal(text(balance({ unlimited: true }), balance({ unit: "$", used: 5 })), null);
  assert.equal(
    balanceDetail(balance({ unit: "$", remaining: 18, used: 82, limit: 100, source: "budget" })),
    "18 $ left of 100 $ · 82 $ used · estimate",
  );
  assert.equal(balanceDetail(balance({ unlimited: true })), "no limit");
});

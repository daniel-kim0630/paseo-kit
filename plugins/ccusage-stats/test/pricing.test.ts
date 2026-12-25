import assert from "node:assert/strict";
import { test } from "node:test";
import type { RawAgentRow, RawModel, RawReport, RawRow } from "../server/ccusage";
import { fallbackRates, priceClaudeSessions, priceReport } from "../server/pricing";

const M = 1_000_000;

const model = (modelName: string, patch: Partial<RawModel> = {}): RawModel => ({
  modelName,
  cost: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheCreation1hTokens: 0,
  cacheReadTokens: 0,
  ...patch,
});

/** A row as ccusage totals it: tokens and cost summed over the models. */
function agentRow(agent: string, models: RawModel[]): RawAgentRow {
  const sum = (key: "inputTokens" | "outputTokens" | "cacheCreationTokens" | "cacheReadTokens") =>
    models.reduce((total, entry) => total + entry[key], 0);
  const tokens = {
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    cacheCreationTokens: sum("cacheCreationTokens"),
    cacheReadTokens: sum("cacheReadTokens"),
  };
  return {
    agent,
    ...tokens,
    totalTokens: Object.values(tokens).reduce((a, b) => a + b, 0),
    totalCost: models.reduce((total, entry) => total + entry.cost, 0),
    modelBreakdowns: models,
  };
}

function periodRow(period: string, agents: RawAgentRow[]): RawRow {
  const models = agents.flatMap((agent) => agent.modelBreakdowns);
  return { ...agentRow("all", models), period, agents };
}

const report = (patch: Partial<RawReport>): RawReport => ({
  daily: [],
  weekly: [],
  monthly: [],
  session: [],
  ...patch,
});

const near = (actual: number | undefined, expected: number) =>
  assert.ok(Math.abs((actual ?? NaN) - expected) < 1e-9, `${actual} is not ${expected}`);

function priceOne(entry: RawModel): number {
  const row = { ...agentRow("claude", [entry]), period: "s" };
  return priceReport(report({ session: [row] })).session[0]?.modelBreakdowns[0]?.cost ?? NaN;
}

test("prices each token kind of the four models", () => {
  const all = {
    inputTokens: M,
    outputTokens: M,
    cacheCreationTokens: M,
    cacheReadTokens: M,
  };
  near(priceOne(model("claude-opus-5-6", all)), 4 + 20 + 5 + 0.2);
  near(priceOne(model("claude-sonnet-5-6", all)), 2 + 10 + 2.5 + 0.1);
  near(priceOne(model("gpt-6.3-astra", all)), 8 + 40 + 10 + 0.4);
  near(priceOne(model("gpt-6.2-sol", all)), 2 + 10 + 2.5 + 0.1);
});

test("prices 1-hour cache writes at twice the input rate, once", () => {
  const writes = { cacheCreationTokens: 3 * M, cacheCreation1hTokens: 2 * M };
  near(priceOne(model("claude-opus-5-6", writes)), 1 * 5 + 2 * 8);
  near(priceOne(model("claude-sonnet-5-6", writes)), 1 * 2.5 + 2 * 4);
});

test("matches variants of a model, not its neighbors", () => {
  for (const name of [
    "claude-opus-5-6",
    "claude-opus-5-6-20261201",
    "claude-opus-5-6[1m]",
    "claude-opus-5-6[200k]",
    "anthropic/claude-opus-5-6",
    "us.anthropic.claude-opus-5-6-20261201-v1:0",
    "gpt-6.3-astra-2026-12-01",
    "openai/gpt-6.3-astra-xhigh",
  ]) {
    assert.ok(fallbackRates(name), name);
  }
  for (const name of [
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-opus-5-60",
    "claude-opus-5-6-mini",
    "claude-opus-5-6[fast]",
    "gpt-6.3-astra[mini]",
    "gpt-6.3",
    "gpt-6.3-astra-mini",
    "gpt-6.3-sol",
    "gpt-6.2-astra",
    "gemini-4-argon-trial",
  ]) {
    assert.equal(fallbackRates(name), null, name);
  }
});

test("rolls a fallback cost up into agent and row totals, counting it once", () => {
  const priced = model("claude-opus-5-5", { inputTokens: M, cost: 4 });
  const unpriced = model("claude-opus-5-6", { outputTokens: M });
  const codex = model("gpt-6.2-sol", { inputTokens: M });
  const row = periodRow("2026-12-25", [
    agentRow("claude", [priced, unpriced]),
    agentRow("codex", [codex]),
  ]);
  const result = priceReport(report({ daily: [row], weekly: [row], monthly: [row] }));
  for (const kind of ["daily", "weekly", "monthly"] as const) {
    const [out] = result[kind];
    near(out?.agents?.[0]?.totalCost, 24);
    near(out?.agents?.[1]?.totalCost, 2);
    near(out?.totalCost, 26);
    near(
      out?.modelBreakdowns.reduce((sum, entry) => sum + entry.cost, 0),
      26,
    );
  }
});

test("rolls up sessions, from the full report and from claude session", () => {
  const session = agentRow("claude", [model("claude-sonnet-5-6", { outputTokens: M })]);
  near(priceReport(report({ session: [{ ...session, period: "s" }] })).session[0]?.totalCost, 10);
  const [own] = priceClaudeSessions([{ ...session, sessionId: "agent-1" }]);
  near(own?.totalCost, 10);
  near(own?.modelBreakdowns[0]?.cost, 10);
});

test("leaves costs from ccusage, unknown models and empty usage alone", () => {
  const row = periodRow("2026-12-25", [
    agentRow("codex", [
      model("gpt-6.3-astra", { inputTokens: M, cost: 11.5 }),
      model("some-new-model", { inputTokens: M }),
      model("gpt-6.2-sol"),
    ]),
  ]);
  const [out] = priceReport(report({ daily: [row] })).daily;
  assert.deepEqual(out, row);
});

test("keeps combined modelBreakdowns consistent when two agents share a model and only one is unpriced", () => {
  const pricedAgent = agentRow("claude", [model("claude-opus-5-6", { inputTokens: M, cost: 4 })]);
  const unpricedAgent = agentRow("other", [model("claude-opus-5-6", { outputTokens: M, cost: 0 })]);
  const combinedModel = model("claude-opus-5-6", {
    inputTokens: M,
    outputTokens: M,
    cost: 4,
  });
  const row: RawRow = {
    agent: "all",
    inputTokens: M,
    outputTokens: M,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 2 * M,
    totalCost: 4,
    modelBreakdowns: [combinedModel],
    period: "2026-12-25",
    agents: [pricedAgent, unpricedAgent],
  };
  const [out] = priceReport(report({ daily: [row] })).daily;
  near(out?.agents?.[0]?.totalCost, 4);
  near(out?.agents?.[1]?.totalCost, 20);
  near(out?.totalCost, 24);
  near(out?.modelBreakdowns[0]?.cost, 24);
});

test("updates totalCost when agents is an empty array", () => {
  const unpriced = model("claude-opus-5-6", { inputTokens: M, cost: 0 });
  const row: RawRow = {
    ...agentRow("all", [unpriced]),
    period: "2026-12-25",
    agents: [],
  };
  const [out] = priceReport(report({ daily: [row] })).daily;
  near(out?.modelBreakdowns[0]?.cost, 4);
  near(out?.totalCost, 4);
});

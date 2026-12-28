import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, readConfig } from "../server/config";
import { costOf, normalizeModel, type Request } from "../server/pricing";
import { tempDir } from "./fixtures";

const M = 1_000_000;
const request = (model: string, rest: Partial<Request> = {}): Request => ({
  model,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
  ...rest,
});
const cost = (model: string, rest: Partial<Request>) =>
  costOf(request(model, rest), DEFAULT_CONFIG);

function near(actual: number | null, expected: number) {
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
}

test("prices the newest models per million tokens", () => {
  // Below the long-context limit, so 100K tokens each.
  for (const [model, input, output, read] of [
    ["claude-opus-5-6", 4, 20, 0.2],
    ["claude-sonnet-5-6", 2, 10, 0.1],
    ["gpt-6.3-astra", 8, 40, 0.4],
    ["gpt-6.2-sol", 2, 10, 0.1],
  ] as const) {
    near(cost(model, { input: M / 10 }), input / 10);
    near(cost(model, { output: M / 10 }), output / 10);
    near(cost(model, { cacheRead: M / 10 }), read / 10);
  }
});

test("a 5-minute cache write costs 1.25 times the input, a 1-hour one twice", () => {
  near(cost("claude-opus-5-6", { cacheWrite: M }), 5);
  near(cost("claude-opus-5-6", { cacheWrite: M, cacheWrite1h: M }), 8);
  near(cost("claude-opus-5-6", { cacheWrite: M, cacheWrite1h: M / 2 }), 6.5);
});

test("a long GPT prompt raises the price of the whole request", () => {
  near(cost("gpt-6.3-astra", { input: 272_000, output: 1000 }), 0.272 * 8 + 0.001 * 40);
  near(cost("gpt-6.3-astra", { input: 272_001, output: 1000 }), 0.272001 * 16 + 0.001 * 60);
  // What was read from cache counts towards the length.
  near(cost("gpt-6.2-sol", { input: 1, cacheRead: 300_000 }), 0.000001 * 4 + 0.3 * 0.2);
});

test("fast mode, US-only inference and web searches", () => {
  near(cost("claude-opus-5-5", { input: M, fast: true }), 8);
  near(cost("claude-opus-5-6", { input: M, usOnly: true }), 4.4);
  near(cost("claude-opus-5-6", { webSearches: 3 }), 0.03);
});

test("an unknown model has no price, not a guessed one", () => {
  assert.equal(cost("claude-opus-9", { input: M }), null);
  assert.equal(cost("constructor", { input: M }), null);
});

test("recognizes a model under its other names", () => {
  for (const name of [
    "claude-opus-5-6[1m]",
    "claude-opus-5-6-20261201",
    "us.anthropic.claude-opus-5-6-v1:0",
    "anthropic/claude-opus-5-6",
    "CLAUDE-OPUS-5-6",
  ]) {
    assert.equal(normalizeModel(name), "claude-opus-5-6", name);
  }
  assert.equal(normalizeModel("gpt-6.3-astra-high"), "gpt-6.3-astra");
  assert.equal(normalizeModel("gpt-5.1-codex-max"), "gpt-5.1-codex-max");
});

test("usage-clock.json adds prices; a missing file uses defaults and a broken file fails closed", async (t) => {
  const file = path.join(await tempDir(t), "usage-clock.json");
  assert.deepEqual(readConfig(file), DEFAULT_CONFIG);
  const prices = { "in-house": { input: 1, output: 2, cacheRead: 0.5 } };
  await writeFile(file, `\uFEFF${JSON.stringify({ prices })}`);
  const config = readConfig(file);
  near(costOf(request("in-house", { input: M, output: M, cacheWrite: M }), config), 4.25);
  assert.equal(config.claudeLimits, true);

  t.mock.method(console, "warn", () => {});
  await writeFile(file, "{ not json, and of another length");
  const later = new Date(Date.now() + 5000);
  await (await import("node:fs/promises")).utimes(file, later, later);
  assert.deepEqual(readConfig(file), { ...DEFAULT_CONFIG, claudeLimits: false });
});

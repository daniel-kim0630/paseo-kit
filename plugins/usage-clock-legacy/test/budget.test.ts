import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { limitsChipText } from "../client/format";
import type { Balance, LimitWindow, ProviderLimits } from "../contracts.shared";
import { withBudget, type MonthSpend } from "../server/budget";
import { DEFAULT_CONFIG, readConfigState, type Config } from "../server/config";
import { T0, tempDir } from "./fixtures";

const none: ProviderLimits = {
  windows: [],
  balances: [],
  detail: null,
  observedAt: null,
  problem: null,
  refreshing: false,
};
const month = (usedPercent: number): LimitWindow => ({
  label: "Monthly",
  usedPercent,
  resetsAt: null,
  resetsText: null,
});
const plan = (rest: Partial<Balance>): Balance => ({
  label: "Plan",
  unit: "$",
  remaining: null,
  used: null,
  limit: null,
  unlimited: false,
  source: "plan",
  ...rest,
});

/** The chip after applying a budget, and how often the logs were asked. */
async function apply(
  agent: "claude" | "codex",
  limits: ProviderLimits,
  monthlyBudget: Config["monthlyBudget"],
  spend: MonthSpend | null = { usd: 20, unpriced: [] },
) {
  let reads = 0;
  const config = { ...DEFAULT_CONFIG, monthlyBudget };
  const read = async () => {
    reads += 1;
    return spend;
  };
  const result = await withBudget(agent, limits, config, read, T0);
  return { result, reads, chip: limitsChipText(result, T0) };
}

test("a budget gives the month's share and dollars left", async () => {
  const { chip, result } = await apply("claude", none, { claude: 50, codex: 1 });
  assert.equal(chip, "M 60% · Bal 30 $");
  assert.equal(result.windows[0]?.resetsAt, new Date(2027, 0, 1).getTime());
  assert.equal(result.balances[0]?.source, "budget");
  assert.equal((await apply("claude", none, { claude: 10 })).chip, "M 0% · Bal 0 $");
});

test("Codex can have a credit budget, a dollar budget or both", async () => {
  // $20 is 500 credits.
  assert.equal((await apply("codex", none, { codexCredits: 2000 })).chip, "M 75% · Bal 1,500 cr");
  const both = await apply("codex", none, { codex: 100, codexCredits: 1000 });
  assert.equal(both.chip, "M 50% · Bal 500 cr / 80 $");
  assert.equal((await apply("claude", none, { codexCredits: 1000 })).chip, null);
});

test("the plan's own numbers win, and nothing is shown twice", async () => {
  const limits = { ...none, windows: [month(42)], balances: [plan({ remaining: 7 })] };
  const own = await apply("claude", limits, { claude: 50 });
  assert.equal(own.chip, "M 58% · Bal 7 $");
  assert.equal(own.reads, 0);
  // Only what is missing is added.
  const share = await apply("claude", { ...none, windows: [month(42)] }, { claude: 50 });
  assert.equal(share.chip, "M 58% · Bal 30 $");
  assert.equal(share.result.windows.length, 1);
  // A plan that tells the spend but no limit.
  const spent = await apply("claude", { ...none, balances: [plan({ used: 40 })] }, { claude: 50 });
  assert.equal(spent.chip, "M 20% · Bal 10 $");
  assert.equal(spent.reads, 0);
  // A weekly or daily dollar balance (even with parenthesized timezone) must not suppress monthly budget or replace monthly spend.
  for (const label of ["Weekly spend", "Weekly spend (UTC)", "Daily spend (UTC)", "Monthly spend (Opus only)"]) {
    const scoped = {
      ...none,
      balances: [plan({ label, used: 5, limit: 25, remaining: 20 })],
    };
    const withScoped = await apply("claude", scoped, { claude: 100 }, { usd: 30, unpriced: [] });
    assert.equal(withScoped.reads, 1, label);
    assert.ok(
      withScoped.result.balances.some((b) => b.source === "budget" && b.remaining === 70),
      label,
    );
    assert.ok(
      withScoped.result.windows.some((w) => w.label === "Monthly budget" && w.usedPercent === 30),
      label,
    );
  }
  // A monthly balance with (UTC) still counts as the month's own spend.
  const monthlyUtc = {
    ...none,
    balances: [plan({ label: "Monthly spend (UTC)", used: 40 })],
  };
  const withUtc = await apply("claude", monthlyUtc, { claude: 100 });
  assert.equal(withUtc.reads, 0);
  assert.equal(withUtc.chip, "M 60% · Bal 60 $");
});

test("without a budget the logs are not read; before they are, no balance is guessed", async () => {
  const without = await apply("claude", none, {});
  assert.equal(without.result, none);
  assert.equal(without.reads, 0);
  const early = await apply("claude", none, { claude: 50 }, null);
  assert.equal(early.chip, null);
  assert.equal(early.result.refreshing, true);
});

test("says when the spend is incomplete or unknown, next to an earlier problem", async () => {
  const off = { ...none, problem: "Turned off in usage-clock.json." };
  const { result } = await apply(
    "claude",
    off,
    { claude: 50 },
    { usd: 1, unpriced: ["odd"], skippedFiles: 2 },
  );
  assert.match(result.problem ?? "", /^Turned off.* leaves out odd: no price known\./);
  assert.match(result.problem ?? "", /Could not read 2 log files/);
  const config = { ...DEFAULT_CONFIG, monthlyBudget: { claude: 50 } };
  const failed = await withBudget(
    "claude",
    none,
    config,
    () => Promise.reject(new Error("EIO")),
    T0,
  );
  assert.match(failed.problem ?? "", /EIO/);
  assert.deepEqual(failed.balances, []);
});

test("the new options are optional, and a wrong one fails closed", async (t) => {
  t.mock.method(console, "warn", () => {});
  const file = path.join(await tempDir(t), "usage-clock.json");
  const read = async (options: object) => {
    await writeFile(file, JSON.stringify(options));
    return readConfigState(file);
  };
  const good = await read({ monthlyBudget: { claude: 200 }, contextWindows: { claude: 200_000 } });
  assert.equal(good.error, null);
  assert.equal(good.config.monthlyBudget.claude, 200);
  assert.deepEqual((await read({})).config, DEFAULT_CONFIG);
  for (const wrong of [
    { monthlyBudget: { claude: -5 } },
    { monthlyBudget: { claud: 100 } },
    { monthlyBudget: { codexCredits: "100" } },
    { contextWindows: { claude: 0 } },
    { claudeLimit: false },
  ]) {
    const { config, error } = await read(wrong);
    assert.match(error ?? "", /Invalid/);
    assert.equal(config.claudeLimits, false);
    assert.deepEqual(config.monthlyBudget, {});
  }
});

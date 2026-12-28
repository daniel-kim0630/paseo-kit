import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodexLog, currentBalances, currentWindows } from "../server/codex-log";
import {
  codexCount,
  codexMeta,
  codexRecord,
  codexTokens,
  codexTurn,
  feed,
  iso,
  MINUTE,
  T0,
} from "./fixtures";

const parse = (rows: unknown[]) => feed(createCodexLog(), [codexMeta("a"), ...rows]);
const first = codexTokens(1000, 0, 10);
const second = codexTokens(1100, 1000, 20);
const both = codexTokens(2100, 1000, 30);

test("counts each request once, with cached tokens apart from the input", () => {
  const { requests } = parse([
    codexTurn("gpt-6.3-astra"),
    codexCount(first, first),
    // Repeated when only the rate limits changed.
    codexCount(first, first),
    codexCount(both, second),
  ]);
  assert.deepEqual(
    requests.map(({ model, input, cacheRead, output }) => [model, input, cacheRead, output]),
    [
      ["gpt-6.3-astra", 1000, 0, 10],
      ["gpt-6.3-astra", 100, 1000, 20],
    ],
  );
});

test("a response logged by itself is not counted again by its token count", () => {
  const compaction = codexTokens(9000, 8000, 300);
  const { requests } = parse([
    codexTurn("gpt-6.2-sol"),
    codexRecord("r1", first),
    codexCount(first, first),
    // Compactions are only in these records; the count after them says 0.
    codexRecord("r2", compaction, "gpt-6.3-astra"),
    codexCount(first, codexTokens(0, 0, 0)),
  ]);
  assert.deepEqual(
    requests.map(({ key, model, output }) => [key, model, output]),
    [
      ["r1", "gpt-6.2-sol", 10],
      ["r2", "gpt-6.3-astra", 300],
    ],
  );
});

test("a model picked during a turn applies from the next one", () => {
  const settings = {
    timestamp: iso(T0),
    type: "event_msg",
    payload: { type: "thread_settings_applied", thread_settings: { model: "gpt-6.2-sol" } },
  };
  const { requests } = parse([
    codexTurn("gpt-6.3-astra"),
    settings,
    codexCount(first, first),
    codexTurn("gpt-6.2-sol"),
    codexCount(both, second),
  ]);
  assert.deepEqual(
    requests.map(({ model }) => model),
    ["gpt-6.3-astra", "gpt-6.2-sol"],
  );
});

test("reads the plan limits, but not those of single models", () => {
  const limits = {
    limit_id: "codex",
    plan_type: "plus",
    primary: { used_percent: 25, window_minutes: 300, resets_at: (T0 + 60 * MINUTE) / 1000 },
    secondary: { used_percent: 40, window_minutes: 10_080, resets_at: null },
  };
  const other = { ...limits, limit_id: "codex_other", primary: { used_percent: 99 } };
  const { limits: reading } = parse([
    codexCount(first, first, limits),
    codexCount(both, second, other),
  ]);
  assert.ok(reading);
  assert.equal(reading.detail, "plus plan");
  assert.deepEqual(
    currentWindows(reading, T0).map(({ label, usedPercent }) => [label, usedPercent]),
    [
      ["5-hour", 25],
      ["Weekly", 40],
    ],
  );
  // The 5-hour window has reset since; the numbers in the log no longer hold.
  assert.equal(currentWindows(reading, T0 + 61 * MINUTE)[0]?.usedPercent, 0);
});

test("damaged and unrelated lines are skipped", () => {
  const log = createCodexLog();
  log.parse(Buffer.from('{"type":"event_msg","payload":{"type":"token_count"'));
  log.parse(Buffer.from('"token_count"'));
  log.parse(Buffer.from(""));
  assert.equal(log.state.requests.length, 0);
});

test("deduplicates repeated response_ids, merges count-before-record, and keeps distinct identical counts", () => {
  // 1. Repeated response_id must not be double-counted.
  const dup = parse([
    codexTurn("gpt-6.3-astra"),
    codexRecord("r1", first, "gpt-6.3-astra"),
    codexRecord("r1", first, "gpt-6.3-astra"),
    codexCount(first, first),
  ]);
  assert.equal(dup.requests.length, 1);
  assert.equal(dup.requests[0]?.key, "r1");

  // 2. token_count arriving before its matching token_usage_record must merge in place.
  const countFirst = parse([
    codexTurn("gpt-6.2-sol"),
    codexCount(first, first),
    codexRecord("r-late", first, "gpt-6.3-astra"),
  ]);
  assert.equal(countFirst.requests.length, 1);
  assert.equal(countFirst.requests[0]?.key, "r-late");
  assert.equal(countFirst.requests[0]?.model, "gpt-6.3-astra");

  // 3. Two distinct requests with identical token counts must both be counted.
  const doubledTotal = codexTokens(2000, 0, 20);
  const distinctSame = parse([
    codexTurn("gpt-6.3-astra"),
    codexRecord("r-a", first),
    codexCount(first, first),
    codexCount(doubledTotal, first, null, T0 + 2 * MINUTE),
  ]);
  assert.equal(distinctSame.requests.length, 2);
});

test("reads the context of the last reply and the window it has to fit", () => {
  const count = (total: ReturnType<typeof codexTokens>, last: object, window?: number) => {
    const row = codexCount(total, { ...first, ...last });
    return {
      ...row,
      payload: { ...row.payload, info: { ...row.payload.info, model_context_window: window } },
    };
  };
  const rows = [codexTurn("gpt-6.3-astra"), count(first, first, 258_400)];
  assert.deepEqual(parse(rows).context, {
    at: T0,
    tokens: 1010,
    window: 258_400,
    model: "gpt-6.3-astra",
  });
  // After a compaction only the total is set, and older rows may lack the window.
  const zero = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 700 };
  const { context } = parse([...rows, count(first, zero)]);
  assert.deepEqual([context?.tokens, context?.window], [700, 258_400]);
  assert.equal(parse([codexTurn("x")]).context, null);
});

const resets_at = (T0 + 60 * MINUTE) / 1000;
const limitsOf = (limits: object) => {
  const reading = parse([codexCount(first, first, { limit_id: "codex", ...limits })]).limits;
  assert.ok(reading);
  return reading;
};

test("recognizes a monthly window by its length", () => {
  for (const window_minutes of [40_320, 43_200, 43_800, 44_640]) {
    const reading = limitsOf({ primary: { used_percent: 42, window_minutes, resets_at } });
    assert.equal(currentWindows(reading, T0)[0]?.label, "Monthly", `${window_minutes}`);
  }
  const reading = limitsOf({ primary: { used_percent: 42, window_minutes: 20_160, resets_at } });
  assert.equal(currentWindows(reading, T0)[0]?.label, "14-day");
});

test("reads the credits left", () => {
  const credits = (value: object) =>
    currentBalances(limitsOf({ plan_type: "business", credits: value }), T0);
  const [left] = credits({ has_credits: true, unlimited: false, balance: "42.5" });
  assert.deepEqual([left?.unit, left?.remaining], ["credits", 42.5]);
  assert.equal(credits({ has_credits: true, unlimited: true, balance: null })[0]?.unlimited, true);
  assert.deepEqual(credits({ has_credits: false, unlimited: false, balance: "0" }), []);
  assert.deepEqual(credits({ has_credits: true, unlimited: false, balance: "?" }), []);
});

test("reads a member's monthly limit in dollars or credits", () => {
  const individual = { limit: "100", used: "82.5", remaining_percent: 17, resets_at };
  const usd = limitsOf({ individual_limit: { ...individual, unit: "usd" } });
  const [window] = currentWindows(usd, T0);
  assert.deepEqual([window?.label, window?.usedPercent], ["Monthly spend limit", 83]);
  const [left] = currentBalances(usd, T0);
  assert.deepEqual([left?.label, left?.unit, left?.remaining], ["Monthly spend limit", "$", 17.5]);

  // A new month: the numbers in the log no longer hold.
  const later = T0 + 61 * MINUTE;
  assert.equal(currentWindows(usd, later)[0]?.usedPercent, 0);
  assert.equal(currentBalances(usd, later)[0]?.remaining, 100);

  // Older versions name no unit; it was always credits.
  assert.equal(currentBalances(limitsOf({ individual_limit: individual }), T0)[0]?.unit, "credits");
  const unlimited = limitsOf({
    individual_limit: { ...individual, limit: "unlimited", remaining_percent: 100 },
  });
  assert.deepEqual(currentWindows(unlimited, T0), []);
  assert.deepEqual(
    currentBalances(unlimited, T0).map(({ remaining, used, unlimited: none }) => [
      remaining,
      used,
      none,
    ]),
    [[null, 82.5, true]],
  );

  // A zero monthly limit without remaining_percent still produces a 100% used (M 0%) window.
  const zeroLimit = limitsOf({ individual_limit: { limit: "0", used: "0", unit: "usd" } });
  assert.deepEqual(
    currentWindows(zeroLimit, T0).map(({ label, usedPercent }) => [label, usedPercent]),
    [["Monthly spend limit", 100]],
  );
  assert.equal(currentBalances(zeroLimit, T0)[0]?.remaining, 0);
});

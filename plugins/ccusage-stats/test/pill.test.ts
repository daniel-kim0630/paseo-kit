import assert from "node:assert/strict";
import { test } from "node:test";
import { pillLabel } from "../client/pill";
import { EMPTY_USAGE, type SessionMatch, type Usage } from "../shared/usage";

const matched = (patch: Partial<Usage>): SessionMatch => ({
  status: "matched",
  agentId: "a",
  providerSessionId: "s",
  earlierSegments: 0,
  session: {
    id: "s",
    agent: "claude",
    usage: { ...EMPTY_USAGE, ...patch },
    models: [],
    lastActivity: null,
  },
});

test("shows the cache hit rate of prompt tokens beside the total", () => {
  const pill = pillLabel(
    matched({
      inputTokens: 1_000,
      cacheCreationTokens: 10_000,
      cacheReadTokens: 126_500,
      outputTokens: 4_500,
      totalTokens: 142_000,
      cost: 1.5,
    }),
  );
  assert.deepEqual(pill, {
    visible: true,
    label: "142K · 92%",
    title: "Session usage: 142K tokens, 92% cache hit rate, $1.50",
  });
});

test("shows tokens alone for a session without cache data", () => {
  const pill = pillLabel(matched({ inputTokens: 900, outputTokens: 100, totalTokens: 1_000 }));
  assert.equal(pill.label, "1.00K");
  assert.equal(pill.title, "Session usage: 1.00K tokens, $0");
});

test("shows 0% once the cache is written but not read yet", () => {
  const pill = pillLabel(matched({ cacheCreationTokens: 500, totalTokens: 500 }));
  assert.equal(pill.label, "500 · 0%");
});

test("stays hidden without usage", () => {
  assert.deepEqual(pillLabel(undefined), { visible: false });
  assert.deepEqual(pillLabel(matched({})), { visible: false });
  assert.deepEqual(pillLabel({ status: "pending", agentId: "a", providerSessionId: "s" }), {
    visible: false,
  });
});

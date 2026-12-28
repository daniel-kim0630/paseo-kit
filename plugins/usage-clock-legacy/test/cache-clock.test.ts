import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheClock } from "../server/cache-clock";
import { createClaudeLog } from "../server/claude-log";
import { compaction, feed, iso, MINUTE, reply, T0, user } from "./fixtures";

const clockOf = (rows: unknown[], now = T0 + MINUTE, model: string | null = null) =>
  cacheClock(feed(createClaudeLog(), rows), model, now);

test("a 5-minute cache is warm for five minutes, a 1-hour one for sixty", () => {
  for (const [write, minutes] of [
    ["write5m", 5],
    ["write1h", 60],
  ] as const) {
    const rows = [reply({ [write]: 1000 })];
    const clock = clockOf(rows);
    assert.equal(clock?.ttlMinutes, minutes);
    assert.equal(clock.expiresAt, T0 + minutes * MINUTE);
    assert.equal(clock.state, "warm");
    assert.equal(clockOf(rows, T0 + minutes * MINUTE - 1)?.state, "warm");
    assert.equal(clockOf(rows, T0 + minutes * MINUTE)?.state, "expired");
  }
});

test("a mixed write goes by the conversation's shorter TTL, unless the log names it", () => {
  const mixed = { write1h: 5000, write5m: 100 };
  assert.equal(clockOf([reply(mixed)])?.ttlMinutes, 5);
  const named = reply({ ...mixed, row: { promptCacheRequested: "1h" } });
  assert.equal(clockOf([named])?.ttlMinutes, 60);
});

test("a pure read renews the cache with the TTL it was written with", () => {
  const clock = clockOf(
    [reply({ write1h: 1000 }), reply({ id: "msg_2", at: T0 + 30 * MINUTE, read: 1000 })],
    T0 + 80 * MINUTE,
  );
  assert.equal(clock?.ttlMinutes, 60);
  assert.equal(clock.expiresAt, T0 + 90 * MINUTE);
  assert.equal(clock.state, "warm");
});

test("the TTL counts from the start of the request, not the end of the reply", () => {
  const late = { at: T0 + 3 * MINUTE, write5m: 1000 };
  // From the logged request, when there is one.
  const sent = { type: "api-request", id: "r1", timestamp: iso(T0) };
  assert.equal(clockOf([sent, reply({ ...late, row: { requestRef: "r1" } })])?.startedAt, T0);
  // Else from the prompt or tool result before it.
  assert.equal(clockOf([user(T0), reply(late)])?.startedAt, T0);
  // Rows of the same reply after another prompt keep its start.
  const rows = [user(T0), reply(late), user(T0 + 2 * MINUTE), reply(late)];
  assert.equal(clockOf(rows)?.startedAt, T0);
});

test("a compaction ends the cache until the next cached reply", () => {
  const rows = [reply({ write1h: 1000 }), compaction(T0 + MINUTE)];
  const clock = clockOf(rows, T0 + 2 * MINUTE);
  assert.equal(clock?.state, "compacted");
  assert.equal(clock.warmCost, null);
  assert.equal(clock.coldCost, null);
  const next = reply({ id: "msg_2", at: T0 + 3 * MINUTE, write1h: 500 });
  assert.equal(clockOf([...rows, next], T0 + 4 * MINUTE)?.state, "warm");
});

test("another model starts cold, and switching back finds the earlier cache", () => {
  const rows = [reply({ write1h: 1000 })];
  assert.equal(clockOf(rows, T0, "claude-sonnet-5-6")?.state, "model-changed");
  for (const same of ["claude-opus-5-6[1m]", "opus", "default", "arn:aws:bedrock:x/abc", null]) {
    assert.equal(clockOf(rows, T0, same)?.state, "warm", `${same}`);
  }
  rows.push(
    reply({ id: "msg_2", at: T0 + 10 * MINUTE, model: "claude-sonnet-5-6", write1h: 1000 }),
  );
  const back = clockOf(rows, T0 + 11 * MINUTE, "claude-opus-5-6");
  assert.equal(back?.state, "warm");
  assert.equal(back.expiresAt, T0 + 60 * MINUTE);
});

test("subagents, notices and uncached replies do not touch the clock", () => {
  const rows = [
    reply({ write5m: 1000 }),
    reply({ id: "side", at: T0 + MINUTE, write5m: 10, row: { isSidechain: true } }),
    reply({ id: "error", at: T0 + MINUTE, model: "<synthetic>", write5m: 10 }),
    reply({ id: "small", at: T0 + MINUTE }),
  ];
  assert.equal(clockOf(rows)?.startedAt, T0);
  assert.equal(clockOf([reply()]), null);
});

test("compares the next prompt's cost with a warm and a cold cache", () => {
  const rows = [reply({ input: 0, output: 1000, read: 90_000, write1h: 10_000 })];
  const clock = clockOf(rows);
  // Opus 5.6: $0.20 to read and $8 to write a million tokens for an hour.
  assert.ok(Math.abs((clock?.warmCost ?? 0) - (0.1 * 0.2 + 0.001 * 8)) < 1e-9);
  assert.ok(Math.abs((clock?.coldCost ?? 0) - 0.101 * 8) < 1e-9);
  assert.equal(clock?.contextTokens, 101_000);
  assert.equal(clock?.lastHitRate, 0.9);
  assert.equal(clockOf(rows, T0 + 61 * MINUTE)?.warmCost, null);
});

test("a reply logged once per content block counts once, with its final output", () => {
  const state = feed(createClaudeLog(), [
    reply({ output: 1, write5m: 1000 }),
    reply({ output: 50, write5m: 1000 }),
    reply({ output: 20, write5m: 1000 }),
  ]);
  assert.deepEqual(
    [...state.requests.values()].map(({ output }) => output),
    [50],
  );
});

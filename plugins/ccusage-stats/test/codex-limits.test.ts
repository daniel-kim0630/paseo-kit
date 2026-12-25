import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  codexSessionsDir,
  createCodexLimitsReader,
  parseRateLimitsLine,
  readLatestInFile,
} from "../server/codex-limits";
import { settingsDefinition } from "../shared/limits";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
let root: string;
let now: number;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "codex-limits-"));
  now = Date.now();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const seconds = (ms: number) => Math.floor(ms / 1000);
const five = (percent: unknown, resetsAt = now + 60 * MINUTE) => ({
  used_percent: percent,
  window_minutes: 300,
  resets_at: seconds(resetsAt),
});
const week = (percent: unknown, resetsAt = now + 3 * DAY) => ({
  used_percent: percent,
  window_minutes: 10_080,
  resets_at: seconds(resetsAt),
});

const event = (rateLimits: unknown, at = now) =>
  JSON.stringify({
    timestamp: new Date(at).toISOString(),
    type: "event_msg",
    payload: { type: "token_count", info: null, rate_limits: rateLimits },
  });
const codex = (primary: unknown, secondary: unknown = null) => ({
  limit_id: "codex",
  primary,
  secondary,
});

/** Writes a rollout log under YYYY/MM/DD, last written at `mtime`. */
function log(day: string, name: string, lines: string[], mtime = now): string {
  const dir = path.join(root, ...day.split("/"));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-${name}.jsonl`);
  writeFileSync(file, `${lines.join("\n")}\n`);
  utimesSync(file, mtime / 1000, mtime / 1000);
  return file;
}

const read = () => createCodexLimitsReader({ enabled: true }, () => root).read();

test("reads both windows and converts resets_at from epoch seconds", async () => {
  log("2026/12/25", "a", [event(codex(five(24), week(30)))]);
  const state = await read();
  assert.equal(state.error, null);
  assert.equal(state.observedAt, now);
  assert.deepEqual(
    state.windows.map(({ minutes, percent, resetsAt, reset }) => [
      minutes,
      percent,
      resetsAt,
      reset,
    ]),
    [
      [300, 24, seconds(now + 60 * MINUTE) * 1000, false],
      [10_080, 30, seconds(now + 3 * DAY) * 1000, false],
    ],
  );
});

test("tells windows by their length: a weekly-only plan logs it as primary", async () => {
  log("2026/12/25", "a", [event(codex(week(12)))]);
  const { windows } = await read();
  assert.deepEqual(
    windows.map((entry) => [entry.minutes, entry.percent]),
    [[10_080, 12]],
  );
});

test("takes the latest event, not the latest file", async () => {
  // Touched last, but its last event is old; the resumed session in an old folder is newest.
  log("2026/12/25", "touched", [event(codex(five(90)), now - 2 * DAY)], now);
  log("2026/08/22", "resumed", [event(codex(five(41)), now - MINUTE)], now - MINUTE);
  log("2026/12/24", "older", [event(codex(five(70)), now - DAY)], now - DAY);
  assert.equal((await read()).windows[0]?.percent, 41);
});

test("skips null, malformed and unrelated lines", async () => {
  log("2026/12/25", "a", [
    event(codex(five(33))),
    event(null),
    event(codex(null)),
    event(codex(five(null))),
    event(codex(five("80"))),
    '{"rate_limits": broken',
    JSON.stringify({ type: "response_item", payload: { text: '"rate_limits"' } }),
    JSON.stringify({ timestamp: "never", type: "event_msg", payload: { type: "token_count" } }),
    '{"type":"event_msg","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","pri',
  ]);
  assert.equal((await read()).windows[0]?.percent, 33);
  assert.equal(parseRateLimitsLine("null"), null);
});

test("ignores model-specific limits and only reports the general codex plan limit", async () => {
  const other = { limit_id: "codex_other", primary: five(99) };
  log("2026/12/25", "a", [event(codex(five(20)), now - MINUTE), event(other)]);
  log("2026/12/25", "b", [event(other)]);
  assert.equal((await read()).windows[0]?.percent, 20);
  rmSync(path.join(root, "2026/12/25/rollout-a.jsonl"));
  // Model-specific limits must never be shown as the overall Codex plan limit.
  assert.deepEqual((await read()).windows, []);
  // Older logs without limit_id are still treated as the general codex plan limit.
  log("2026/12/25", "legacy", [event({ primary: five(18) })]);
  assert.equal((await read()).windows[0]?.percent, 18);
});

test("retries a transiently unreadable log on the next scan instead of caching null", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const file = log("2026/12/25", "locked", [event(codex(five(42)), now - MINUTE)]);
  const reader = createCodexLimitsReader({ enabled: true }, () => root);
  chmodSync(file, 0o000);
  try {
    assert.deepEqual((await reader.read()).windows, []);
    chmodSync(file, 0o644);
    t.mock.timers.enable({ apis: ["Date"], now: now + MINUTE });
    assert.equal((await reader.read()).windows[0]?.percent, 42);
  } finally {
    chmodSync(file, 0o644);
  }
});

test("shows a window whose reset time has passed as empty", async () => {
  log("2026/12/24", "a", [event(codex(five(90, now - MINUTE), week(55)), now - DAY)]);
  const [short, long] = (await read()).windows;
  assert.deepEqual([short?.percent, short?.resetsAt, short?.reset], [0, null, true]);
  assert.deepEqual([long?.percent, long?.reset], [55, false]);
});

test("without a reset time, a window ends after its length", async () => {
  const bare = (percent: number, minutes: number) => ({
    used_percent: percent,
    window_minutes: minutes,
  });
  log("2026/12/24", "a", [event(codex(bare(90, 300), bare(55, 10_080)), now - DAY)]);
  const { windows } = await read();
  assert.deepEqual(
    windows.map((entry) => [entry.percent, entry.reset]),
    [
      [0, true],
      [55, false],
    ],
  );
});

test("reads from the tail, across chunks, long lines and multi-byte text", async () => {
  const long = JSON.stringify({ type: "response_item", text: "한글".repeat(300_000) });
  const file = log("2026/12/25", "a", [event(codex(five(5))), event(codex(five(61))), long]);
  assert.equal((await readLatestInFile(file))?.windows[0]?.percent, 61);
  // Past the tail limit, the head of the file is never read.
  const far = log("2026/12/25", "b", [event(codex(five(61))), ...Array(6).fill(long)]);
  assert.equal(await readLatestInFile(far), null);
});

test("picks up new events in a log it has already read", async (t) => {
  const file = log("2026/12/25", "a", [event(codex(five(10)), now - MINUTE)]);
  const reader = createCodexLimitsReader({ enabled: true }, () => root);
  assert.equal((await reader.read()).windows[0]?.percent, 10);
  appendFileSync(file, `${event(codex(five(15)))}\n`);
  t.mock.timers.enable({ apis: ["Date"], now: now + MINUTE });
  assert.equal((await reader.read()).windows[0]?.percent, 15);
});

test("has nothing to show without Codex, or while off", async () => {
  const none = await createCodexLimitsReader({ enabled: true }, () =>
    path.join(root, "missing"),
  ).read();
  assert.deepEqual(none, { enabled: true, windows: [], observedAt: null, error: null });
  let asked = false;
  const off = createCodexLimitsReader({ enabled: false }, () => {
    asked = true;
    return root;
  });
  assert.equal((await off.read()).enabled, false);
  assert.equal(asked, false);
});

test("finds the logs under CODEX_HOME, or ~/.codex", () => {
  const before = process.env.CODEX_HOME;
  try {
    process.env.CODEX_HOME = root;
    assert.equal(codexSessionsDir(), path.join(root, "sessions"));
    delete process.env.CODEX_HOME;
    assert.equal(codexSessionsDir(), path.join(os.homedir(), ".codex", "sessions"));
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("is on for settings saved before it existed, which keep their values", () => {
  const saved = {
    claudeLimits: {
      enabled: true,
      claudePath: "/opt/claude",
      minRefreshMinutes: 10,
      interactiveFallback: false,
    },
  };
  assert.deepEqual(settingsDefinition.schema.parse(saved), {
    ...saved,
    codexLimits: { enabled: true },
  });
});

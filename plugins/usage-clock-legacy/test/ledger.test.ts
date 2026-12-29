import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { appendFile, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { claudeSessionOf, defaultRoots, Ledger } from "../server/ledger";
import {
  codexCount,
  codexMeta,
  codexRecord,
  codexTokens,
  codexTurn,
  jsonl,
  MINUTE,
  reply,
  T0,
  tempDir,
  writeLog,
} from "./fixtures";

const CODEX_ID = "01a00000-0000-7000-8000-00000000000a";
const FORK_ID = "01a00000-0000-7000-8000-00000000000b";
const PART_ID = "01a00000-0000-7000-8000-00000000000c";

async function setUp(t: TestContext) {
  const root = await tempDir(t);
  const claude = path.join(root, "claude");
  const codex = path.join(root, "codex");
  let now = T0 + MINUTE;
  const ledger = new Ledger(
    () => ({ claude: [claude], codex: [codex] }),
    () => now,
  );
  return {
    ledger,
    claudeLog: (name: string) => path.join(claude, "C--Users-me-work", name),
    codexLog: (name: string) => path.join(codex, "2026", "12", "28", `rollout-t-${name}`),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const outputs = async (ledger: Ledger) =>
  Object.fromEntries(
    ((await ledger.report()).monthly.at(-1)?.models ?? []).map(({ model, usage }) => [
      model,
      usage.output,
    ]),
  );

test("adds up both agents by day and month, with contiguous periods", async (t) => {
  const { ledger, claudeLog, codexLog } = await setUp(t);
  await writeLog(claudeLog("s1.jsonl"), [
    reply({ output: 100 }),
    reply({ id: "old", at: T0 - 24 * 60 * MINUTE, output: 7, model: "claude-unheard-of" }),
  ]);
  const used = codexTokens(1000, 900, 10);
  await writeLog(codexLog(`${CODEX_ID}.jsonl`), [
    codexMeta(CODEX_ID),
    codexTurn("gpt-6.3-astra"),
    codexCount(used, used),
  ]);
  const report = await ledger.report();
  assert.equal(report.scanning, null);
  assert.equal(report.daily.length, 30);
  assert.equal(report.monthly.length, 12);
  assert.equal(report.daily.at(-1)?.usage.output, 110);
  assert.equal(report.daily.at(-2)?.usage.output, 7);
  assert.equal(report.monthly.at(-1)?.usage.output, 117);
  assert.deepEqual(report.unpriced, ["claude-unheard-of"]);
});

test("missing folders are empty, not an error", async (t) => {
  const { ledger } = await setUp(t);
  const report = await ledger.report();
  assert.equal(report.error, null);
  assert.equal(report.monthly.at(-1)?.usage.cost, 0);
  assert.equal(await ledger.codexLimits(), null);
});

test("replies copied into a resumed session count once; subagents belong to their session", async (t) => {
  const { ledger, claudeLog } = await setUp(t);
  await writeLog(claudeLog("s1.jsonl"), [reply({ output: 100, write5m: 10 })]);
  await writeLog(claudeLog("s2.jsonl"), [
    reply({ output: 100, write5m: 10 }),
    reply({ id: "msg_2", output: 1 }),
  ]);
  await writeLog(path.join(claudeLog("s1"), "subagents", "agent-x.jsonl"), [
    reply({ id: "sub", output: 1000, model: "claude-haiku-5-5", row: { isSidechain: true } }),
  ]);
  assert.deepEqual(await outputs(ledger), { "claude-opus-5-6": 101, "claude-haiku-5-5": 1000 });
  const [one, two] = await ledger.agents([
    { agentId: "a", sessionId: "s1", model: null },
    { agentId: "b", sessionId: "s2", model: null },
  ]);
  assert.equal(one?.usage?.output, 1100);
  assert.equal(one?.clock?.model, "claude-opus-5-6");
  assert.equal(two?.usage?.output, 101);
});

test("a fork's copied history counts for the parent only", async (t) => {
  const { ledger, codexLog } = await setUp(t);
  const used = codexTokens(1000, 0, 10);
  const more = codexTokens(1000, 900, 5);
  const history = [codexTurn("gpt-6.2-sol"), codexCount(used, used), codexRecord("r1", more)];
  await writeLog(codexLog(`${CODEX_ID}.jsonl`), [codexMeta(CODEX_ID), ...history]);
  await writeLog(codexLog(`${FORK_ID}.jsonl`), [
    codexMeta(FORK_ID, CODEX_ID),
    ...history,
    codexRecord("r2", codexTokens(1000, 900, 3)),
  ]);
  assert.deepEqual(await outputs(ledger), { "gpt-6.2-sol": 18 });
  const [fork] = await ledger.agents([{ agentId: "f", sessionId: FORK_ID, model: null }]);
  assert.equal(fork?.source, "codex");
  assert.equal(fork?.usage?.output, 3);
  assert.equal(fork?.clock, null);
});

test("a thread continued in a second log is one session", async (t) => {
  const { ledger, codexLog } = await setUp(t);
  for (const [name, id, output] of [
    [`${CODEX_ID}.jsonl`, "r1", 10],
    [`${CODEX_ID}_${PART_ID}.jsonl`, "r2", 5],
  ] as const) {
    await writeLog(codexLog(name), [
      codexMeta(CODEX_ID),
      codexTurn("gpt-6.2-sol"),
      codexRecord(id, codexTokens(1000, 0, output)),
    ]);
  }
  const [status] = await ledger.agents([{ agentId: "a", sessionId: CODEX_ID, model: null }]);
  assert.equal(status?.usage?.output, 15);
});

test("reads logs Codex has compressed, once", async (t) => {
  const { ledger, codexLog, advance } = await setUp(t);
  const used = codexTokens(1000, 0, 10);
  const rows = [codexMeta(CODEX_ID), codexTurn("gpt-6.2-sol"), codexCount(used, used)];
  const plain = await writeLog(codexLog(`${CODEX_ID}.jsonl`), rows);
  await writeFile(`${plain}.zst`, await promisify(zlib.zstdCompress)(jsonl(rows)));
  assert.deepEqual(await outputs(ledger), { "gpt-6.2-sol": 10 });
  await rm(plain);
  advance(MINUTE);
  assert.deepEqual(await outputs(ledger), { "gpt-6.2-sol": 10 });
});

test("follows a growing log, leaving a half-written line for later", async (t) => {
  const { ledger, claudeLog } = await setUp(t);
  const file = await writeLog(claudeLog("s1.jsonl"), [reply({ output: 1 })]);
  assert.deepEqual(await outputs(ledger), { "claude-opus-5-6": 1 });
  const next = jsonl([reply({ id: "é", output: 2 })]);
  const bytes = Buffer.from(next);
  const half = bytes.indexOf(0xc3) + 1;
  await appendFile(file, bytes.subarray(0, half));
  assert.deepEqual(await outputs(ledger), { "claude-opus-5-6": 1 });
  await appendFile(file, bytes.subarray(half));
  assert.deepEqual(await outputs(ledger), { "claude-opus-5-6": 3 });
  // Rewritten and shorter: read from the start.
  await writeFile(file, jsonl([reply({ id: "new", output: 5 })]));
  assert.deepEqual(await outputs(ledger), { "claude-opus-5-6": 5 });
});

test("one unreadable log does not stop the others", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { ledger, claudeLog, codexLog } = await setUp(t);
  await writeLog(claudeLog("s1.jsonl"), [reply({ output: 1 })]);
  await mkdir(path.dirname(codexLog("x")), { recursive: true });
  await writeFile(codexLog(`${CODEX_ID}.jsonl.zst`), "not zstd at all");
  const report = await ledger.report();
  assert.equal(report.skippedFiles, 1);
  assert.equal(report.monthly.at(-1)?.usage.output, 1);
});

test("a long first scan answers with its progress and carries on", async (t) => {
  const { ledger, claudeLog } = await setUp(t);
  for (let index = 0; index < 50; index += 1) {
    await writeLog(claudeLog(`s${index}.jsonl`), [reply({ id: `m${index}`, output: 1 })]);
  }
  const early = await ledger.report(0);
  assert.ok(early.scanning);
  const later = await ledger.report();
  assert.equal(later.scanning, null);
  assert.equal(later.monthly.at(-1)?.usage.output, 50);
});

test("an unknown session has no source", async (t) => {
  const { ledger } = await setUp(t);
  const statuses = await ledger.agents([
    { agentId: "a", sessionId: null, model: null },
    { agentId: "b", sessionId: "nope", model: "x" },
  ]);
  assert.deepEqual(
    statuses.map(({ agentId, source, usage }) => [agentId, source, usage]),
    [
      ["a", null, null],
      ["b", null, null],
    ],
  );
});

test("finds the logs in the usual and the configured folders", () => {
  assert.deepEqual(defaultRoots({}, "/home/me"), {
    claude: ["/home/me/.claude/projects", "/home/me/.config/claude/projects"].map(path.normalize),
    codex: ["/home/me/.codex/sessions", "/home/me/.codex/archived_sessions"].map(path.normalize),
  });
  const configured = defaultRoots({ CLAUDE_CONFIG_DIR: "/a, /b", CODEX_HOME: "/c" }, "/home/me");
  assert.deepEqual(configured.claude, ["/a/projects", "/b/projects"].map(path.normalize));
  assert.equal(configured.codex[0], path.normalize("/c/sessions"));
  assert.deepEqual(claudeSessionOf("/r", path.join("/r", "p", "s", "subagents", "x.jsonl")), {
    id: "s",
    main: false,
  });
});

test("adds up each agent's spend of this calendar month, once the logs are read", async (t) => {
  const { ledger, claudeLog, codexLog, advance } = await setUp(t);
  const file = await writeLog(claudeLog("s1.jsonl"), [
    reply({ input: 0, output: 50_000 }),
    reply({ id: "before", at: T0 - 40 * 24 * 60 * MINUTE, output: 1_000_000 }),
    reply({ id: "odd", model: "claude-unheard-of" }),
  ]);
  const used = codexTokens(1_000_000, 0, 0);
  await writeLog(codexLog(`${CODEX_ID}.jsonl`), [
    codexMeta(CODEX_ID),
    codexTurn("gpt-5-mini"),
    codexCount(used, used),
  ]);
  for (let index = 0; index < 50; index += 1) {
    const old = reply({ id: `m${index}`, at: T0 - 40 * 24 * 60 * MINUTE });
    await writeLog(claudeLog(`old${index}.jsonl`), [old]);
  }
  assert.equal(await ledger.monthSpend("claude", 0), null);
  await ledger.report();
  const claude = await ledger.monthSpend("claude");
  assert.ok(Math.abs((claude?.usd ?? 0) - 1) < 1e-9);
  assert.deepEqual(claude?.unpriced, ["claude-unheard-of"]);
  assert.ok(Math.abs(((await ledger.monthSpend("codex"))?.usd ?? 0) - 0.25) < 1e-9);

  // Polls within a minute share one count.
  await appendFile(file, jsonl([reply({ id: "more", input: 0, output: 50_000 })]));
  assert.equal((await ledger.monthSpend("claude"))?.usd, claude?.usd);
  assert.equal(claude?.skippedFiles, 0);
  advance(MINUTE);
  assert.ok(Math.abs(((await ledger.monthSpend("claude"))?.usd ?? 0) - 2) < 1e-9);
});

test("sessions of both agents come with their context window", async (t) => {
  const { ledger, claudeLog, codexLog } = await setUp(t);
  await writeLog(claudeLog("s1.jsonl"), [reply({ input: 0, output: 100, read: 83_900 })]);
  const used = codexTokens(1000, 0, 10);
  const row = codexCount(used, used);
  await writeLog(codexLog(`${CODEX_ID}.jsonl`), [
    codexMeta(CODEX_ID),
    codexTurn("gpt-6.3-astra"),
    {
      ...row,
      payload: { ...row.payload, info: { ...row.payload.info, model_context_window: 828_400 } },
    },
  ]);
  const [claude, codex] = await ledger.agents([
    { agentId: "a", sessionId: "s1", model: "opus" },
    { agentId: "b", sessionId: CODEX_ID, model: null },
  ]);
  assert.equal(claude?.context?.tokens, 84_000);
  assert.deepEqual(codex?.context, { tokens: 1010, window: 828_400, model: "gpt-6.3-astra" });
});

/** The files looked at and the folders listed since the last call. */
function watchDisk(t: TestContext) {
  const stat = t.mock.method(fs, "stat");
  const lstat = t.mock.method(fs, "lstat");
  const readdir = t.mock.method(fs, "readdir");
  return () => {
    const names = (calls: { arguments: unknown[] }[]) =>
      calls.map((call) => path.basename(String(call.arguments[0]))).sort();
    const seen = {
      files: names([...stat.mock.calls, ...lstat.mock.calls]),
      folders: names(readdir.mock.calls),
    };
    stat.mock.resetCalls();
    lstat.mock.resetCalls();
    readdir.mock.resetCalls();
    return seen;
  };
}

const DAY = 24 * 60 * MINUTE;
const age = (file: string, ms: number) =>
  utimes(file, new Date(T0 + MINUTE - ms), new Date(T0 + MINUTE - ms));

test("old logs are looked at every ten minutes, and one that grows every time", async (t) => {
  const { ledger, claudeLog, advance } = await setUp(t);
  await age(await writeLog(claudeLog("new.jsonl"), [reply({ id: "a", output: 1 })]), MINUTE);
  const old = await writeLog(claudeLog("old.jsonl"), [reply({ id: "b", output: 2 })]);
  await age(old, 3 * DAY);
  const seen = watchDisk(t);
  assert.deepEqual(await outputs(ledger), { "claude-opus-5-6": 3 });
  seen();

  advance(MINUTE);
  await ledger.report();
  assert.deepEqual(seen().files, ["new.jsonl"]);

  // As on Windows, where the time of an open log can stand still.
  await appendFile(old, jsonl([reply({ id: "c", output: 4 })]));
  await age(old, 3 * DAY);
  advance(10 * MINUTE);
  assert.deepEqual(await outputs(ledger), { "claude-opus-5-6": 7 });
  seen();
  advance(MINUTE);
  await ledger.report();
  assert.deepEqual(seen().files, ["new.jsonl", "old.jsonl"]);
});

test("a session polled every ten seconds lists the folders once a minute", async (t) => {
  const { ledger, claudeLog, advance } = await setUp(t);
  const file = await writeLog(claudeLog("s1.jsonl"), [reply({ output: 1 })]);
  const subagents = path.join(claudeLog("s1"), "subagents");
  const finished = await writeLog(path.join(subagents, "agent-x.jsonl"), [
    reply({ id: "sub", output: 10, row: { isSidechain: true } }),
  ]);
  await age(finished, 60 * MINUTE);
  await writeLog(claudeLog("other.jsonl"), [reply({ id: "other" })]);
  const ask = async () =>
    (await ledger.agents([{ agentId: "a", sessionId: "s1", model: null }]))[0]?.usage?.output;
  const seen = watchDisk(t);
  assert.equal(await ask(), 11);
  assert.ok(seen().folders.includes("claude"));

  for (let round = 0; round < 5; round += 1) {
    advance(10_000);
    assert.equal(await ask(), 11);
    // Neither the other session nor the finished subagent, and no listing of everything.
    assert.deepEqual(seen(), { files: ["s1.jsonl"], folders: ["subagents"] });
  }
  // A new reply and a new subagent do not wait for the listing.
  await appendFile(file, jsonl([reply({ id: "next", output: 100 })]));
  await writeLog(path.join(subagents, "agent-y.jsonl"), [
    reply({ id: "sub2", output: 1000, row: { isSidechain: true } }),
  ]);
  assert.equal(await ask(), 1111);
  advance(10_000);
  seen();
  await ask();
  assert.ok(seen().folders.includes("claude"));
});

test("a new session is found by the next poll; one that never comes is not searched for forever", async (t) => {
  const { ledger, claudeLog, advance } = await setUp(t);
  const ask = async () =>
    (await ledger.agents([{ agentId: "a", sessionId: "s1", model: null }]))[0]?.source;
  assert.equal(await ask(), null);
  await writeLog(claudeLog("s1.jsonl"), [reply()]);
  advance(10_000);
  assert.equal(await ask(), "claude");

  const seen = watchDisk(t);
  const strange = async () => {
    await ledger.agents([{ agentId: "b", sessionId: "of-another-provider", model: null }]);
    return seen().folders.filter((name) => name === "claude").length;
  };
  for (let round = 0; round < 12; round += 1) {
    advance(10_000);
    await strange();
  }
  let lists = 0;
  for (let round = 0; round < 12; round += 1) {
    advance(10_000);
    lists += await strange();
  }
  assert.ok(lists <= 3, `${lists} listings in two minutes`);
});

test("Codex limits check recent logs only, once for views asking together", async (t) => {
  const { ledger, codexLog, advance } = await setUp(t);
  const used = codexTokens(1000, 0, 10);
  const limits = (percent: number) => ({
    primary: { used_percent: percent, window_minutes: 300, resets_at: T0 / 1000 + 3600 },
  });
  const old = await writeLog(codexLog(`${FORK_ID}.jsonl`), [
    codexMeta(FORK_ID),
    codexCount(used, used, limits(1), T0 - 3 * DAY),
  ]);
  await age(old, 3 * DAY);
  const file = await writeLog(codexLog(`${CODEX_ID}.jsonl`), [
    codexMeta(CODEX_ID),
    codexCount(used, used, limits(20)),
  ]);
  const percent = async () => (await ledger.codexLimits())?.windows[0]?.usedPercent;
  const seen = watchDisk(t);
  assert.equal(await percent(), 20);
  seen();
  assert.equal(await percent(), 20);
  assert.deepEqual(seen().files, []);
  await appendFile(file, jsonl([codexCount(used, used, limits(30), T0 + 1000)]));
  advance(10_000);
  assert.equal(await percent(), 30);
  assert.ok(!seen().files.includes(path.basename(old)));
});

test("unchanged totals are not added up again, but a new day or price is", async (t) => {
  const { ledger, claudeLog, advance } = await setUp(t);
  await writeLog(claudeLog("s1.jsonl"), [reply({ output: 1 })]);
  const first = await ledger.report();
  advance(MINUTE);
  const second = await ledger.report();
  assert.equal(second.daily, first.daily);
  assert.equal(second.generatedAt, first.generatedAt + MINUTE);
  advance(DAY);
  assert.equal((await ledger.report()).daily.at(-2)?.usage.output, 1);

  const home = await tempDir(t);
  const before = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => {
    if (before === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = before;
  });
  const spent = async () => (await ledger.monthSpend("claude"))?.usd ?? 0;
  const listed = await spent();
  const price = { input: 0, output: 1_000_000, cacheRead: 0 };
  await writeFile(
    path.join(home, "usage-clock.json"),
    JSON.stringify({ prices: { "claude-opus-5-6": price } }),
  );
  assert.notEqual(await spent(), listed);
  assert.equal(await spent(), 1);
});

test("monthSpend reuses a background scan that finished after a patience timeout", async (t) => {
  const { ledger, claudeLog, advance } = await setUp(t);
  const file = await writeLog(claudeLog("s1.jsonl"), [reply({ input: 0, output: 50_000 })]);
  for (let index = 0; index < 50; index += 1) {
    await writeLog(claudeLog(`extra${index}.jsonl`), [
      reply({ id: `e${index}`, at: T0 - 40 * DAY }),
    ]);
  }
  assert.ok(Math.abs(((await ledger.monthSpend("claude"))?.usd ?? 0) - 1) < 1e-9);

  // Append more usage, advance past the 60s TTL, and time out immediately (patienceMs = 0).
  await appendFile(file, jsonl([reply({ id: "more", input: 0, output: 50_000 })]));
  advance(65_000);
  // Times out while the background scan runs, returning the previous cached value.
  assert.ok(Math.abs(((await ledger.monthSpend("claude", 0))?.usd ?? 0) - 1) < 1e-9);
  // Wait for the in-flight background scan to settle.
  await (ledger as unknown as { scan: Promise<void> | null }).scan;
  // Next monthSpend call (even with patienceMs = 0 and past another 60s) reuses the completed scan instead of staying stale.
  advance(65_000);
  assert.ok(Math.abs(((await ledger.monthSpend("claude", 0))?.usd ?? 0) - 2) < 1e-9);
});

test("expired missing-session search entries are pruned over time", async (t) => {
  const { ledger, advance } = await setUp(t);
  const searches = (ledger as unknown as { searches: Map<string, unknown> }).searches;
  await ledger.agents([{ agentId: "a", sessionId: "ghost-1", model: null }]);
  assert.equal(searches.size, 1);
  advance(6 * MINUTE);
  await ledger.agents([{ agentId: "b", sessionId: "ghost-2", model: null }]);
  assert.equal(searches.size, 1);
  assert.equal(searches.has("ghost-1"), false);
  assert.equal(searches.has("ghost-2"), true);
});

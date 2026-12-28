import assert from "node:assert/strict";
import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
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

  // Polls within half a minute share one count.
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

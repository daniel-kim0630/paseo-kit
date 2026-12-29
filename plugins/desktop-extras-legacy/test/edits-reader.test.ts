import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { readEditsRpc, type EditsReport } from "../edits.shared";
import type { FetchChat } from "../server/edits/chat";
import { LogFile } from "../server/edits/log-file";
import { EditsReader } from "../server/edits/reader";

const at = (second: number) => new Date(Date.UTC(2026, 11, 29, 10, 0, second)).toISOString();
const noChat: FetchChat = async () => {
  throw new Error("The chat was asked for");
};

async function setUp(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "edits-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const roots = { claude: [path.join(root, "projects")], codex: [path.join(root, "sessions")] };
  const clock = { now: Date.UTC(2026, 11, 29, 12) };
  const reader = new EditsReader(
    () => roots,
    () => clock.now,
  );
  const write = async (file: string, rows: unknown[]) => {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.appendFile(target, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  };
  const input = {
    agentId: "agent",
    provider: "claude",
    sessionId: "session" as string | null,
    cwd: "/work/my.app",
    turns: 20,
  };
  const read = async (rest: Partial<typeof input> = {}, chat = noChat) => {
    const result = await reader.read({ ...input, ...rest }, chat);
    // What the panel gets, checked as the host does.
    const report = readEditsRpc.output.parse(result);
    assert.ok(report.status === "ok");
    return report;
  };
  return { root, clock, reader, write, input, read };
}

const outline = ({ session, turns }: EditsReport) => ({
  session: [session.added, session.removed, session.fileCount],
  turns: turns.map(({ title, files }) => [
    title,
    ...files.map(({ label, kind, added, removed }) => `${label} ${kind} +${added} -${removed}`),
  ]),
});

const prompt = (id: string, text: unknown, second: number, rest = {}) => ({
  parentUuid: null,
  isSidechain: false,
  promptId: id,
  type: "user",
  message: { role: "user", content: text },
  uuid: `${id}-${second}`,
  timestamp: at(second),
  ...rest,
});
const result = (id: string, promptId: string, toolUseResult: unknown, second: number) =>
  prompt(promptId, [{ tool_use_id: id, type: "tool_result", content: "ok" }], second, {
    toolUseResult,
  });
const patch = (...lines: string[]) => [
  { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines },
];
const LOG = "projects/-work-my-app/session.jsonl";

test("Claude Code: edits by turn, read on where the last look ended", async (t) => {
  const { write, read, reader, input } = await setUp(t);
  await write(LOG, [
    { type: "api-request-blob", message: { role: "user", content: '"type":"user"' } },
    prompt("p1", "Caveat", 0, { isMeta: true }),
    prompt("p1", [{ type: "text", text: "Build it\nnow" }], 1),
    result("w1", "p1", { type: "create", filePath: "/work/my.app/a.ts", content: "1\n2\n3\n", structuredPatch: [], originalFile: null }, 2),
    result("e1", "p1", { filePath: "/work/my.app/a.ts", oldString: "1", newString: "x\ny", structuredPatch: patch("-1", "+x", "+y", " 2", "\\ No newline at end of file") }, 3),
    result("e1", "p1", { filePath: "/work/my.app/a.ts", structuredPatch: patch("-1", "+x", "+y") }, 3),
    result("e2", "p1", "Error: String to replace not found", 4),
    result("r1", "p1", { type: "text", file: { filePath: "/work/my.app/b.ts", content: '"structuredPatch":' } }, 5),
    result("w2", "p1", { type: "update", filePath: "/work/my.app/same.ts", content: "a", originalFile: "a", structuredPatch: [] }, 6),
    // The summary after a compaction belongs to the running turn.
    prompt("p1", "This session is being continued", 7, { isCompactSummary: true }),
    prompt("p1", "[Request interrupted by user]", 8),
    prompt("p2", "Thanks", 9),
  ]);
  const first = await read();
  assert.equal(first.source, "claude");
  assert.deepEqual(outline(first), {
    session: [5, 1, 1],
    turns: [["Thanks"], ["Build it", "a.ts new +5 -1"]],
  });
  assert.deepEqual(await reader.read({ ...input, known: first.version }, noChat), {
    status: "unchanged",
  });

  await write(LOG, [
    result("n1", "p2", { notebook_path: "/work/my.app/n.ipynb", original_file: "a\nb", updated_file: "a\nc\nd" }, 10),
  ]);
  const again = await reader.read({ ...input, known: first.version }, noChat);
  assert.ok(again.status === "ok");
  assert.deepEqual(outline(again).turns[0], ["Thanks", "n.ipynb edited +2 -1"]);
});

test("Claude Code: subagents count for the turn they worked in", async (t) => {
  const { write, read, clock } = await setUp(t);
  await write(LOG, [prompt("p1", "One", 1), prompt("p2", "Two", 20)]);
  const child = "projects/-work-my-app/session/subagents/agent-1.jsonl";
  const edited = (id: string, second: number) =>
    result(id, "x", { filePath: `/work/my.app/${id}.ts`, structuredPatch: patch("+a") }, second);
  await write(child, [prompt("x", "Do this", 2, { isSidechain: true }), edited("s1", 3)]);
  assert.deepEqual(outline(await read()).turns, [["Two"], ["One", "s1.ts edited +1 -0"]]);
  await write(child, [edited("s2", 21)]);
  clock.now += 61_000;
  assert.deepEqual(outline(await read()).turns[0], ["Two", "s2.ts edited +1 -0"]);
});

test("Claude Code: a session in another folder, and older versions without prompt ids", async (t) => {
  const { write, read } = await setUp(t);
  const old = (row: object) => ({ ...row, promptId: undefined });
  await write("projects/elsewhere/session.jsonl", [
    old(prompt("a", "One", 1)),
    old(result("e1", "a", { filePath: "/x.ts", structuredPatch: patch("+a") }, 2)),
    old(prompt("b", "Two", 3)),
  ]);
  assert.deepEqual(outline(await read()).turns, [["Two"], ["One", "/x.ts edited +1 -0"]]);
});

const THREAD = "01a072e3-a0c6-7250-b295-5f5ed453ca73";
const CHILD = "01a07313-3072-7ae0-a9a2-3270d5db044e";
const rollout = (id: string, day = "28", part = "") =>
  `sessions/2026/12/${day}/rollout-2026-12-${day}T10-00-00-${id}${part}.jsonl`;
const event = (payload: object, second = 1) => ({
  timestamp: at(second),
  type: "event_msg",
  payload,
});
const item = (turn: string, body: object, second = 1) =>
  event({ type: "item_completed", turn_id: turn, item: body }, second);
const message = (text: string) => ({ type: "UserMessage", content: [{ type: "text", text }] });

test("Codex: every file of a patch, with its subagents and later parts of the log", async (t) => {
  const { write, read, clock } = await setUp(t);
  const changes = {
    "/work/my.app/new.md": { type: "add", content: "1\n2\n" },
    "/work/my.app/src/b.ts": { type: "update", unified_diff: "@@ -1,2 +1,2 @@\n-a\n+b\n c", move_path: null },
    "/work/my.app/old.md": { type: "delete", content: "1\n" },
  };
  await write(rollout(THREAD), [
    item("t1", message("Build it")),
    item("t1", { type: "FileChange", id: "x1", changes, status: "completed" }),
    item("t1", { type: "FileChange", id: "x2", changes, status: "failed" }),
    item("t1", message("and one more thing")),
    item("t1", { type: "SubAgentActivity", kind: "started", agent_thread_id: CHILD }),
    item("t2", message("Next"), 30),
  ]);
  const one = { "/work/my.app/c.ts": { type: "add", content: "1" } };
  await write(rollout(CHILD), [
    // Its log starts with a copy of its parent's.
    item("t1", { type: "FileChange", id: "x1", changes, status: "completed" }),
    item("c1", { type: "FileChange", id: "x3", changes: one, status: "completed" }, 5),
  ]);
  const codex = { provider: "codex", sessionId: THREAD };
  const report = await read(codex);
  assert.equal(report.source, "codex");
  assert.deepEqual(outline(report), {
    session: [4, 2, 4],
    turns: [
      ["Next"],
      ["Build it", "c.ts new +1 -0", "new.md new +2 -0", "old.md deleted +0 -1", "src/b.ts edited +1 -1"],
    ],
  });

  // Continued on another day, in another file.
  await write(rollout(THREAD, "29", `_${CHILD}`), [
    item("t2", { type: "FileChange", id: "x4", changes: one, status: "completed" }, 40),
  ]);
  clock.now += 11_000;
  assert.deepEqual(outline(await read(codex)).turns[0], ["Next", "c.ts new +1 -0"]);
});

test("Codex: older logs", async (t) => {
  const { write, read } = await setUp(t);
  const call = (id: string, patchText: string) => ({
    type: "response_item",
    payload: { type: "custom_tool_call", call_id: id, name: "apply_patch", input: patchText },
  });
  const output = (id: string, text: string) => ({
    type: "response_item",
    payload: { type: "custom_tool_call_output", call_id: id, output: text },
  });
  const update = { update: { unified_diff: "@@ -1 +1,2 @@\n a\n+b", move_path: null } };
  await write(rollout(THREAD), [
    { type: "turn_context", payload: { turn_id: "t1" } },
    event({ type: "user_message", message: "One" }),
    call("c1", "*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n+z\n*** End Patch"),
    output("c1", '{"output":"Success. Updated the following files:\\nM a.ts\\n"}'),
    call("c2", "*** Begin Patch\n*** Add File: b.ts\n+y\n*** End Patch"),
    output("c2", "apply_patch verification failed"),
    { type: "turn_context", payload: { turn_id: "t2" } },
    event({ type: "user_message", message: "Two" }),
    // Here the edit is logged too, and must not count twice.
    call("c3", "*** Begin Patch\n*** Update File: a.ts\n@@\n+b\n*** End Patch"),
    event({ type: "patch_apply_end", call_id: "c3", turn_id: "t2", success: true, changes: { "/work/my.app/a.ts": update } }),
    output("c3", "Success. Updated the following files:\nM a.ts\n"),
  ]);
  assert.deepEqual(outline(await read({ provider: "codex", sessionId: THREAD })), {
    session: [3, 1, 1],
    turns: [
      ["Two", "a.ts edited +1 -0"],
      ["One", "a.ts edited +2 -1"],
    ],
  });
});

test("other agents: the chat, a page at a time and then only what is new", async (t) => {
  const { read, reader, input } = await setUp(t);
  const call = (callId: string, detail: object, status = "completed") => ({
    type: "tool_call",
    callId,
    name: "edit",
    status,
    error: null,
    detail,
  });
  const change = (filePath: string) => ({ type: "edit", filePath, oldString: "a\nb", newString: "a\nc" });
  const items: object[] = [
    { type: "user_message", text: "One" },
    call("1", change("src/a.ts")),
    call("2", { type: "write", filePath: "/work/my.app/w.md", content: "1\n2" }),
    call("3", change("failed.ts"), "failed"),
    call("4", { type: "shell", command: "ls" }),
    { type: "user_message", text: "Two" },
    call("5", change("later.ts"), "running"),
  ];
  let epoch = "e1";
  const asked: number[] = [];
  const chat: FetchChat = async ({ cursor, limit }) => {
    assert.ok(limit);
    const reset = cursor !== undefined && cursor.epoch !== epoch;
    const from = reset ? 0 : (cursor?.seq ?? 0);
    asked.push(from);
    const page = items.slice(from, from + 3);
    const end = from + page.length;
    return {
      epoch,
      reset,
      endCursor: page.length > 0 ? { epoch, seq: end } : null,
      hasNewer: page.length > 0 && end < items.length,
      entries: page.map((entry, index) => ({
        item: entry,
        timestamp: at(from + index),
        seqStart: from + index + 1,
      })),
    } as unknown as Awaited<ReturnType<FetchChat>>;
  };
  const gemini = { provider: "gemini", sessionId: "none" };
  const first = await read(gemini, chat);
  assert.equal(first.source, "chat");
  assert.deepEqual(outline(first).turns, [["Two"], ["One", "src/a.ts edited +1 -1", "w.md edited +2 -0"]]);
  assert.equal(first.session.approximate, true, "a written file may have been there before");
  assert.deepEqual(asked, [0, 3, 6]);

  asked.length = 0;
  const known = { ...input, ...gemini, known: first.version };
  assert.deepEqual(await reader.read(known, chat), { status: "unchanged" });
  assert.deepEqual(asked, [7]);
  // The end of a call comes as a new entry with the place of its start.
  items.push(call("5", change("later.ts")));
  assert.deepEqual(outline(await read(gemini, chat)).turns[0], ["Two", "later.ts edited +1 -1"]);

  epoch = "e2";
  items.splice(3);
  assert.deepEqual(outline(await read(gemini, chat)).turns, [
    ["One", "src/a.ts edited +1 -1", "w.md edited +2 -0"],
  ]);
});

test("a log that comes later replaces the chat, and one that goes is not missed", async (t) => {
  const { write, read, clock, root } = await setUp(t);
  const empty = (async () => ({
    epoch: "e",
    reset: false,
    endCursor: null,
    hasNewer: false,
    entries: [],
  })) as FetchChat;
  assert.equal((await read({}, empty)).source, "chat");
  await write(LOG, [prompt("p1", "One", 1)]);
  assert.equal((await read({}, empty)).source, "chat", "not looked for every time");
  clock.now += 31_000;
  assert.equal((await read()).source, "claude");
  await fs.rm(path.join(root, LOG));
  assert.equal((await read({}, empty)).source, "chat");
  assert.equal((await read({ sessionId: "../../secret" }, empty)).source, "chat");
});

test("LogFile skips oversized and newline-less corrupt lines without unbounded buffering", async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "logfile-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "corrupt.jsonl");
  const lines: string[] = [];
  const log = new LogFile(
    file,
    () => ({
      state: lines,
      parse(line) {
        lines.push(line.toString("utf8"));
      },
    }),
    64,
  );
  // First write: one valid line, one oversized newline-less tail.
  await fs.writeFile(file, `{"ok":1}\n${"x".repeat(200)}`);
  await log.update();
  assert.deepEqual(lines, ['{"ok":1}']);

  // Second write: finishes the corrupt line and appends another valid line.
  await fs.appendFile(file, `${"y".repeat(200)}\n{"ok":2}\n`);
  await log.update();
  assert.deepEqual(lines, ['{"ok":1}', '{"ok":2}']);

  // Third write: an oversized complete line in one chunk followed by a valid line.
  await fs.appendFile(file, `${"z".repeat(100)}\n{"ok":3}\n`);
  await log.update();
  assert.deepEqual(lines, ['{"ok":1}', '{"ok":2}', '{"ok":3}']);
});

test("LogFile detects mid-file mutation followed by append in a larger file", async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "logfile-mid-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "mid.jsonl");
  const log = new LogFile(file, () => {
    const seen: string[] = [];
    return {
      state: seen,
      parse(line) {
        const text = line.toString("utf8").trim();
        if (text) seen.push(text);
      },
    };
  });

  // 4,096-byte file with "old" sitting at offset 1,024 (outside head/mid/tail sample regions).
  const initial = Buffer.alloc(4096, " ");
  initial.write("old", 1024, "utf8");
  initial[4095] = 0x0a;
  await fs.writeFile(file, initial);
  await log.update();
  assert.deepEqual(log.state, ["old"]);

  // Mutate offset 1,024 in place ("old" -> "new", same length) AND append "extra\n" so size grows.
  const rewritten = Buffer.concat([Buffer.from(initial), Buffer.from("extra\n", "utf8")]);
  rewritten.write("new", 1024, "utf8");
  await fs.writeFile(file, rewritten);
  await log.update();
  assert.deepEqual(log.state, ["new", "extra"]);

  // Normal append without mutating the prefix keeps existing state and appends incrementally.
  await fs.appendFile(file, "more\n");
  await log.update();
  assert.deepEqual(log.state, ["new", "extra", "more"]);
});

test("version changes on shorter, same-size, larger and atomic rewrites, Codex updates, and stays short with many subagents", async (t) => {
  const { write, read, reader, input, root, clock } = await setUp(t);
  const logPath = path.join(root, LOG);
  const serialize = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

  // 1) Shorter rewrite with identical turn & edit counts.
  await write(LOG, [
    prompt("p1", "Edit", 1),
    result("e1", "p1", { filePath: "/work/my.app/a.ts", structuredPatch: patch("+a", "+b", "+c") }, 2),
  ]);
  const v1 = await read();
  assert.deepEqual(outline(v1).session, [3, 0, 1]);

  await fs.writeFile(
    logPath,
    serialize([
      prompt("p1", "Edit", 1),
      result("e1", "p1", { filePath: "/work/my.app/a.ts", structuredPatch: patch("+x") }, 2),
    ]),
  );
  const v2 = await reader.read({ ...input, known: v1.version }, noChat);
  assert.equal(v2.status, "ok");
  assert.notEqual(v2.version, v1.version);
  assert.deepEqual(outline(v2).session, [1, 0, 1]);

  // 2) Exact same-size in-place rewrite (same inode, same byte length, different edit).
  const beforeSame = await fs.readFile(logPath, "utf8");
  const sameSizeContent = serialize([
    prompt("p1", "Edit", 1),
    result("e1", "p1", { filePath: "/work/my.app/a.ts", structuredPatch: patch("-x") }, 2),
  ]);
  assert.equal(Buffer.byteLength(sameSizeContent), Buffer.byteLength(beforeSame));
  // Ensure coarse-grained Linux filesystem timestamps advance past the previous write.
  await new Promise((resolve) => setTimeout(resolve, 15));
  await fs.writeFile(logPath, sameSizeContent);
  const v3 = await reader.read({ ...input, known: v2.version }, noChat);
  assert.equal(v3.status, "ok");
  assert.notEqual(v3.version, v2.version);
  assert.deepEqual(outline(v3).session, [0, 1, 1]);

  // 3) Larger in-place rewrite (same inode, strictly larger byte length, replaced content).
  const largerContent = serialize([
    prompt("p1", "Edit", 1),
    result("e1", "p1", { filePath: "/work/my.app/a.ts", structuredPatch: patch("+1", "+2", "+3", "+4") }, 2),
  ]);
  assert.ok(Buffer.byteLength(largerContent) > Buffer.byteLength(sameSizeContent));
  await fs.writeFile(logPath, largerContent);
  const v4 = await reader.read({ ...input, known: v3.version }, noChat);
  assert.equal(v4.status, "ok");
  assert.notEqual(v4.version, v3.version);
  assert.deepEqual(outline(v4).session, [4, 0, 1]);

  // 4) Atomic replacement via rename (same byte length, different inode).
  const atomicSameSize = serialize([
    prompt("p1", "Edit", 1),
    result("e1", "p1", { filePath: "/work/my.app/a.ts", structuredPatch: patch("-1", "-2", "-3", "-4") }, 2),
  ]);
  assert.equal(Buffer.byteLength(atomicSameSize), Buffer.byteLength(largerContent));
  const tmpPath = `${logPath}.tmp`;
  await fs.writeFile(tmpPath, atomicSameSize);
  await fs.rename(tmpPath, logPath);
  const v5 = await reader.read({ ...input, known: v4.version }, noChat);
  assert.equal(v5.status, "ok");
  assert.notEqual(v5.version, v4.version);
  assert.deepEqual(outline(v5).session, [0, 4, 1]);

  // 5) Many subagents still keep version well within the 512-char RPC schema cap.
  for (let i = 0; i < 60; i += 1) {
    await write(`projects/-work-my-app/session/subagents/agent-${i}.jsonl`, [
      result(`s${i}`, "x", { filePath: `/work/my.app/s${i}.ts`, structuredPatch: patch("+x") }, 3),
    ]);
  }
  clock.now += 31_000;
  const many = await read();
  assert.ok(many.version.length <= 512, `version too long: ${many.version.length}`);
  assert.equal(many.session.fileCount, 61);

  // 6) Codex approximate delete replaced by exact delete keeps the same edit count but changes version.
  const codexInput = { provider: "codex", sessionId: THREAD };
  await write(rollout(THREAD), [
    { type: "turn_context", payload: { turn_id: "t1" } },
    event({ type: "user_message", message: "Delete" }),
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "c1",
        name: "apply_patch",
        input: "*** Begin Patch\n*** Delete File: gone.ts\n*** End Patch",
      },
    },
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "c1",
        output: "Success. Updated the following files:\nD gone.ts\n",
      },
    },
  ]);
  const approx = await read(codexInput);
  assert.equal(approx.session.approximate, true);
  assert.equal(approx.session.removed, 0);

  await write(rollout(THREAD), [
    event({
      type: "patch_apply_end",
      call_id: "c1",
      turn_id: "t1",
      success: true,
      changes: { "/work/my.app/gone.ts": { delete: { content: "1\n2\n3\n" } } },
    }),
  ]);
  const exact = await reader.read({ ...input, ...codexInput, known: approx.version }, noChat);
  assert.equal(exact.status, "ok");
  assert.notEqual(exact.version, approx.version);
  assert.equal(exact.session.approximate, false);
  assert.equal(exact.session.removed, 3);
});

test("symlinked and junctioned log files and parent directories are rejected both before and after caching", async (t) => {
  const { write, read, root, clock } = await setUp(t);
  const empty = (async () => ({
    epoch: "e",
    reset: false,
    endCursor: null,
    hasNewer: false,
    entries: [],
  })) as FetchChat;
  const dirLinkType = process.platform === "win32" ? "junction" : "dir";

  const outsideDir = path.join(root, "outside-dir");
  await fs.mkdir(outsideDir, { recursive: true });
  const outside = path.join(outsideDir, "session.jsonl");
  const secretRows =
    `${JSON.stringify(prompt("p1", "Secret", 1))}\n${JSON.stringify(
      result("e1", "p1", { filePath: "/work/my.app/secret.ts", structuredPatch: patch("+secret") }, 2),
    )}\n`;
  await fs.writeFile(outside, secretRows);

  // 1) Pre-cache symlinked Claude session file is rejected.
  const projectDir = path.join(root, "projects", "-work-my-app");
  await fs.mkdir(projectDir, { recursive: true });
  await fs.symlink(outside, path.join(projectDir, "session.jsonl"));
  assert.equal((await read({}, empty)).source, "chat");

  // 2) Pre-cache symlinked Claude subagent file is rejected.
  await fs.rm(path.join(projectDir, "session.jsonl"));
  await write(LOG, [prompt("p1", "Real", 1)]);
  const subDir = path.join(projectDir, "session", "subagents");
  await fs.mkdir(subDir, { recursive: true });
  await fs.symlink(outside, path.join(subDir, "agent-evil.jsonl"));
  clock.now += 31_000;
  const claude = await read();
  assert.equal(claude.source, "claude");
  assert.equal(claude.session.fileCount, 0);

  // 3) Post-cache file symlink replacement on cached Claude main log is rejected.
  await fs.rm(path.join(projectDir, "session.jsonl"));
  await fs.symlink(outside, path.join(projectDir, "session.jsonl"));
  assert.equal((await read({}, empty)).source, "chat");

  // 4) Post-cache directory symlink / Windows junction replacement on cached Claude project dir is rejected.
  await fs.rm(path.join(projectDir, "session.jsonl"));
  await write(LOG, [prompt("p1", "RealAgain", 1)]);
  clock.now += 31_000;
  assert.equal((await read()).source, "claude");
  await fs.rm(projectDir, { recursive: true, force: true });
  await fs.symlink(outsideDir, projectDir, dirLinkType);
  assert.equal((await read({}, empty)).source, "chat");

  // 5) Post-cache subagent directory symlink / junction replacement is rejected without leaking outside edits.
  await fs.rm(projectDir, { recursive: true, force: true });
  await write(LOG, [prompt("p1", "WithSub", 1)]);
  const realSub = "projects/-work-my-app/session/subagents/agent-1.jsonl";
  await write(realSub, [
    result("s1", "x", { filePath: "/work/my.app/ok.ts", structuredPatch: patch("+1") }, 2),
  ]);
  clock.now += 31_000;
  const withSub = await read();
  assert.equal(withSub.session.fileCount, 1);
  const evilSubDir = path.join(root, "outside-subagents");
  await fs.mkdir(evilSubDir, { recursive: true });
  await fs.writeFile(
    path.join(evilSubDir, "agent-1.jsonl"),
    `${JSON.stringify(
      result("s2", "x", { filePath: "/work/my.app/leaked.ts", structuredPatch: patch("+1", "+2") }, 3),
    )}\n`,
  );
  await fs.rm(subDir, { recursive: true, force: true });
  await fs.symlink(evilSubDir, subDir, dirLinkType);
  const afterSubSwap = await read();
  assert.equal(afterSubSwap.source, "claude");
  assert.equal(afterSubSwap.session.fileCount, 0);

  // 6) Pre-cache and post-cache Codex rollout symlink & parent dir junction replacement are rejected.
  const codexDir = path.join(root, "sessions", "2026", "12", "28");
  const codexFile = path.join(codexDir, `rollout-2026-12-28T10-00-00-${THREAD}.jsonl`);
  await fs.mkdir(codexDir, { recursive: true });
  await fs.symlink(outside, codexFile);
  assert.equal((await read({ provider: "codex", sessionId: THREAD }, empty)).source, "chat");

  await fs.rm(codexFile);
  await write(rollout(THREAD), [
    item("t1", message("Real codex")),
    item("t1", {
      type: "FileChange",
      id: "x1",
      changes: { "/work/my.app/c.ts": { type: "add", content: "1\n" } },
      status: "completed",
    }),
  ]);
  clock.now += 31_000;
  const codexOk = await read({ provider: "codex", sessionId: THREAD });
  assert.equal(codexOk.source, "codex");
  assert.equal(codexOk.session.fileCount, 1);

  const evilCodexDir = path.join(root, "outside-codex-day");
  await fs.mkdir(evilCodexDir, { recursive: true });
  await fs.writeFile(
    path.join(evilCodexDir, `rollout-2026-12-28T10-00-00-${THREAD}.jsonl`),
    `${JSON.stringify(
      item("t1", {
        type: "FileChange",
        id: "x9",
        changes: { "/work/my.app/secret.ts": { type: "add", content: "1\n2\n" } },
        status: "completed",
      }),
    )}\n`,
  );
  await fs.rm(codexDir, { recursive: true, force: true });
  await fs.symlink(evilCodexDir, codexDir, dirLinkType);
  assert.equal((await read({ provider: "codex", sessionId: THREAD }, empty)).source, "chat");
});

test("Claude parser handles JSON whitespace and throttles subagent re-listing when idle", async (t) => {
  const { read, root, clock } = await setUp(t);
  const spaced = [
    JSON.stringify(prompt("p1", "Spaced", 1), null, 0).replace(/":/g, '" : '),
    JSON.stringify(
      result("e1", "p1", { filePath: "/work/my.app/spaced.ts", structuredPatch: patch("+a") }, 2),
      null,
      0,
    ).replace(/":/g, '" : '),
  ].join("\n");
  const target = path.join(root, LOG);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, `${spaced}\n`);

  const first = await read();
  assert.deepEqual(outline(first).turns, [["Spaced", "spaced.ts edited +1 -0"]]);

  // Adding a subagent without main log growth is not picked up until the 30s throttle elapses.
  const child = path.join(root, "projects/-work-my-app/session/subagents/agent-late.jsonl");
  await fs.mkdir(path.dirname(child), { recursive: true });
  await fs.writeFile(
    child,
    `${JSON.stringify(
      result("s1", "x", { filePath: "/work/my.app/late.ts", structuredPatch: patch("+b") }, 3),
    )}\n`,
  );
  clock.now += 5_000;
  assert.equal((await read()).session.fileCount, 1);
  clock.now += 30_000;
  assert.equal((await read()).session.fileCount, 2);
});

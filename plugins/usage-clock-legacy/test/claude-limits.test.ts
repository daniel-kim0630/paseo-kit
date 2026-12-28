import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { ClaudeLimits, locateClaude, runUsage, spawnSpec } from "../server/claude-limits";
import { DEFAULT_CONFIG, readConfigState } from "../server/config";
import { parseResetTime, parseUsage, parseUsageText } from "../server/usage-text";
import { MINUTE, T0, tempDir } from "./fixtures";

const USAGE = `You are currently using your subscription

Current session: 9% used · resets Dec 28 at 7:20pm (Europe/Paris)
Current week (all models): 22% used · resets Jan 2, 2027 at 1pm (Europe/Paris)
Current week (Opus only): 5% used`;

test("reads every window and its reset time from /usage", () => {
  assert.deepEqual(parseUsageText(USAGE, T0), [
    {
      label: "Current session",
      usedPercent: 9,
      resetsAt: Date.parse("2026-12-28T18:20:00Z"),
      resetsText: null,
    },
    {
      label: "Current week (all models)",
      usedPercent: 22,
      resetsAt: Date.parse("2027-01-02T12:00:00Z"),
      resetsText: null,
    },
    { label: "Current week (Opus only)", usedPercent: 5, resetsAt: null, resetsText: null },
  ]);
  assert.equal(parseUsageText(USAGE.replaceAll("\n", "\r\n"), T0).length, 3);
  assert.deepEqual(parseUsageText("Total cost: $0.00\nUsage: 0 input", T0), []);
});

test("understands the reset times of older versions, and keeps what it does not", () => {
  const at = (text: string) => {
    const time = parseResetTime(text, T0);
    return time === null ? null : new Date(time).toISOString();
  };
  assert.equal(at("7:20pm (Europe/Paris)"), "2026-12-28T18:20:00.000Z");
  assert.equal(at("9am (Europe/Paris)"), "2026-12-29T08:00:00.000Z");
  assert.equal(at("Jan 2, 1pm (Europe/Paris)"), "2027-01-02T12:00:00.000Z");
  assert.equal(at("12am (UTC)"), "2026-12-29T00:00:00.000Z");
  assert.equal(at("Mar 28, 2027 at 9am (Europe/Paris)"), "2027-03-28T07:00:00.000Z");
  assert.equal(at("in a while"), null);
  const [window] = parseUsageText("Current session: 1% used · resets soon", T0);
  assert.equal(window?.resetsText, "soon");
});

test("starts claude.cmd through cmd.exe and claude.exe directly", () => {
  const exe = "C:\\Users\\me\\.local\\bin\\claude.exe";
  assert.equal(spawnSpec(exe, "win32").file, exe);
  const cmd = "C:\\Users\\First Last\\AppData\\Roaming\\npm\\claude.cmd";
  const spec = spawnSpec(cmd, "win32", "C:\\Windows\\System32\\cmd.exe");
  assert.equal(spec.file, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.match(spec.args[3] ?? "", /^""C:\\Users\\First Last\\.*claude\.cmd" -p \/usage .*"$/);
  assert.throws(() => spawnSpec("C:\\a&calc\\claude.cmd", "win32"));
});

test("finds claude on PATH, in npm's folder on Windows, or where configured", async (t) => {
  const home = await tempDir(t);
  const npm = path.join(home, "AppData", "Roaming", "npm");
  await mkdir(npm, { recursive: true });
  await writeFile(path.join(npm, "claude.cmd"), "");
  const find = (configured: string, env = {}) => locateClaude(configured, "win32", env, home);
  assert.equal(await find(""), path.join(npm, "claude.cmd"));
  const bin = path.join(home, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "claude.exe"), "");
  assert.equal(await find("", { Path: `"${bin}";` }), path.join(bin, "claude.exe"));
  assert.equal(await find("~/bin/claude.exe"), path.join(home, "/bin/claude.exe"));
  assert.equal(await find(path.join(home, "missing.exe")), null);
});

test(
  "runs claude and passes on its answer or its error",
  { skip: process.platform === "win32" },
  async (t) => {
    const file = path.join(await tempDir(t), "claude");
    const script = async (body: string) => {
      await writeFile(file, `#!/bin/sh\n${body}\n`);
      await chmod(file, 0o755);
    };
    await script(`echo '{"is_error":false,"result":"Current session: 1% used"}'`);
    assert.equal(await runUsage(file), "Current session: 1% used");
    await script(`echo '{"is_error":true,"result":"Please run /login"}'; exit 1`);
    await assert.rejects(runUsage(file), /Please run \/login/);
    await script("echo broken >&2; exit 3");
    await assert.rejects(runUsage(file), /broken/);
    await script("exit 3");
    await assert.rejects(runUsage(file), /exit code 3/);
  },
);

test("asks at most every few minutes, backs off after failures and keeps old numbers", async (t) => {
  t.mock.method(console, "warn", () => {});
  let now = T0;
  let runs = 0;
  let fail = false;
  const limits = new ClaudeLimits({
    config: () => DEFAULT_CONFIG,
    locate: async () => "claude",
    run: async () => {
      runs += 1;
      if (fail) throw new Error("offline");
      return USAGE;
    },
    now: () => now,
  });
  const read = async (refresh = false) => {
    limits.read(refresh);
    await limits.settled();
    return limits.read();
  };
  assert.equal(limits.read().refreshing, true);
  await limits.settled();
  assert.equal(limits.read().windows.length, 3);
  await read(true);
  assert.equal(runs, 1);

  fail = true;
  now += 5 * MINUTE;
  const old = await read();
  assert.equal(runs, 2);
  assert.equal(old.problem, "offline");
  assert.equal(old.windows.length, 3);
  assert.equal(old.observedAt, T0);
  now += 5 * MINUTE;
  await read();
  assert.equal(runs, 2);
  // Asking for it skips the backoff, not the minimum interval.
  await read(true);
  assert.equal(runs, 3);
  fail = false;
  now += 60 * MINUTE;
  assert.equal((await read()).problem, null);
});

test("explains a missing claude, a sign-in without limits and being turned off", async (t) => {
  t.mock.method(console, "warn", () => {});
  const problem = async (deps: ConstructorParameters<typeof ClaudeLimits>[0]) => {
    const limits = new ClaudeLimits({ config: () => DEFAULT_CONFIG, ...deps });
    limits.read();
    await limits.settled();
    return limits.read().problem;
  };
  assert.match((await problem({ locate: async () => null })) ?? "", /claudePath/);
  const apiKey = { locate: async () => "claude", run: async () => "Total cost: $0" };
  assert.match((await problem(apiKey)) ?? "", /no plan limits/);
  const off = { config: () => ({ ...DEFAULT_CONFIG, claudeLimits: false }) };
  assert.match((await problem(off)) ?? "", /Turned off/);
});

test("fails closed and reports an error when usage-clock.json is invalid or unreadable", async (t) => {
  t.mock.method(console, "warn", () => {});
  const dir = await tempDir(t);
  const badPriceFile = path.join(dir, "bad-price.json");
  await writeFile(
    badPriceFile,
    JSON.stringify({ claudeLimits: false, prices: { x: { input: "nope" } } }),
  );
  const state1 = readConfigState(badPriceFile);
  assert.equal(state1.config.claudeLimits, false);
  assert.match(state1.error ?? "", /Invalid/);

  let ran = false;
  const limits = new ClaudeLimits({
    configState: () => readConfigState(badPriceFile),
    locate: async () => {
      ran = true;
      return "claude";
    },
    run: async () => {
      ran = true;
      return USAGE;
    },
  });
  const res = limits.read(true);
  await limits.settled();
  assert.equal(ran, false);
  assert.equal(res.refreshing, false);
  assert.match(res.problem ?? "", /Invalid/);

  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const locked = path.join(dir, "locked.json");
    await writeFile(locked, JSON.stringify({ claudeLimits: true }));
    // Populate the cache first, then revoke read permission without changing mtime/size.
    assert.equal(readConfigState(locked).config.claudeLimits, true);
    await chmod(locked, 0o000);
    try {
      const state2 = readConfigState(locked);
      assert.equal(state2.config.claudeLimits, false);
      assert.match(state2.error ?? "", /Could not read/);
    } finally {
      await chmod(locked, 0o644);
    }
  }
});

test(
  "rejects and unblocks when claude -p /usage times out",
  { skip: process.platform === "win32" },
  async (t) => {
    const file = path.join(await tempDir(t), "claude-hang");
    await writeFile(file, "#!/bin/sh\nsleep 30\n");
    await chmod(file, 0o755);
    await assert.rejects(runUsage(file, 150), /took too long/);
  },
);

test("reads monthly limits and what is left of them in every known wording", () => {
  const RESET = Date.parse("2027-01-01T00:00:00Z");
  const read = (line: string) => {
    const { windows, balances } = parseUsage(line, T0);
    return [
      windows.map(({ label, usedPercent, resetsAt }) => [label, usedPercent, resetsAt]),
      balances.map(({ label, unit, remaining, used, limit }) => [
        label,
        unit,
        remaining,
        used,
        limit,
      ]),
    ];
  };
  const monthly = "Monthly spend limit";
  for (const line of [
    "Spend limit: 54% used · $270.00 / $500.00 spent this month · resets Jan 1 at 12am (UTC)",
    "Spend limit: $270.00 / $500.00 spent this month · 54% used · resets Jan 1 at 12am (UTC)",
    "Spend limit: 54% used · resets Jan 1 at 12am (UTC) · $270 / $500 spent",
  ]) {
    assert.deepEqual(read(line), [[[monthly, 54, RESET]], [[monthly, "$", 230, 270, 500]]], line);
  }
  // Without amounts, the reset on the first says it is monthly.
  assert.deepEqual(read("Spend limit: 63% used · resets Jan 1 at 12am (UTC)"), [
    [[monthly, 63, RESET]],
    [],
  ]);
  assert.equal(
    parseUsage("Spend limit: 63% used · resets Dec 29 at 12am (UTC)", T0).windows[0]?.label,
    "Spend limit",
  );
  assert.deepEqual(read("Current month (all models): 42% used · resets Jan 1 at 12am (UTC)"), [
    [["Current month (all models)", 42, RESET]],
    [],
  ]);
  const credits = "Monthly usage credits";
  assert.deepEqual(read("Usage credits: $12.50 of $50.00 spent (25% used)"), [
    [[credits, 25, null]],
    [[credits, "$", 37.5, 12.5, 50]],
  ]);
  assert.deepEqual(read("Extra usage: €1,250.00 / €5K spent"), [
    [["Monthly extra usage", 25, null]],
    [["Monthly extra usage", "€", 3750, 1250, 5000]],
  ]);
  assert.deepEqual(read("Credit balance: $37.50"), [
    [],
    [["Credit balance", "$", 37.5, null, null]],
  ]);
  // Overspent is empty, not negative.
  assert.deepEqual(read("Monthly spend limit: $60 / $50")[1], [[monthly, "$", 0, 60, 50]]);
  assert.equal(parseUsage("Usage credits: Unlimited", T0).balances[0]?.unlimited, true);
  assert.deepEqual(read("Spend (UTC): $13.06 today · $80.76 this week · $272.06 this month"), [
    [],
    [["Monthly spend (UTC)", "$", null, 272.06, null]],
  ]);
  for (const line of [
    "Total cost: $0.55",
    "  60%  Start fresh · run /clear",
    "Top skills: /a 17%",
    "Extra usage: -$8 remaining",
    "Extra usage: $-8 remaining",
    "Credit balance: −$12.50",
    "Spend limit: -$5 / $50 spent",
    "Spend limit: $10 / -$50 spent",
    `Spend limit: $${"9".repeat(400)} / $50 spent`,
  ]) {
    assert.deepEqual(read(line), [[], []], line);
  }
});

test("passes on the balance, also when there is no limit window", async () => {
  const limits = new ClaudeLimits({
    config: () => DEFAULT_CONFIG,
    locate: async () => "claude",
    run: async () => "Spend (UTC): $1 today · $2 this week · $3 this month",
    now: () => T0,
  });
  limits.read();
  await limits.settled();
  const { balances, problem } = limits.read();
  assert.equal(balances[0]?.used, 3);
  assert.equal(problem, null);
});

test("polling every few seconds runs claude once per interval", async () => {
  let now = T0;
  let runs = 0;
  const limits = new ClaudeLimits({
    config: () => ({ ...DEFAULT_CONFIG, minRefreshMinutes: 10 }),
    locate: async () => "claude",
    run: async () => {
      runs += 1;
      return USAGE;
    },
    now: () => now,
  });
  for (; now < T0 + 30 * MINUTE; now += 5_000) {
    limits.read();
    await limits.settled();
  }
  assert.equal(runs, 3);
});

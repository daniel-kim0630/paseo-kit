import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { PluginClientContext } from "@getpaseo/plugin";
import type { PaseoAgent } from "@getpaseo/client";
import { focusManager } from "@tanstack/react-query";
import { pillStore, syncPills } from "../client/pill-sync";
import { StatusTracker } from "../client/status-tracker";
import type { AgentStatus, AgentStatusInput, Limits, ProviderLimits } from "../contracts.shared";
import { MINUTE, T0 } from "./fixtures";

const SECOND = 1000;

const agent = (id: string, status: PaseoAgent["status"] = "idle") =>
  ({
    id,
    workspaceId: "w1",
    title: id,
    cwd: "/work",
    model: "opus",
    status,
    updatedAt: "2026-12-28T10:00:00.000Z",
    persistence: { sessionId: `session-${id}` },
  }) as unknown as PaseoAgent;

const limitsOf = (rest: Partial<ProviderLimits> = {}): ProviderLimits => ({
  windows: [{ label: "Current session", usedPercent: 10, resetsAt: null, resetsText: null }],
  balances: [],
  detail: null,
  observedAt: T0,
  problem: null,
  refreshing: false,
  ...rest,
});

/** The composer chips of an app with these agents, with time standing still between `pass`es. */
async function chips(t: TestContext, agents: PaseoAgent[]) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: T0 });
  t.mock.method(console, "warn", () => {});
  const host = {
    agents,
    output: 100,
    skew: 0,
    limits: limitsOf(),
    offline: false,
    lists: 0,
    /** The agents of each status request, and when it came. */
    asked: [] as { at: number; ids: string[] }[],
    limitsAt: [] as number[],
    pills: new Set<string>(),
  };
  const status = (agentId: string): AgentStatus => ({
    agentId,
    source: "claude",
    usage: { input: 1, output: host.output, cacheWrite: 0, cacheRead: 9, cost: 1 },
    models: [],
    clock: null,
    context: { tokens: 1000, window: 200_000, model: "claude-opus-5-6" },
  });
  const seconds = () => (Date.now() - T0) / SECOND;
  let notify: (update: unknown) => void = () => {};
  const client = {
    paseo: {
      agents: {
        list: async () => {
          host.lists += 1;
          if (host.offline) throw new Error("offline");
          return { entries: host.agents.map((one) => ({ agent: one })) };
        },
        subscribe: (listener: (update: unknown) => void) => {
          notify = listener;
          return () => {};
        },
      },
    },
    rpc: async ({ name }: { name: string }, input: AgentStatusInput): Promise<unknown> => {
      if (name === "limits.read") {
        host.limitsAt.push(seconds());
        return { claude: host.limits, codex: host.limits } satisfies Limits;
      }
      host.asked.push({ at: seconds(), ids: input.agents.map(({ agentId }) => agentId) });
      if (host.offline) throw new Error("offline");
      return {
        now: Date.now() + host.skew,
        agents: input.agents.map(({ agentId }) => status(agentId)),
      };
    },
    addComposerPill: ({ id }: { id: string }) => {
      host.pills.add(id);
      return () => host.pills.delete(id);
    },
    openPanel() {},
    openSurface() {},
  };
  const Component = () => null;
  const settle = async () => {
    for (let round = 0; round < 5; round += 1) await new Promise((done) => setImmediate(done));
  };
  const stop = syncPills(client as unknown as PluginClientContext, {
    cache: Component,
    session: Component,
    limits: Component,
  });
  t.after(() => {
    stop();
    focusManager.setFocused(undefined);
  });
  await settle();
  return {
    host,
    stop,
    settle,
    async pass(ms: number) {
      for (let left = ms; left > 0; left -= 500) {
        t.mock.timers.tick(Math.min(left, 500));
        await settle();
      }
    },
    update: (payload: unknown) => notify(payload),
    /** When each request about an agent came, in seconds since the start. */
    askedAt: (id: string) => host.asked.filter(({ ids }) => ids.includes(id)).map(({ at }) => at),
  };
}

const near = (actual: number[], expected: number[]) => {
  assert.equal(actual.length, expected.length, `${actual} is not about ${expected}`);
  expected.forEach((at, index) =>
    assert.ok(Math.abs((actual[index] ?? NaN) - at) <= 1, `${actual} is not about ${expected}`),
  );
};

test("a running session is read every 10 seconds, limits and agents once a minute", async (t) => {
  const { host, pass, askedAt } = await chips(t, [agent("busy", "running"), agent("idle")]);
  assert.deepEqual(host.asked[0]?.ids, ["busy", "idle"]);
  await pass(60 * SECOND);
  near(askedAt("busy"), [0, 10, 20, 30, 40, 50, 60]);
  assert.deepEqual(askedAt("idle"), [0]);
  near(host.limitsAt, [0, 60]);
  assert.equal(host.lists, 2);
  await pass(4 * MINUTE);
  near(askedAt("idle"), [0, 300]);
});

test("without a running or visible session next to nothing is asked", async (t) => {
  const { host, pass } = await chips(t, [agent("a"), agent("b")]);
  assert.equal(host.pills.size, 6);
  await pass(4 * MINUTE);
  assert.equal(host.asked.length, 1);
  assert.equal(host.limitsAt.length, 1);
  assert.equal(host.lists, 5);
});

test("a session on screen counts as active, from the moment it appears", async (t) => {
  const { host, pass, askedAt } = await chips(t, [agent("a"), agent("b")]);
  await pass(90 * SECOND);
  const leave = [pillStore.watch("a"), pillStore.watch("a")];
  await pass(20.5 * SECOND);
  near(askedAt("a"), [0, 90, 100, 110]);
  assert.deepEqual(askedAt("b"), [0]);
  near(host.limitsAt, [0, 90]);
  for (const stop of leave) stop();
  await pass(MINUTE);
  assert.equal(askedAt("a").length, 4);
});

test("a turn's many updates cause no extra requests; its start and end do", async (t) => {
  const { host, pass, askedAt, update } = await chips(t, [agent("a")]);
  await pass(20 * SECOND);
  const running = (second: number) => ({
    kind: "upsert",
    agent: { ...agent("a", "running"), updatedAt: new Date(T0 + second * SECOND).toISOString() },
  });
  update(running(20));
  await pass(3 * SECOND);
  near(askedAt("a"), [0, 22]);
  for (let second = 23; second < 41; second += 1) {
    update(running(second));
    await pass(SECOND);
  }
  near(askedAt("a"), [0, 22, 32]);
  update({ kind: "upsert", agent: { ...agent("a"), updatedAt: "2026-12-28T10:00:41.000Z" } });
  await pass(15 * SECOND);
  assert.equal(askedAt("a").length, 4);
  assert.equal(host.lists, 1);
  update({ kind: "remove", agentId: "a" });
  await pass(3 * SECOND);
  assert.equal(host.pills.size, 0);
  assert.equal(pillStore.get("a"), undefined);
});

test("agents active at different times end up in one request", async (t) => {
  const { host, pass, update } = await chips(t, [agent("a", "running"), agent("b")]);
  await pass(4 * SECOND);
  host.agents = [agent("a", "running"), agent("b", "running")];
  update({ kind: "upsert", agent: agent("b", "running") });
  await pass(56 * SECOND);
  assert.ok(host.asked.length <= 8, `${host.asked.length} requests`);
  assert.deepEqual(host.asked.at(-1)?.ids.sort(), ["a", "b"]);
});

test("a hidden window asks nothing, and catches up when it is back", async (t) => {
  const { host, pass, settle, update, askedAt } = await chips(t, [agent("a", "running")]);
  await pass(10 * SECOND);
  focusManager.setFocused(false);
  const before = [host.asked.length, host.limitsAt.length, host.lists];
  await pass(10 * MINUTE);
  update({ kind: "upsert", agent: agent("new", "running") });
  await pass(5 * SECOND);
  assert.deepEqual([host.asked.length, host.limitsAt.length, host.lists], before);
  host.agents = [agent("a", "running"), agent("new", "running")];
  focusManager.setFocused(true);
  await settle();
  assert.equal(askedAt("new").length, 1);
  assert.equal(host.limitsAt.length, 2);
  // Going back and forth does not ask again.
  const count = host.asked.length;
  for (const isFocused of [false, true, false, true]) focusManager.setFocused(isFocused);
  await settle();
  assert.equal(host.asked.length, count);
  await pass(10 * SECOND);
  assert.equal(host.asked.length, count + 1);
});

test("chips only hear about changes", async (t) => {
  const { host, pass } = await chips(t, [agent("a", "running")]);
  let heard = 0;
  t.after(pillStore.subscribe(() => (heard += 1)));
  await pass(65 * SECOND);
  assert.equal(heard, 0);
  const state = pillStore.get("a");
  host.output = 200;
  await pass(10 * SECOND);
  assert.equal(heard, 1);
  assert.notEqual(pillStore.get("a"), state);
  // The clocks of two computers drift; only a real difference counts.
  host.skew = MINUTE;
  await pass(10 * SECOND);
  assert.equal(heard, 2);
  host.skew += 40;
  await pass(20 * SECOND);
  assert.equal(heard, 2);
});

test("limits that are still being read are asked for every 5 seconds", async (t) => {
  const { host, pass } = await chips(t, [agent("a")]);
  await pass(MINUTE);
  host.limits = limitsOf({ refreshing: true });
  const leave = pillStore.watch("a");
  await pass(11 * SECOND);
  near(host.limitsAt, [0, 60, 65, 70]);
  host.limits = limitsOf();
  await pass(30 * SECOND);
  assert.equal(host.limitsAt.length, 5);
  leave();
});

test("while offline it tries every 10 seconds, complains once and recovers", async (t) => {
  const { host, pass } = await chips(t, [agent("a", "running")]);
  host.offline = true;
  await pass(MINUTE);
  assert.ok(host.asked.length <= 8, `${host.asked.length} requests`);
  assert.equal((console.warn as unknown as { mock: { callCount(): number } }).mock.callCount(), 1);
  assert.equal(host.pills.size, 3);
  host.offline = false;
  host.output = 300;
  await pass(10 * SECOND);
  assert.equal(pillStore.get("a")?.status.usage?.output, 300);
});

test("after stopping nothing runs any more", async (t) => {
  const { host, pass, stop } = await chips(t, [agent("a", "running")]);
  stop();
  await pass(5 * MINUTE);
  assert.equal(host.asked.length, 1);
  assert.equal(host.pills.size, 0);
});

test("in-flight status response for an older session key is ignored and not published", async () => {
  let resolveRead!: (value: { now: number; agents: AgentStatus[] }) => void;
  const firstAgent = agent("a", "running");
  const switchedAgent = {
    ...firstAgent,
    persistence: { sessionId: "session-new" },
  } as unknown as PaseoAgent;
  const tracker = new StatusTracker({
    load: async () => [firstAgent],
    read: () =>
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
  });
  const pending = tracker.sync(new Set(["a"]));
  // Wait a microtask so `load()` completes and `read()` is in flight.
  await Promise.resolve();
  await Promise.resolve();
  tracker.apply({ kind: "upsert", agent: switchedAgent });
  resolveRead({
    now: Date.now(),
    agents: [
      {
        agentId: "a",
        source: "claude",
        usage: { input: 1, output: 999, cacheWrite: 0, cacheRead: 0, cost: 5 },
        models: [],
        clock: null,
        context: null,
      },
    ],
  });
  const published = await pending;
  assert.equal(published.byAgent.has("a"), false);
});

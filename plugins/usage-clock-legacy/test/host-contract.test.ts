import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { test, type TestContext } from "node:test";
import * as ReactQuery from "@tanstack/react-query";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import * as zod from "zod";
import type { AgentStatus, CacheClock, Limits, UsageReport } from "../contracts.shared";
import { compile, PLUGIN_DIR, start, type Release } from "./legacy-host";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const usage = { input: 10, output: 20, cacheWrite: 10, cacheRead: 180, cost: 1.24 };
const models = [{ agent: "claude" as const, model: "claude-opus-5-6", usage, priced: true }];

function clock(rest: Partial<CacheClock> = {}): CacheClock {
  const startedAt = Date.now() - 1000;
  return {
    state: "warm",
    ttlMinutes: 60,
    startedAt,
    expiresAt: startedAt + 60 * 60_000,
    model: "claude-opus-5-6",
    contextTokens: 200_000,
    lastHitRate: 0.98,
    warmCost: 0.04,
    coldCost: 1.6,
    ...rest,
  };
}

const period = (name: string) => ({ period: name, usage, models });
const report: UsageReport = {
  scanning: null,
  generatedAt: Date.now(),
  daily: [period("2026-12-27"), period("2026-12-28")],
  monthly: [period("2026-12")],
  unpriced: ["mystery-model"],
  skippedFiles: 0,
  error: null,
};
const limits: Limits = {
  claude: {
    windows: [
      { label: "Current session", usedPercent: 9, resetsAt: null, resetsText: "soon" },
      { label: "Monthly spend limit", usedPercent: 42, resetsAt: null, resetsText: null },
    ],
    balances: [
      {
        label: "Monthly spend limit",
        unit: "$",
        remaining: 58,
        used: 42,
        limit: 100,
        unlimited: false,
        source: "plan",
      },
    ],
    detail: null,
    observedAt: Date.now(),
    problem: null,
    refreshing: false,
  },
  codex: {
    windows: [],
    balances: [],
    detail: null,
    observedAt: null,
    problem: "No Codex",
    refreshing: false,
  },
};

const defineRpc = (contract: unknown) => contract;

/** The app side of a release, with one Claude agent. */
async function app(t: TestContext, release: Release) {
  const agents = [
    {
      id: "Agent_1",
      workspaceId: "w1",
      title: "Fix the build",
      cwd: "C:\\work",
      model: "opus",
      status: "idle",
      updatedAt: "2026-12-28T10:00:00.000Z",
      persistence: { sessionId: "session", nativeHandle: "native" },
    },
  ];
  const state = {
    agents,
    clock: clock(),
    limits,
    limitsFail: false,
    limitsAsked: [] as unknown[],
    asked: [] as unknown[],
    pills: new Map<string, { agentId: string; Component: React.FC<never>; onPress(): void }>(),
    opened: [] as unknown[],
    cleanups: [] as (() => void)[],
    subscribers: new Set<(update: unknown) => void>(),
  };
  const update = (payload: unknown) => {
    for (const notify of state.subscribers) notify(payload);
  };
  const paseo = {
    agents: {
      list: async () => ({ entries: state.agents.map((agent) => ({ agent })) }),
      ref: (id: string) => ({
        refresh: async () => {
          const agent = state.agents.find((one) => one.id === id);
          return agent ? { agent } : null;
        },
      }),
      subscribe: (listener: (update: unknown) => void) => {
        state.subscribers.add(listener);
        return () => state.subscribers.delete(listener);
      },
    },
  };
  const rpc = async (contract: { name: string; output: zod.ZodType }, input: never) => {
    const status = (agentId: string): AgentStatus => ({
      agentId,
      source: "claude",
      usage,
      models,
      clock: state.clock,
      context: { tokens: 84_000, window: 200_000, model: "claude-opus-4-6" },
    });
    if (contract.name === "agents.status") state.asked.push(input);
    if (contract.name === "limits.read") {
      state.limitsAsked.push(input);
      if (state.limitsFail) throw new Error("offline");
    }
    const answers: Record<string, () => unknown> = {
      "usage.report": () => report,
      "limits.read": () => state.limits,
      "agents.status": () => ({
        now: Date.now(),
        agents: (input as { agents: { agentId: string }[] }).agents.map((a) => status(a.agentId)),
      }),
    };
    return contract.output.parse(answers[contract.name]?.());
  };
  const registered = {
    surfaces: new Map<string, React.FC<never>>(),
    panels: new Map<string, { Component: React.FC<never>; context: string }>(),
    sidebar: [] as { surface: string }[],
    commands: [] as { id: string; onSelect(context: unknown): void }[],
  };
  const context: Record<string, unknown> = {
    addSurface: (id: string, Component: React.FC<never>) => registered.surfaces.set(id, Component),
    addSidebarItem: (item: { surface: string }) => registered.sidebar.push(item),
    addWorkspacePanel: (panel: { id: string; Component: React.FC<never>; context: string }) =>
      registered.panels.set(panel.id, panel),
    addCommandCenterItem: (item: { id: string; onSelect(context: unknown): void }) =>
      registered.commands.push(item),
  };
  if (release === "0.7") {
    const client = {
      paseo,
      rpc,
      openPanel: (...args: unknown[]) => state.opened.push(args),
      openSurface: (...args: unknown[]) => state.opened.push(args),
      addComposerPill(pill: { id: string; agentId: string } & never) {
        assert.match((pill as { id: string }).id, /^[a-z][a-z0-9-]*$/);
        assert.ok(!state.pills.has((pill as { id: string }).id), "duplicate pill");
        state.pills.set((pill as { id: string }).id, pill);
        return () => state.pills.delete((pill as { id: string }).id);
      },
    };
    context.addClientSide = (contribute: (value: unknown) => () => void) =>
      state.cleanups.push(contribute(client));
  }
  // Exactly what the app offers: importing anything else (Icon, say) must fail here.
  const sdk = {
    defineRpc,
    usePaseo: () => paseo,
    useAgent: () => null,
    useWorkspace: () => null,
    useRpc: (contract: never) => (input: never) => rpc(contract, input),
  };
  const modules = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "react-native": {
      View: "View",
      Text: "Text",
      ScrollView: "ScrollView",
      Pressable: "Pressable",
    },
    "@getpaseo/plugin": sdk,
    "@getpaseo/plugin/server": { defineRpc },
    "@tanstack/react-query": ReactQuery,
    zod,
  };
  const cleanup = start(await compile("client", release), modules, context);
  t.after(() => {
    for (const stop of state.cleanups) stop();
    cleanup();
  });
  return { state, registered, update };
}

const legacyColors = {
  surface0: "#fff",
  foreground: "#111",
  foregroundMuted: "#666",
  accent: "#36c",
  accentForeground: "#fff",
  statusDanger: "#c00",
};

async function render(t: TestContext, Component: React.FC<never>, props: object = {}) {
  const queries = new ReactQuery.QueryClient();
  let view: ReactTestRenderer | undefined;
  await act(async () => {
    view = create(
      React.createElement(
        ReactQuery.QueryClientProvider,
        { client: queries },
        React.createElement(Component as React.FC<Record<string, unknown>>, {
          theme: { colors: legacyColors },
          host: { id: "h", label: "PC" },
          layout: { compact: false, platform: "web" },
          ...props,
        }),
      ),
    );
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  t.after(() => {
    act(() => view?.unmount());
    queries.clear();
  });
  const text = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(text).join("");
    const children = (node as { children?: unknown[] } | null)?.children ?? [];
    const joined = children.map(text).join("");
    return (node as { type?: string } | null)?.type === "Text" ? `${joined}\n` : joined;
  };
  assert.ok(view);
  return { text: () => text(view?.toJSON()), view };
}

test("the manifest and entry are what the old loader accepts", async () => {
  const manifest = JSON.parse(await readFile(path.join(PLUGIN_DIR, "paseo-plugin.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest), ["id"]);
  assert.match(manifest.id, /^[a-z][a-z0-9-]*$/);
  const { dependencies } = JSON.parse(
    await readFile(path.join(PLUGIN_DIR, "package.json"), "utf8"),
  );
  assert.equal(dependencies, undefined, "a ZIP has no node_modules");
});

for (const release of ["0.5", "0.7"] as const) {
  test(`${release}: the daemon side starts with nothing but handle`, async () => {
    const bundle = await compile("server", release);
    assert.doesNotMatch(bundle, /require\("react/);
    const handlers = new Map<string, unknown>();
    const require = createRequire(import.meta.url);
    const nodeModules = [
      "node:child_process",
      "node:crypto",
      "node:fs",
      "node:os",
      "node:path",
      "node:zlib",
    ];
    const cleanup = start(
      bundle,
      {
        ...Object.fromEntries(nodeModules.map((name) => [name, require(name)])),
        "@getpaseo/plugin/server": { defineRpc },
        zod,
      },
      { handle: ({ name }: { name: string }, run: unknown) => handlers.set(name, run) },
    );
    assert.deepEqual([...handlers.keys()], ["usage.report", "agents.status", "limits.read"]);
    assert.doesNotThrow(cleanup);
  });

  test(`${release}: the app side registers its views and draws them`, async (t) => {
    const { registered, state } = await app(t, release);
    assert.deepEqual([...registered.surfaces.keys()], ["usage"]);
    assert.deepEqual([...registered.panels.keys()], ["session"]);
    assert.equal(registered.sidebar[0]?.surface, "usage");
    const opened: string[] = [];
    for (const { onSelect } of registered.commands) {
      onSelect({
        openPanel: (id: string) => opened.push(id),
        openSurface: (id: string) => opened.push(id),
      });
    }
    assert.deepEqual(opened, ["session", "usage"]);

    const panel = registered.panels.get("session");
    assert.ok(panel);
    const props = { context: "agent", workspaceId: "w1", agentId: "Agent_1" };
    const session = await render(t, panel.Component, props);
    assert.match(session.text(), /59:5\d/);
    assert.match(session.text(), /\$0\.04 while warm, \$1\.60 once cold/);
    assert.match(session.text(), /Context window\n42% used\n84k of 200k · 116k free · claude-opus/);
    assert.match(
      session.text(),
      /Monthly spend limit: 58% left\n+58 \$ left of 100 \$ · 42 \$ used/,
    );
    assert.deepEqual(state.asked.at(-1), {
      agents: [{ agentId: "Agent_1", sessionId: "native", model: "opus" }],
    });

    const surface = registered.surfaces.get("usage");
    assert.ok(surface);
    const screen = await render(t, surface);
    assert.match(screen.text(), /Fix the build\n59:5\d · 90% · \$1\.24/);
    assert.match(screen.text(), /Current session: 91% left/);
    assert.match(screen.text(), /No price known for mystery-model/);
    assert.match(screen.text(), /Models, Dec 2026/);
  });
}

test("the clock runs down in the panel and turns cold by itself", async (t) => {
  const { registered, state } = await app(t, "0.5");
  state.clock = clock({ expiresAt: Date.now() + 700 });
  const panel = registered.panels.get("session");
  assert.ok(panel);
  const session = await render(t, panel.Component, { agentId: "Agent_1", workspaceId: "w1" });
  assert.match(session.text(), /0:01/);
  await act(() => new Promise((resolve) => setTimeout(resolve, 1100)));
  assert.match(session.text(), /Cold\n/);
  assert.match(session.text(), /Went cold/);
});

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const chipNames = (pills: Map<string, unknown>) => [...pills.keys()];

test("0.7: every agent with usage has three chips until it is archived", async (t) => {
  const { state, update } = await app(t, "0.7");
  await settle();
  assert.deepEqual(chipNames(state.pills), [
    "usage-cache-agent-1",
    "usage-session-agent-1",
    "usage-limits-agent-1",
  ]);
  const props = { agentId: "Agent_1", workspaceId: "w1" };
  const views = [];
  for (const { Component } of state.pills.values()) views.push(await render(t, Component, props));
  const [cache, session, planned] = views.map((view) => view.text());
  assert.match(cache ?? "", /^59:5\d · 42% · 84k\/200k\n$/);
  assert.equal(session, "90% · $1.24\n");
  assert.equal(planned, "5h 91% · M 58% · Bal 58 $\n");
  for (const { onPress } of state.pills.values()) onPress();
  const panel = ["session", { workspaceId: "w1", agentId: "Agent_1" }];
  assert.deepEqual(state.opened, [panel, panel, ["usage"]]);
  // Only the agent in use is asked about, and never with `refresh`.
  assert.deepEqual(state.limitsAsked, [{ only: "claude" }]);

  // A turn that starts reads the status again, but not the limits.
  const asked = state.asked.length;
  update({ kind: "upsert", agent: { ...state.agents[0], status: "running" } });
  await settle(2100);
  assert.equal(state.asked.length, asked + 1);
  assert.equal(state.limitsAsked.length, 1);

  update({ kind: "upsert", agent: { ...state.agents[0], archivedAt: "2026-12-28T10:05:00Z" } });
  await settle(2100);
  assert.equal(state.pills.size, 0);
  for (const view of views) assert.equal(view.text(), "");
  for (const stop of state.cleanups.splice(0)) stop();
  assert.equal(state.subscribers.size, 0);
});

test("0.7: two agents get their own chips, and stopping removes all of them", async (t) => {
  const { state, update } = await app(t, "0.7");
  const [first] = state.agents;
  assert.ok(first);
  await settle();
  update({ kind: "upsert", agent: { ...first, id: "Agent_2" } });
  await settle(2100);
  assert.equal(state.pills.size, 6);
  assert.equal(new Set([...state.pills.values()].map(({ agentId }) => agentId)).size, 2);
  for (const stop of state.cleanups.splice(0)) stop();
  assert.equal(state.pills.size, 0);
});

test("0.7: without limits the other chips stay, and the third comes when they are known", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { state } = await app(t, "0.7");
  state.limitsFail = true;
  await settle();
  assert.deepEqual(chipNames(state.pills), ["usage-cache-agent-1", "usage-session-agent-1"]);

  // Nothing to show yet: the daemon is still reading.
  state.limitsFail = false;
  const claude = { ...limits.claude, windows: [], balances: [], refreshing: true };
  state.limits = { ...limits, claude };
  await settle(10_200);
  assert.equal(state.limitsAsked.length, 2);
  assert.equal(state.pills.size, 2);

  state.limits = limits;
  await settle(5200);
  assert.equal(state.limitsAsked.length, 3);
  assert.deepEqual(chipNames(state.pills).at(-1), "usage-limits-agent-1");
});

test("0.7: a chip is only drawn again when its text changes", async (t) => {
  const { state } = await app(t, "0.7");
  await settle();
  const drawn: Record<string, number> = {};
  for (const [id, { Component }] of state.pills) {
    const Counted = (props: object) =>
      React.createElement(
        React.Profiler,
        { id, onRender: () => (drawn[id] = (drawn[id] ?? 0) + 1) },
        React.createElement(Component as React.FC<object>, props),
      );
    await render(t, Counted as React.FC<never>, { agentId: "Agent_1", workspaceId: "w1" });
  }
  const before = { ...drawn };
  await settle(2500);
  const more = (chip: string) =>
    (drawn[`usage-${chip}-agent-1`] ?? 0) - (before[`usage-${chip}-agent-1`] ?? 0);
  assert.ok(more("cache") >= 2);
  assert.equal(more("session"), 0);
  assert.equal(more("limits"), 0);

  // Nor does the countdown go on in a hidden window.
  await act(async () => ReactQuery.focusManager.setFocused(false));
  t.after(() => ReactQuery.focusManager.setFocused(undefined));
  const hidden = more("cache");
  await settle(1500);
  assert.equal(more("cache"), hidden);
  await act(async () => ReactQuery.focusManager.setFocused(true));
  assert.equal(more("cache"), hidden + 1);
});

test("the usage screen asks for what is due only, and nothing when it is hidden", async (t) => {
  // Without a `window`, React Query takes Node for a server and never polls.
  ReactQuery.environmentManager.setIsServer(() => false);
  t.after(() => ReactQuery.environmentManager.setIsServer(() => true));
  const { registered, state, update } = await app(t, "0.5");
  const surface = registered.surfaces.get("usage");
  assert.ok(surface);
  const screen = await render(t, surface);
  await settle(2500);
  assert.equal(state.asked.length, 1);
  assert.equal(state.limitsAsked.length, 1);
  await settle(8000);
  assert.equal(state.asked.length, 2);
  assert.equal(state.limitsAsked.length, 1);

  await act(async () => ReactQuery.focusManager.setFocused(false));
  t.after(() => ReactQuery.focusManager.setFocused(undefined));
  state.agents = [{ ...state.agents[0]!, title: "Renamed", status: "running" }];
  update({ kind: "upsert", agent: state.agents[0] });
  await settle(2500);
  assert.equal(state.asked.length, 2);
  await act(async () => ReactQuery.focusManager.setFocused(true));
  await settle();
  assert.equal(state.asked.length, 3);
  assert.match(screen.text(), /Renamed/);
});

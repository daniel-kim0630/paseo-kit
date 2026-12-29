import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { MAX_TURNS, type EditsInput, type EditsReport } from "../edits.shared";
import { EditsFeed } from "../client/edits/feed";
import { APP_MODULES, compile, start } from "./legacy-host";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const changes = (...files: [string, number, number, ("edited" | "new" | "deleted")?][]) => ({
  added: files.reduce((sum, [, added]) => sum + added, 0),
  removed: files.reduce((sum, [, , removed]) => sum + removed, 0),
  approximate: false,
  fileCount: files.length,
  files: files.map(([label, added, removed, kind = "edited"]) => ({
    path: `C:\\work\\${label}`,
    label,
    kind,
    added,
    removed,
    approximate: false,
  })),
});
const report: EditsReport = {
  status: "ok",
  version: "1",
  source: "claude",
  session: changes(["src\\app.ts", 12, 3], ["old.md", 0, 9, "deleted"], ["new.md", 4, 0, "new"]),
  turns: [
    { id: "t2", title: "Fix the build", at: Date.now(), ...changes(["src\\app.ts", 2, 1]) },
    { id: "t1", title: "Start", at: null, ...changes(["new.md", 4, 0, "new"]) },
  ],
  olderTurns: 7,
};

/** The panel in an app whose page can show and hide it. */
async function open(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = {
    observers: new Set<(entries: { isIntersecting: boolean }[]) => void>(),
    listeners: new Set<string>(),
  };
  class Element {}
  Object.assign(globalThis, {
    Element,
    document: {
      visibilityState: "visible",
      addEventListener: (type: string) => page.listeners.add(type),
      removeEventListener: (type: string) => page.listeners.delete(type),
    },
    IntersectionObserver: class {
      private readonly notify: (entries: { isIntersecting: boolean }[]) => void;
      constructor(notify: (entries: { isIntersecting: boolean }[]) => void) {
        this.notify = notify;
      }
      observe() {
        page.observers.add(this.notify);
      }
      disconnect() {
        page.observers.delete(this.notify);
      }
    },
  });
  t.after(() => {
    for (const name of ["Element", "document", "IntersectionObserver"]) {
      Reflect.deleteProperty(globalThis, name);
    }
  });

  const agent = {
    id: "agent",
    provider: "claude",
    cwd: "C:\\work",
    status: "idle",
    persistence: { sessionId: "session", nativeHandle: "native" },
  };
  const state = {
    asked: [] as EditsInput[],
    opened: [] as unknown[],
    answer: (async () => report) as () => Promise<unknown>,
    reveal: { status: "done" } as object,
    looked: 0,
    subscribers: new Set<(update: unknown) => void>(),
  };
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => {
          state.looked += 1;
          return { agent };
        },
      }),
      subscribe: (listener: (update: unknown) => void) => {
        state.subscribers.add(listener);
        return () => state.subscribers.delete(listener);
      },
    },
  };
  const modules = {
    ...APP_MODULES,
    "@getpaseo/plugin": {
      ...APP_MODULES["@getpaseo/plugin"],
      usePaseo: () => paseo,
      useRpc: (contract: { name: string }) => async (input: EditsInput) => {
        if (contract.name === "links.open") {
          state.opened.push(input);
          return state.reveal;
        }
        state.asked.push(input);
        return state.answer();
      },
    },
  };
  let Panel: React.FC<Record<string, unknown>> | undefined;
  // 0.5, whose panels get six colors only.
  start(await compile("client", "0.5"), modules, {
    addTheme() {},
    addCommandCenterItem() {},
    addWorkspacePanel: ({ Component }: { Component: typeof Panel }) => (Panel = Component),
  });
  assert.ok(Panel);
  assert.equal(state.subscribers.size, 0, "nothing happens before the panel opens");
  const props = {
    agentId: "agent",
    workspaceId: "w1",
    context: "agent",
    layout: { compact: false, platform: "web" },
    theme: {
      colors: {
        surface0: "#fff",
        foreground: "#111",
        foregroundMuted: "#666",
        accent: "#36c",
        accentForeground: "#fff",
        statusDanger: "#c00",
      },
    },
  };
  let view: ReactTestRenderer | undefined;
  await act(async () => {
    view = create(React.createElement(Panel!, props), { createNodeMock: () => new Element() });
  });
  assert.ok(view);
  const shown = view;
  const text = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(text).join("");
    const { type, children } = (node ?? {}) as { type?: string; children?: unknown[] };
    const joined = (children ?? []).map(text).join("");
    return type === "Text" ? `${joined}|` : joined;
  };
  return {
    state,
    page,
    text: () => text(shown.toJSON()),
    show: (isIntersecting: boolean) =>
      act(async () => {
        for (const notify of page.observers) notify([{ isIntersecting }]);
      }),
    wait: (ms: number) => act(async () => t.mock.timers.tick(ms)),
    update: (change: object) =>
      act(async () => {
        const updated = { ...agent, ...change };
        for (const notify of state.subscribers) notify({ kind: "upsert", agent: updated });
      }),
    press: (label: RegExp) =>
      act(async () => {
        const button = shown.root.findAll(
          ({ type, props }) =>
            (type as unknown) === "Pressable" &&
            label.test(`${props.accessibilityLabel ?? ""}${textOf(props.children)}`),
        )[0];
        assert.ok(button, `${label}`);
        assert.ok(!button.props.disabled, `${label} is disabled`);
        button.props.onPress();
      }),
    close: () => act(async () => shown.unmount()),
  };
}

/** The strings anywhere below an element that is not drawn yet. */
function textOf(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join("");
  const props = (node as { props?: { children?: unknown; title?: unknown } } | null)?.props;
  return props ? textOf(props.children) : "";
}

test("shows the session, the latest turn's files and older turns on demand", async (t) => {
  const { state, text, show, press } = await open(t);
  assert.equal(state.looked, 0, "a panel in a hidden tab reads nothing");
  await show(true);
  assert.deepEqual(state.asked, [
    {
      agentId: "agent",
      provider: "claude",
      sessionId: "native",
      cwd: "C:\\work",
      turns: 20,
      known: undefined,
    },
  ]);
  assert.match(text(), /Whole session · 3 files\|\+16\|−12\|/);
  assert.match(text(), /▾\|Fix the build\|Latest turn · .*1 file\|\+2\|−1\|app\.ts\|src\\\|\+2\|−1\|/);
  assert.match(text(), /▸\|Start\|1 file\|\+4\|−0\|Show older/);
  await press(/Start/);
  assert.match(text(), /▾\|Start\|1 file\|\+4\|−0\|new\.md\|\|new\|\+4\|−0\|/);
  await press(/Fix the build/);
  assert.match(text(), /▸\|Fix the build/);

  await press(/Show all files/);
  assert.match(text(), /old\.md\|\|deleted\|\+0\|−9\|/);
  assert.doesNotMatch(text(), /Fix the build/);
  await press(/Show turns/);
  await press(/Show older turns \(7\)/);
  assert.deepEqual([state.asked.at(-1)?.turns, state.asked.at(-1)?.known], [100, "1"]);
});

test("a file is shown in its folder, or the panel says why not", async (t) => {
  const { state, text, show, press } = await open(t);
  await show(true);
  await press(/src\\app\.ts/);
  assert.deepEqual(state.opened, [{ href: "C%3A%5Cwork%5Csrc%5Capp.ts", action: "reveal" }]);
  state.reveal = { status: "missing" };
  await press(/src\\app\.ts/);
  assert.match(text(), /File not found: C:\\work\\src\\app\.ts/);
});

test("asks only in view, and between turns not at all", async (t) => {
  const { state, page, show, wait, update, close, text } = await open(t);
  await show(true);
  assert.ok(page.listeners.has("visibilitychange"));
  await wait(60_000);
  assert.equal(state.asked.length, 1, "an idle agent");

  await update({ status: "running" });
  await wait(1_000);
  assert.equal(state.asked.length, 2);
  assert.match(text(), /Running now/);
  // The same news again changes nothing.
  await update({ status: "running" });
  await wait(4_000);
  assert.equal(state.asked.length, 2);
  await wait(1_000);
  assert.equal(state.asked.length, 3);

  await show(false);
  await wait(60_000);
  await update({ status: "idle" });
  await wait(60_000);
  assert.equal(state.asked.length, 3, "hidden");
  await show(true);
  assert.equal(state.asked.length, 4);
  assert.equal(state.looked, 1);

  await update({ status: "running" });
  await close();
  await wait(60_000);
  assert.equal(state.asked.length, 4, "closed");
  assert.deepEqual([state.subscribers.size, page.observers.size], [0, 0]);
  assert.ok(!page.listeners.has("visibilitychange"));
});

test("a failed read is shown and gone after the next good one", async (t) => {
  const { state, text, show, wait, update } = await open(t);
  state.answer = async () => {
    throw new Error("The host is offline");
  };
  await show(true);
  assert.match(text(), /The host is offline/);
  state.answer = async () => report;
  await update({ status: "running" });
  await wait(1_000);
  assert.doesNotMatch(text(), /offline/);
  // Nothing new keeps what is there.
  state.answer = async () => ({ status: "unchanged" });
  await wait(5_000);
  assert.match(text(), /Fix the build/);
});

test("stop or hide during agent refresh cancels the pending RPC read", async () => {
  const asked: EditsInput[] = [];
  let releaseRefresh!: () => void;
  const makeFeed = () =>
    new EditsFeed(
      {
        agentId: "agent",
        agents: {
          ref: () =>
            ({
              refresh: () =>
                new Promise((resolve) => {
                  releaseRefresh = () =>
                    resolve({
                      agent: {
                        id: "agent",
                        provider: "claude",
                        cwd: "C:\\work",
                        status: "idle",
                        persistence: { sessionId: "session", nativeHandle: "native" },
                      },
                    });
                }),
            }) as never,
          subscribe: () => () => {},
        },
        read: async (input) => {
          asked.push(input);
          return report;
        },
        onChange: () => {},
      },
      20,
    );

  // Stop while refresh is in-flight.
  const stopped = makeFeed();
  stopped.setVisible(true);
  stopped.stop();
  releaseRefresh();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(asked.length, 0);

  // Hide while refresh is in-flight.
  const hidden = makeFeed();
  hidden.setVisible(true);
  hidden.setVisible(false);
  releaseRefresh();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(asked.length, 0);
  hidden.stop();
});

test("showTurns clamps requests to MAX_TURNS so RPC validation never fails", async () => {
  const asked: EditsInput[] = [];
  const feed = new EditsFeed(
    {
      agentId: "agent",
      agents: {
        ref: () =>
          ({
            refresh: async () => ({
              agent: {
                id: "agent",
                provider: "claude",
                cwd: "C:\\work",
                status: "idle",
                persistence: { sessionId: "session", nativeHandle: "native" },
              },
            }),
          }) as never,
        subscribe: () => () => {},
      },
      read: async (input) => {
        asked.push(input);
        return report;
      },
      onChange: () => {},
    },
    20,
  );
  feed.setVisible(true);
  await Promise.resolve();
  await Promise.resolve();
  feed.showTurns(MAX_TURNS + 60);
  await Promise.resolve();
  await Promise.resolve();
  feed.stop();
  assert.equal(asked.at(-1)?.turns, MAX_TURNS);
});

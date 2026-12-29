import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test, type TestContext } from "node:test";
import type * as zod from "zod";
import type { OpenLinkInput, OpenLinkResult } from "../contracts.shared";
import { APP_MODULES, compile, start, type Release } from "./legacy-host";

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

type Click = Record<string, unknown> & { taken: boolean };
type Command = { id: string; context: string; onSelect(context: unknown): Promise<void> };

/** The app side of a release, on a page with one assistant message. */
async function app(
  t: TestContext,
  release: Release,
  options: { tree?: boolean; hostId?: string; pathname?: string } = {},
) {
  const listeners = new Set<[string, (event: Click) => void]>();
  const state = {
    asked: [] as OpenLinkInput[],
    toasts: [] as string[],
    searched: [] as unknown[],
    left: 0,
    answer: (_input: OpenLinkInput): OpenLinkResult => ({ status: "done" }),
    entries: [] as { path: string; kind: string }[],
    commands: [] as Command[],
  };
  Object.assign(globalThis, {
    document: {
      addEventListener: (type: string, listener: (event: Click) => void) =>
        listeners.add([type, listener]),
      removeEventListener: (type: string, listener: (event: Click) => void) => {
        for (const entry of listeners) {
          if (entry[0] === type && entry[1] === listener) listeners.delete(entry);
        }
      },
    },
    location: { pathname: options.pathname ?? "/h/host/workspace/b64_QzpcV29yaw" },
  });

  const click = async (
    href: string,
    event: object = {},
    style = "display: contents;",
    message = true,
  ) => {
    const anchor = {
      getAttribute: (name: string) => (name === "href" ? href : style),
      closest: (selector: string) =>
        message && selector === '[data-testid="assistant-message"]' ? {} : null,
    };
    const dispatch = (init: object) => {
      const sent: Click = {
        target: element,
        button: 0,
        detail: 1,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        taken: false,
        preventDefault() {},
        stopImmediatePropagation: () => (sent.taken = true),
        ...init,
      };
      for (const [type, listener] of listeners) {
        if (type !== "click") continue;
        listener(sent);
        if (sent.taken) return true;
      }
      state.left += 1;
      return false;
    };
    const client = {
      invokePluginRpc: async (plugin: string, method: string, input: OpenLinkInput) => {
        assert.deepEqual([plugin, method], ["desktop-extras-legacy", "links.open"]);
        state.asked.push(input);
        return state.answer(input);
      },
      getDirectorySuggestions: async (query: unknown) => {
        state.searched.push(query);
        return { entries: state.entries };
      },
    };
    const toast = { show: (message: string) => state.toasts.push(message) };
    const provider = { memoizedProps: { client, workspaceRoot: "C:\\work", toast }, return: null };
    const row = { memoizedProps: { client, workspaceRoot: "C:\\work" }, return: provider };
    const element = {
      isConnected: true,
      closest: () => anchor,
      click: () => dispatch({}),
      ...(options.tree === false
        ? {}
        : { __reactFiber$abc: { memoizedProps: "text", return: row } }),
    };
    const taken = dispatch(event);
    await settle();
    return taken;
  };

  const context: Record<string, unknown> = {
    addTheme() {},
    addWorkspacePanel() {},
    addCommandCenterItem: (item: Command) => state.commands.push(item),
  };
  const rpc = async (contract: { output: zod.ZodType }, input: OpenLinkInput) => {
    state.asked.push(input);
    return contract.output.parse(state.answer(input));
  };
  const stops: (() => void)[] = [];
  if (release === "0.7") {
    context.addClientSide = (contribute: (client: unknown) => () => void) =>
      stops.push(
        contribute(options.hostId ? { rpc, host: { id: options.hostId } } : { rpc }),
      );
  }
  const load = async () =>
    start(await compile("client", release), APP_MODULES, context);
  const cleanup = await load();
  t.after(() => {
    for (const stop of stops) stop();
    cleanup();
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "location");
  });
  return { state, click, rpc, load, cleanup, listeners };
}

for (const release of ["0.5", "0.7"] as const) {
  test(`${release}: the daemon side starts with nothing but handle`, async () => {
    const bundle = await compile("server", release);
    const require = createRequire(import.meta.url);
    const names = ["child_process", "crypto", "fs", "fs/promises", "os", "path", "zlib"].map(
      (name) => `node:${name}`,
    );
    const handlers: string[] = [];
    const cleanup = start(
      bundle,
      {
        ...Object.fromEntries(names.map((name) => [name, require(name)])),
        ...APP_MODULES,
      },
      { handle: ({ name }: { name: string }) => handlers.push(name) },
    );
    assert.doesNotMatch(bundle, /require\("react/);
    assert.deepEqual(handlers, ["links.open", "edits.read"]);
    assert.doesNotThrow(cleanup);
  });

  test(`${release}: works from the first click, without opening a view of the plugin`, async (t) => {
    const { state, click } = await app(t, release);
    assert.equal(await click("out/a.xlsx"), true);
    assert.equal(await click("out/a.xlsx", { altKey: true }), true);
    assert.deepEqual(state.asked, [
      { href: "out/a.xlsx", action: "reveal", cwd: "C:\\work" },
      { href: "out/a.xlsx", action: "open", cwd: "C:\\work" },
    ]);
    assert.deepEqual(state.toasts, []);
  });

  test(`${release}: every other click stays with Paseo`, async (t) => {
    const { state, click } = await app(t, release);
    assert.equal(await click("https://example.com"), false);
    assert.equal(await click("src/app.ts:42"), false);
    assert.equal(await click("a.xlsx", { altKey: true, ctrlKey: true }), false, "AltGr");
    assert.equal(await click("a.xlsx", { shiftKey: true }), false);
    assert.equal(await click("a.xlsx", { metaKey: true }), false);
    assert.equal(await click("a.xlsx", { button: 1 }), false);
    assert.equal(await click("a.xlsx", {}, "color: red", false), false, "not an assistant message");
    assert.equal(
      await click("a.xlsx", {}, "display: contents;", false),
      false,
      "same style outside an assistant message",
    );
    assert.deepEqual(state.asked, []);
    assert.equal(await click("a.xlsx", { detail: 2 }), true, "a double-click opens once");
    assert.deepEqual(state.asked, []);
  });
}

test("links of the 0.12 interface, which have another style, are recognized by their message", async (t) => {
  const { state, click } = await app(t, "0.7");
  const style = "color: rgb(35, 153, 86); text-decoration: none; overflow-wrap: anywhere;";
  assert.equal(await click("out/a.xlsx", {}, style, true), true);
  assert.equal(await click("https://example.com", {}, style, true), false);
  assert.deepEqual(state.asked, [{ href: "out/a.xlsx", action: "reveal", cwd: "C:\\work" }]);
});

test("a bare name is looked up in the workspace", async (t) => {
  const { state, click } = await app(t, "0.5");
  state.answer = ({ href }) => ({ status: href === "a%20b.md" ? "missing" : "done" });
  state.entries = [{ path: "docs/a b.md", kind: "file" }];
  await click("a%20b.md");
  assert.equal((state.searched[0] as { query: string }).query, "a b.md");
  assert.equal(decodeURIComponent(state.asked[1]?.href ?? ""), "C:\\work/docs/a b.md");
  assert.deepEqual(state.toasts, []);
});

test("problems are shown", async (t) => {
  const { state, click } = await app(t, "0.5");
  state.answer = () => ({ status: "missing" });
  await click("C:/100%25%20done.txt");
  state.answer = () => ({ status: "revealed-instead" });
  await click("setup.exe", { altKey: true });
  state.answer = () => ({ status: "failed", message: "Access denied" });
  await click("a.xlsx");
  assert.match(state.toasts[0] ?? "", /^File not found: C:\/100% done\.txt$/);
  assert.match(state.toasts[1] ?? "", /could run code/);
  assert.equal(state.toasts[2], "Access denied");
  assert.equal(state.left, 0);
});

test("Paseo gets the click back once when the daemon cannot handle it", async (t) => {
  const { state, click, load } = await app(t, "0.5");
  const second = await load(); // The same plugin from another host.
  t.mock.method(console, "warn", () => {});
  state.answer = () => ({ status: "unsupported" });
  await click("a.xlsx");
  assert.deepEqual([state.asked.length, state.left], [1, 1]);
  state.answer = () => {
    throw new Error("Plugin is not installed");
  };
  await click("a.xlsx");
  assert.deepEqual([state.asked.length, state.left], [2, 2]);
  second();
});

test("without React's tree, an unbound 0.7 RPC client leaves clicks to Paseo", async (t) => {
  const { state, click } = await app(t, "0.7", { tree: false });
  assert.equal(await click("a.xlsx"), false);
  assert.deepEqual(state.asked, []);
});

test("without React's tree, 0.7 only uses its RPC when host identity matches the page", async (t) => {
  const { state, click } = await app(t, "0.7", {
    tree: false,
    hostId: "host-a",
    pathname: "/h/host-a/workspace/b64_QzpcV29yaw",
  });
  assert.equal(await click("a.xlsx"), true);
  assert.deepEqual(state.asked, [{ href: "a.xlsx", action: "reveal", workspaceId: "C:\\Work" }]);

  Object.assign(globalThis, { location: { pathname: "/h/host-b/workspace/b64_QzpcV29yaw" } });
  assert.equal(await click("b.xlsx"), false);
  assert.equal(state.asked.length, 1);
});

test("without React's tree, 0.5 binds the command's RPC only to that host", async (t) => {
  const { state, click, rpc } = await app(t, "0.5", {
    tree: false,
    pathname: "/h/host-a/workspace/b64_QzpcV29yaw",
  });
  assert.equal(await click("a.xlsx"), false);
  const command = state.commands.find(({ id }) => id === "show-workspace");
  assert.equal(command?.context, "workspace");
  await command?.onSelect({ rpc, workspace: { directory: "C:\\My work" } });
  assert.deepEqual(state.asked, [{ href: "C%3A%5CMy%20work", action: "reveal" }]);
  assert.equal(await click("a.xlsx"), true);

  // Switching to another host must not reuse host-a's RPC.
  Object.assign(globalThis, { location: { pathname: "/h/host-b/workspace/b64_QzpcV29yaw" } });
  assert.equal(await click("other.xlsx"), false);
  assert.equal(state.asked.length, 2);

  state.answer = () => ({ status: "unsupported" });
  await assert.rejects(
    async () => command?.onSelect({ rpc, workspace: { directory: "/w" } }),
    /Windows or macOS/,
  );
});

test("removing the plugin gives every click back", async (t) => {
  const { click, cleanup, listeners } = await app(t, "0.7");
  cleanup();
  assert.equal(listeners.size, 0);
  assert.equal(await click("a.xlsx"), false);
});

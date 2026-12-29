// Installs this plugin in a real Paseo daemon the way the app's "Install directory" button does,
// opens that release's web app in Chrome, clicks links in an agent's reply, types in its composer
// and opens the panel with the edited files.
// The daemon gets its own temporary home and port, and no relay; the agent is a script, so no model
// is called; and the installed copy writes down what it would run instead of opening windows.
// macOS only.
//
//   npm install --prefix /tmp/paseo-0.5.0 @getpaseo/server@0.5.0 playwright-core
//   npm run verify:host -- /tmp/paseo-0.5.0
//
// Releases from 0.8 on refuse the plugin. There, its app bundle is put into the page instead, to
// check an app that shows a newer version but has the old plugin loader.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import "./register.mjs";

const ID = "desktop-extras-legacy";
const prefix = process.argv[2];
if (!prefix) throw new Error("Usage: real-host.mjs <folder with @getpaseo/server and playwright-core>");
if (process.platform !== "darwin") throw new Error("This check needs macOS.");
const modules = path.resolve(prefix, "node_modules");
const packages = path.join(modules, "@getpaseo");
const require = createRequire(path.join(modules, "x.js"));
const { version } = require(path.join(packages, "server", "package.json"));
const { chromium } = require("playwright-core");
const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "desktop-extras-host-")));
const home = path.join(root, "home");
const work = path.join(root, "My work");
const paseoHome = path.join(home, ".paseo");
// As unpacked by Windows: a folder within a folder, here with a space for good measure.
const plugin = path.join(root, "My Tools", "paseo-kit-main", "plugins", ID);
await cp(source, plugin, {
  recursive: true,
  // A ZIP has no node_modules.
  filter: (file) => !path.relative(source, file).split(path.sep).includes("node_modules"),
});

const launches = path.join(root, "launches.jsonl");
const recorder = path.join(root, "open");
await writeFile(
  recorder,
  `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(launches)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`,
  { mode: 0o755 },
);
const launcher = path.join(plugin, "server", "launch.ts");
const original = await readFile(launcher, "utf8");
assert.ok(original.includes('"/usr/bin/open"'));
await writeFile(launcher, original.replace('"/usr/bin/open"', JSON.stringify(recorder)));

const prompts = path.join(root, "prompts.jsonl");
await mkdir(paseoHome, { recursive: true });
const reply = path.join(root, "reply.md");
await mkdir(path.join(work, "out"), { recursive: true });
await mkdir(path.join(work, "src"));
for (const name of ["out/Q4 report.xlsx", "out/setup.command", "src/deep.ts", "src/app.ts"]) {
  await writeFile(path.join(work, name), "one\ntwo\nthree\n");
}
await writeFile(
  reply,
  `- [relative](out/Q4%20report.xlsx)
- [absolute](<${work}/out/Q4 report.xlsx>)
- [url](file://${encodeURI(work)}/out/Q4%20report.xlsx)
- [folder](./out/)
- [script](out/setup.command)
- [gone](out/gone.xlsx)
- \`deep.ts\`
- [position](src/app.ts:2)
- [website](https://example.com/report.xlsx)
- [drive](C:\\work\\a.xlsx)
- [share](<\\\\server\\share\\a b.xlsx>)
- [share url](file://server/share/a.xlsx)
`,
);
await writeFile(
  path.join(paseoHome, "config.json"),
  JSON.stringify({
    version: 1,
    daemon: { relay: { enabled: false } },
    pluginsEnabled: true,
    agents: {
      providers: {
        extras: {
          extends: "acp",
          label: "Extras",
          command: [process.execPath, path.join(source, "test", "fake-agent.mjs")],
          env: { PROMPTS_FILE: prompts, REPLY_FILE: reply },
        },
      },
    },
  }),
);

const port = await new Promise((resolve, reject) => {
  const server = createServer().on("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const { port: free } = server.address();
    server.close(() => resolve(free));
  });
});
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(PASEO_|CLAUDE|CODEX_|ANTHROPIC)/.test(name)),
);
const daemon = spawn(
  process.execPath,
  [path.join(packages, "server", "dist", "scripts", "supervisor-entrypoint.js")],
  {
    cwd: home,
    env: {
      ...env,
      HOME: home,
      USERPROFILE: home,
      PASEO_HOME: paseoHome,
      PASEO_LISTEN: `127.0.0.1:${port}`,
      PASEO_RELAY_ENABLED: "false",
      PASEO_DICTATION_ENABLED: "false",
      PASEO_VOICE_MODE_ENABLED: "false",
      PASEO_WEB_UI_ENABLED: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let log = "";
for (const stream of [daemon.stdout, daemon.stderr]) stream.on("data", (chunk) => (log += chunk));

/** How many processes the daemon has started, directly or not. */
function descendants() {
  const table = execFileSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
  const parents = table.trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  const family = new Set([daemon.pid]);
  for (const before = { size: 0 }; before.size !== family.size; ) {
    before.size = family.size;
    for (const [pid, parent] of parents) if (family.has(parent)) family.add(pid);
  }
  return family.size - 1;
}

let client;
let browser;
let page;
try {
  const { DaemonClient } = await import(
    pathToFileURL(path.join(packages, "client", "dist", "daemon-client.js")).href
  );
  for (let attempt = 0; ; attempt += 1) {
    client = new DaemonClient({
      url: `ws://127.0.0.1:${port}/ws`,
      clientId: "desktop-extras-host-test",
      clientType: "cli",
      appVersion: version,
      reconnect: { enabled: false },
    });
    try {
      await client.connect();
      break;
    } catch (error) {
      await client.close().catch(() => {});
      if (attempt >= 60 || daemon.exitCode !== null) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  const legacy = Number(version.split(".")[1]) < 8;
  if (legacy) {
    assert.equal((await client.inspectDirectoryPlugin(plugin)).id, ID);
    const without = descendants();
    assert.equal((await client.installDirectoryPlugin(plugin)).id, ID);
    console.log(`Processes of the daemon: ${without} without the plugin, ${descendants()} with it.`);
    const before = descendants();
    await client.reloadPlugin(ID);
    assert.equal(descendants(), before, "a reload leaves no process behind");

    const bundle = (await client.getPluginCatalog()).find(({ id }) => id === ID)?.clientBundle;
    assert.ok(bundle, "the daemon serves an app bundle");
    const chain = new Proxy(() => chain, { get: () => chain });
    const themes = [];
    const panels = [];
    (0, eval)(bundle)(() => ({ defineRpc: (contract) => contract, memo: (view) => view, z: chain })).default({
      addTheme: ({ id }) => themes.push(id),
      addCommandCenterItem() {},
      addWorkspacePanel: ({ id }) => panels.push(id),
    });
    assert.deepEqual(themes, ["emerald", "azure", "contrast"]);
    assert.deepEqual(panels, ["edits"]);
  }

  const { workspace, error } = await client.openProject(work);
  assert.ok(workspace, error ?? "a workspace");
  const agent = await client.createAgent({
    provider: "extras",
    cwd: work,
    workspaceId: workspace.id,
    initialPrompt: "first",
  });

  browser = await chromium.launch({ channel: "chrome" });
  page = await browser.newPage();
  // Never the Paseo that may be running on this computer.
  await page.routeWebSocket(/:6767\//, (socket) => socket.close());
  const opened = [];
  await page.context().route(/example\.com/, (route) => {
    opened.push(route.request().url());
    return route.fulfill({ body: "ok" });
  });
  await page.goto(`http://127.0.0.1:${port}/`);
  if (!legacy) {
    const { compile } = await import("./legacy-host.ts");
    const bundle = await compile("client", "0.7");
    await page.evaluate((code) => {
      const module = { exports: {} };
      const chain = new Proxy(() => chain, {
        get: (_, name) => (name === "parse" ? (value) => value : chain),
      });
      const host = { defineRpc: (contract) => contract, memo: (view) => view, z: chain };
      new Function("require", "module", "exports", code)(() => host, module, module.exports);
      module.exports.default({ addTheme() {}, addCommandCenterItem() {}, addWorkspacePanel() {} });
    }, bundle);
  }
  await page.getByText("My work", { exact: true }).last().click();
  await page.mouse.move(900, 10); // Away from the workspace's hover card.
  const link = (name) => page.locator("a[href]").filter({ hasText: new RegExp(`^${name}$`) });
  await link("website").waitFor({ timeout: 60_000 });


  if (legacy) {
    let seenLaunches = 0;
    const launched = async () => {
      const lines = (await readFile(launches, "utf8").catch(() => "")).split("\n").filter(Boolean);
      const added = lines.slice(seenLaunches).map((line) => JSON.parse(line));
      seenLaunches = lines.length;
      return added;
    };
    const click = async (name, options) => {
      await link(name).click(options);
      await page.waitForTimeout(1200);
      return launched();
    };
    const alt = { modifiers: ["Alt"] };
    const report = path.join(work, "out", "Q4 report.xlsx");

    for (const name of ["relative", "absolute", "url"]) {
      assert.deepEqual(await click(name), [["-R", report]], name);
      assert.deepEqual(await click(name, alt), [[report]], `Alt ${name}`);
    }
    assert.deepEqual(await click("folder"), [["-R", path.join(work, "out")]]);
    assert.deepEqual(await click("folder", alt), [[path.join(work, "out")]]);
    assert.deepEqual(await click("deep.ts"), [["-R", path.join(work, "src", "deep.ts")]], "lookup");
    assert.deepEqual(await click("script", alt), [["-R", path.join(work, "out", "setup.command")]]);
    await page.getByText(/could run code/).waitFor({ timeout: 2000 });
    assert.deepEqual(await click("gone"), []);
    await page.getByText(/File not found: out\/gone\.xlsx/).waitFor({ timeout: 2000 });

    assert.deepEqual(await click("website"), []);
    assert.equal(opened[0], "https://example.com/report.xlsx");
    // How Markdown passes on Windows paths; test/locate.test.ts takes it from here.
    assert.equal(await link("drive").getAttribute("href"), "C:%5Cwork%5Ca.xlsx");
    assert.equal(await link("share").getAttribute("href"), "%5Cserver%5Cshare%5Ca%20b.xlsx");
    assert.equal(await link("share url").getAttribute("href"), "file://server/share/a.xlsx");

    const tab = (name) => page.getByTestId("workspace-tabs-row").getByText(name, { exact: true }).last();
    assert.deepEqual(await click("position"), [], "a source position stays in Paseo");
    await tab("app.ts").waitFor({ timeout: 5000 });
    await tab("first").click();

    // A click the daemon cannot handle goes back to Paseo, which opens the file itself.
    await link("deep.ts").evaluate((element) => {
      let fiber = element[Object.keys(element).find((key) => key.startsWith("__reactFiber$"))];
      while (!fiber.memoizedProps?.client?.invokePluginRpc) fiber = fiber.return;
      const { client } = fiber.memoizedProps;
      client.invokePluginRpc = async () => {
        delete client.invokePluginRpc;
        return { status: "unsupported" };
      };
    });
    assert.deepEqual(await click("deep.ts"), []);
    await tab("deep.ts").waitFor({ timeout: 5000 });
    await tab("first").click();
  } else {
    // No daemon half here: check that the plugin finds this app's connection, folder and toasts.
    await link("relative").evaluate((element) => {
      let fiber = element[Object.keys(element).find((key) => key.startsWith("__reactFiber$"))];
      while (!fiber.memoizedProps?.client?.invokePluginRpc) fiber = fiber.return;
      globalThis.asked = [];
      fiber.memoizedProps.client.invokePluginRpc = async (...call) => {
        globalThis.asked.push(call);
        return globalThis.answer ?? { status: "missing" };
      };
    });
    await link("gone").click({ modifiers: ["Alt"] });
    await page.getByText(/File not found: out\/gone\.xlsx/).waitFor({ timeout: 5000 });
    await link("deep.ts").click();
    await page.waitForTimeout(1200);
    const deep = encodeURIComponent(`${work}/src/deep.ts`);
    const asked = await page.evaluate(() => globalThis.asked);
    assert.deepEqual(
      asked.map(([id, method, { href, action, cwd }]) => [id, method, href, action, cwd]),
      [
        [ID, "links.open", "out/gone.xlsx", "open", work],
        [ID, "links.open", "deep.ts", "reveal", work],
        [ID, "links.open", deep, "reveal", work],
      ],
    );
    // A click the daemon cannot handle goes back to Paseo, which opens the file itself.
    await page.evaluate(() => (globalThis.answer = { status: "unsupported" }));
    await link("deep.ts").click();
    const tab = (name) =>
      page.getByTestId("workspace-tabs-row").getByText(name, { exact: true }).last();
    await tab("deep.ts").waitFor({ timeout: 5000 });
    await tab("first").click();
  }

  const input = page.locator("textarea[data-composer-input]").last();
  await input.waitFor({ timeout: 60_000 });

  let seen = 0;
  /** What the agent was sent since the last call. */
  const sent = async () => {
    await page.waitForTimeout(700);
    const lines = (await readFile(prompts, "utf8").catch(() => "")).split("\n").filter(Boolean);
    const added = lines.slice(seen).map((line) => JSON.parse(line));
    seen = lines.length;
    return added;
  };
  const { keyboard } = page;
  const text = () => input.inputValue();
  const press = async (key) => {
    await keyboard.press(key);
    return text();
  };
  const clear = async () => {
    await press("ControlOrMeta+a");
    assert.equal(await press("Backspace"), "");
  };
  assert.deepEqual(await sent(), ["first"]);
  await input.click();

  // Enter adds a line, wherever the caret is; Ctrl+Enter and Cmd+Enter send.
  await keyboard.type("two");
  assert.equal(await press("Enter"), "two\n");
  await keyboard.type("lines");
  assert.equal(await press("Shift+Enter"), "two\nlines\n");
  assert.equal(await press("Backspace"), "two\nlines");
  assert.deepEqual(await sent(), []);
  assert.equal(await press("Control+Enter"), "");
  assert.deepEqual(await sent(), ["two\nlines"]);
  await keyboard.type("/zzz none");
  await press("Meta+Enter");
  assert.deepEqual(await sent(), ["/zzz none"]);

  // Recall, there and back again, line by line within a message.
  assert.equal(await press("ArrowDown"), "");
  assert.equal(await press("ArrowUp"), "/zzz none");
  assert.equal(await press("ArrowUp"), "two\nlines");
  assert.equal(await press("ArrowUp"), "two\nlines", "to the first line");
  assert.equal(await press("ArrowUp"), "first");
  assert.equal(await press("ArrowUp"), "first", "the oldest message");
  assert.equal(await press("ArrowDown"), "two\nlines");
  assert.equal(await press("ArrowDown"), "/zzz none");
  assert.equal(await press("ArrowDown"), "");
  // An edited message is a new one, and Paseo knows of the recalled text.
  await press("ArrowUp");
  await keyboard.type("!");
  assert.equal(await press("ArrowUp"), "/zzz none!");
  await press("Control+Enter");
  assert.deepEqual(await sent(), ["/zzz none!"]);
  // A draft deleted by mistake survives a recall.
  await keyboard.type("draft");
  await clear();
  assert.equal(await press("ArrowUp"), "/zzz none!");
  await press("ControlOrMeta+z");
  await press("ControlOrMeta+z");
  assert.equal(await text(), "draft");
  await clear();

  // A list of commands takes Enter, but not a recalled command.
  const list = {
    async waitFor() {
      await page.getByText("A command of the agent").first().waitFor({ timeout: 20_000 });
      await page.waitForTimeout(500);
    },
  };
  await keyboard.type("/tid");
  await list.waitFor();
  assert.equal(await press("Enter"), "/tidy ", "Enter picks from the list");
  await press("Backspace");
  await list.waitFor();
  assert.equal(await press("Control+Enter"), "/tidy ", "and so does Ctrl+Enter, as in 0.14");
  assert.deepEqual(await sent(), []);
  await press("Control+Enter");
  assert.deepEqual(await sent(), ["/tidy"]);
  assert.equal(await press("ArrowUp"), "/tidy");
  await list.waitFor();
  assert.equal(await press("ArrowUp"), "/zzz none!", "past the open list");
  assert.equal(await press("ArrowDown"), "/tidy");
  await list.waitFor();
  await press("Control+Enter");
  assert.deepEqual(await sent(), ["/tidy"]);

  // While the agent runs, Ctrl+Enter still sends, and the running turn's messages are recalled.
  await keyboard.type("wait 1");
  await press("Control+Enter");
  assert.deepEqual(await sent(), ["wait 1"]);
  assert.equal(await press("ArrowUp"), "wait 1");
  await clear();
  await keyboard.type("wait 2");
  await press("Control+Enter");
  await page.waitForTimeout(1500);
  assert.deepEqual(await sent(), ["wait 2"], "sent, not queued");
  assert.equal(await press("ArrowUp"), "wait 2");
  assert.equal(await press("ArrowUp"), "wait 1");
  await clear();

  // Hangul. The first keydown belongs to the input method; a second may or may not follow.
  const cdp = await page.context().newCDPSession(page);
  const composing = { code: "Enter", key: "Process", windowsVirtualKeyCode: 229, modifiers: 2 };
  const enter = { code: "Enter", key: "Enter", windowsVirtualKeyCode: 13, modifiers: 2 };
  for (const second of [false, true]) {
    await cdp.send("Input.imeSetComposition", { text: "한", selectionStart: 1, selectionEnd: 1 });
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...composing });
    await cdp.send("Input.insertText", { text: "한" });
    if (second) await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...enter });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
    assert.deepEqual(await sent(), ["한"], `sent once, second keydown: ${second}`);
    assert.equal(await text(), "");
  }

  // The other way round, chosen in the Command Center.
  const choose = async (title) => {
    if (legacy) {
      await press("ControlOrMeta+k");
      await keyboard.type(title);
      await page.getByText(`Composer: ${title}`).first().click();
      await input.click();
    } else {
      const value = title.endsWith("Ctrl+Enter") ? "ctrl-enter" : "enter";
      await page.evaluate((key) => localStorage.setItem("composer-keys-legacy.send-key", key), value);
    }
  };
  await choose("send with Enter");
  await keyboard.type("plain");
  assert.equal(await press("Enter"), "");
  assert.deepEqual(await sent(), ["plain"]);
  await choose("send with Ctrl+Enter");
  await keyboard.type("a");
  assert.equal(await press("Enter"), "a\n");
  await clear();

  if (legacy) {
    // The edited files, next to the chat. This agent has no log, so they come from the chat.
    await keyboard.type("edit");
    await press("Control+Enter");
    assert.deepEqual(await sent(), ["edit"]);
    await press("ControlOrMeta+k");
    await keyboard.type("edited files");
    await page.getByText("Show edited files (+/− lines)").first().click();
    await page.getByText("Whole session · 1 file").waitFor({ timeout: 10_000 });
    await page.getByText("Counted from the chat").waitFor({ timeout: 1000 });
    const row = page.getByRole("button", { name: /^src\/app\.ts, edited, 2 added, 1 removed$/ });
    await row.waitFor({ timeout: 1000 });
    if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
    await row.click();
    await page.waitForTimeout(1200);
    const shown = (await readFile(launches, "utf8")).trim().split("\n").at(-1);
    assert.deepEqual(JSON.parse(shown), ["-R", path.join(work, "src", "app.ts")]);
    // 0.5 opens it as a tab over the chat, later releases next to it.
    const isTab = !(await input.isVisible());
    const showPanel = () => page.getByText("Edited files", { exact: true }).last().click();
    const hidePanel = () =>
      isTab
        ? page.locator('[data-testid^="workspace-tab-agent_"]').last().click()
        : page.getByText("Files", { exact: true }).first().click();
    await link("deep.ts").evaluate((element) => {
      let fiber = element[Object.keys(element).find((key) => key.startsWith("__reactFiber$"))];
      while (!fiber.memoizedProps?.client?.invokePluginRpc) fiber = fiber.return;
      const { client } = fiber.memoizedProps;
      const invoke = client.invokePluginRpc.bind(client);
      globalThis.reads = 0;
      client.invokePluginRpc = (id, method, ...rest) => {
        if (method === "edits.read") globalThis.reads += 1;
        return invoke(id, method, ...rest);
      };
    });
    const reads = () => page.evaluate(() => globalThis.reads);
    if (isTab) await hidePanel();
    await input.click();
    await keyboard.type("wait 3");
    await press("Control+Enter");
    assert.deepEqual(await sent(), ["wait 3"]);
    // The panel moves on by itself, but only in view.
    if (isTab) await showPanel();
    await page.getByText("No files edited.").waitFor({ timeout: 8000 });
    await page.waitForTimeout(6000);
    assert.ok((await reads()) >= 2, "a running agent");
    await hidePanel();
    await page.waitForTimeout(500);
    const before = await reads();
    await page.waitForTimeout(7000);
    assert.equal(await reads(), before, "a hidden panel asks nothing");
    await showPanel();
    await page.waitForTimeout(1000);
    assert.ok((await reads()) > before, "back in view");
    if (isTab) await hidePanel();
    await input.click();

    await client.removePlugin(ID);
    await page.waitForTimeout(1500);
    assert.equal(await press("ArrowUp"), "", "removed");
    await keyboard.type("as before");
    await press("Enter");
    assert.deepEqual(await sent(), ["as before"]);
  } else {
    // The panel cannot be opened here, but what it reads from the chat can be checked.
    await keyboard.type("edit");
    await press("Control+Enter");
    assert.deepEqual(await sent(), ["edit"]);
    const { EditsReader } = await import("../server/edits/reader.ts");
    const reader = new EditsReader(() => ({ claude: [], codex: [] }));
    const about = { agentId: agent.id, provider: "extras", sessionId: "keys", cwd: work, turns: 5 };
    const fetchChat = (options) => client.fetchAgentTimeline(agent.id, options);
    const report = await reader.read(about, fetchChat);
    assert.deepEqual(
      report.session.files.map(({ label, added, removed }) => [label, added, removed]),
      [["src/app.ts", 2, 1]],
    );
    assert.equal(report.turns[0].title, "edit");
    const again = await reader.read({ ...about, known: report.version }, fetchChat);
    assert.equal(again.status, "unchanged");
  }

  console.log(`Paseo ${version}: links, the composer's keys and the edited files do what they should in the real app.`);
} catch (error) {
  console.error(log.split("\n").slice(-40).map((line) => line.slice(0, 400)).join("\n"));
  const picture = path.join(os.tmpdir(), "desktop-extras-failure.png");
  await page?.screenshot({ path: picture }).then(() => console.error(picture), () => {});
  throw error;
} finally {
  await browser?.close().catch(() => {});
  await client?.close().catch(() => {});
  if (daemon.exitCode === null) {
    const exited = new Promise((resolve) => daemon.once("exit", resolve));
    daemon.kill("SIGTERM");
    const forced = setTimeout(() => daemon.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(forced);
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}

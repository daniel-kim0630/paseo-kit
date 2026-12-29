// Installs this plugin in a real Paseo daemon the way the app's "Install directory" button does,
// opens that release's web app in Chrome and types in its composer. The daemon gets its own
// temporary home and port, and no relay; the agent is a script, so no model is called.
//
//   npm install --prefix /tmp/paseo-0.5.0 @getpaseo/server@0.5.0 playwright-core
//   npm run verify:host -- /tmp/paseo-0.5.0
//
// Releases from 0.8 on refuse the plugin. There, its app bundle is put into the page instead, to
// check the composer of an app that shows a newer version but has the old plugin loader.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import "./register.mjs";

const ID = "composer-keys-legacy";
const prefix = process.argv[2];
if (!prefix) throw new Error("Usage: real-host.mjs <folder with @getpaseo/server and playwright-core>");
const modules = path.resolve(prefix, "node_modules");
const packages = path.join(modules, "@getpaseo");
const require = createRequire(path.join(modules, "x.js"));
const { version } = require(path.join(packages, "server", "package.json"));
const { chromium } = require("playwright-core");
const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "composer-keys-host-")));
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

const prompts = path.join(root, "prompts.jsonl");
await mkdir(work, { recursive: true });
await mkdir(paseoHome, { recursive: true });
await writeFile(
  path.join(paseoHome, "config.json"),
  JSON.stringify({
    version: 1,
    daemon: { relay: { enabled: false } },
    pluginsEnabled: true,
    agents: {
      providers: {
        keys: {
          extends: "acp",
          label: "Keys",
          command: [process.execPath, path.join(source, "test", "fake-agent.mjs")],
          env: { PROMPTS_FILE: prompts },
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
      clientId: "composer-keys-host-test",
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
    assert.equal((await client.installDirectoryPlugin(plugin)).id, ID);
    await client.reloadPlugin(ID);
  }

  const { workspace, error } = await client.openProject(work);
  assert.ok(workspace, error ?? "a workspace");
  await client.createAgent({
    provider: "keys",
    cwd: work,
    workspaceId: workspace.id,
    initialPrompt: "first",
  });

  browser = await chromium.launch({ channel: "chrome" });
  page = await browser.newPage();
  // Never the Paseo that may be running on this computer.
  await page.routeWebSocket(/:6767\//, (socket) => socket.close());
  await page.goto(`http://127.0.0.1:${port}/`);
  if (!legacy) {
    const { compile } = await import("./legacy-host.ts");
    const bundle = await compile("client", "0.7");
    await page.evaluate((code) => {
      const module = { exports: {} };
      new Function("require", "module", "exports", code)(() => ({}), module, module.exports);
      module.exports.default({ addCommandCenterItem() {} });
    }, bundle);
  }
  await page.getByText("My work", { exact: true }).last().click();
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
    await client.removePlugin(ID);
    await page.waitForTimeout(1500);
    assert.equal(await press("ArrowUp"), "", "removed");
    await keyboard.type("as before");
    await press("Enter");
    assert.deepEqual(await sent(), ["as before"]);
  }

  console.log(`Paseo ${version}: the composer's keys do what they should in the real app.`);
} catch (error) {
  console.error(log.split("\n").slice(-40).map((line) => line.slice(0, 400)).join("\n"));
  const picture = path.join(os.tmpdir(), "composer-keys-failure.png");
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

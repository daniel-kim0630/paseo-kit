// Installs this plugin in a real Paseo daemon the way the app's "Install directory" button does,
// opens that release's web app in Chrome and clicks links in an agent's reply. The daemon gets its
// own temporary home and port, and no relay; the agent is a script, so no model is called; and the
// installed copy writes down what it would run instead of opening windows. macOS only.
//
//   npm install --prefix /tmp/paseo-0.5.0 @getpaseo/server@0.5.0 playwright-core
//   npm run verify:host -- /tmp/paseo-0.5.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ID = "finder-links-legacy";
const prefix = process.argv[2];
if (!prefix) throw new Error("Usage: real-host.mjs <folder with @getpaseo/server and playwright-core>");
if (process.platform !== "darwin") throw new Error("This check needs macOS.");
const modules = path.resolve(prefix, "node_modules");
const packages = path.join(modules, "@getpaseo");
const require = createRequire(path.join(modules, "x.js"));
const { version } = require(path.join(packages, "server", "package.json"));
const { chromium } = require("playwright-core");
const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "finder-links-host-")));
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

const reply = path.join(root, "reply.md");
await mkdir(path.join(work, "out"), { recursive: true });
await mkdir(path.join(work, "src"));
await mkdir(paseoHome, { recursive: true });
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
        links: {
          extends: "acp",
          label: "Links",
          command: [process.execPath, path.join(source, "test", "fake-agent.mjs")],
          env: { REPLY_FILE: reply },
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
      clientId: "finder-links-host-test",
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

  assert.equal((await client.inspectDirectoryPlugin(plugin)).id, ID);
  assert.equal((await client.installDirectoryPlugin(plugin)).id, ID);
  await client.reloadPlugin(ID);

  const { workspace, error } = await client.openProject(work);
  assert.ok(workspace, error ?? "a workspace");
  await client.createAgent({
    provider: "links",
    cwd: work,
    workspaceId: workspace.id,
    initialPrompt: "Links, please",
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
  await page.getByText("My work", { exact: true }).last().click();
  await page.mouse.move(900, 10); // Away from the workspace's hover card.
  const link = (name) => page.locator("a[href]").filter({ hasText: new RegExp(`^${name}$`) });
  await link("website").waitFor({ timeout: 60_000 });

  let seen = 0;
  const launched = async () => {
    const lines = (await readFile(launches, "utf8").catch(() => "")).split("\n").filter(Boolean);
    const added = lines.slice(seen).map((line) => JSON.parse(line));
    seen = lines.length;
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
  await tab("Links, please").click();

  // A click the daemon cannot handle goes back to Paseo, which opens the file itself.
  await link("deep.ts").evaluate((element) => {
    let fiber = element[Object.keys(element).find((key) => key.startsWith("__reactFiber$"))];
    while (!fiber.memoizedProps?.client?.invokePluginRpc) fiber = fiber.return;
    fiber.memoizedProps.client.invokePluginRpc = async () => ({ status: "unsupported" });
  });
  assert.deepEqual(await click("deep.ts"), []);
  await tab("deep.ts").waitFor({ timeout: 5000 });

  console.log(`Paseo ${version}: installed; clicks and Alt+clicks in the real app do what they should.`);
} catch (error) {
  console.error(log.split("\n").slice(-40).map((line) => line.slice(0, 400)).join("\n"));
  const picture = path.join(os.tmpdir(), "finder-links-failure.png");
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

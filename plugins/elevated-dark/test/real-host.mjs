// Installs this plugin in a real Paseo daemon the way the app's "Install directory" button does,
// and runs the app bundle it serves. The daemon gets its own temporary home and port, and no relay.
//
//   npm install --prefix /tmp/paseo-0.7.0 @getpaseo/server@0.7.0
//   npm run verify:host -- /tmp/paseo-0.7.0
//
// With KEEP_OPEN=1 it also serves that release's web app and waits for Ctrl+C, to look at the themes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ID = "elevated-dark";
const prefix = process.argv[2];
if (!prefix) throw new Error("Usage: real-host.mjs <folder with node_modules/@getpaseo/server>");
const packages = path.resolve(prefix, "node_modules", "@getpaseo");
const { version } = createRequire(import.meta.url)(path.join(packages, "server", "package.json"));
const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const keepOpen = process.env.KEEP_OPEN === "1";

const root = await mkdtemp(path.join(os.tmpdir(), "elevated-dark-host-"));
const home = path.join(root, "home");
const paseoHome = path.join(home, ".paseo");
// As unpacked by Windows: a folder within a folder, here with a space for good measure.
const plugin = path.join(root, "My Tools", "paseo-kit-main", "plugins", ID);
await cp(source, plugin, {
  recursive: true,
  // A ZIP has no node_modules.
  filter: (file) => !path.relative(source, file).split(path.sep).includes("node_modules"),
});
await mkdir(paseoHome, { recursive: true });
await writeFile(
  path.join(paseoHome, "config.json"),
  JSON.stringify({ version: 1, daemon: { relay: { enabled: false } }, pluginsEnabled: true }),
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
      PASEO_WEB_UI_ENABLED: String(keepOpen),
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let log = "";
for (const stream of [daemon.stdout, daemon.stderr]) stream.on("data", (chunk) => (log += chunk));

let client;
try {
  const { DaemonClient } = await import(
    pathToFileURL(path.join(packages, "client", "dist", "daemon-client.js")).href
  );
  for (let attempt = 0; ; attempt += 1) {
    client = new DaemonClient({
      url: `ws://127.0.0.1:${port}/ws`,
      clientId: "elevated-dark-host-test",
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
  const bundle = (await client.getPluginCatalog()).find(({ id }) => id === ID)?.clientBundle;
  assert.ok(bundle, "the daemon serves an app bundle");

  // The bundle is a function of the host's `require`, and this plugin must not need any module.
  const exported = (0, eval)(bundle)((name) => {
    throw new Error(`Unexpected import: ${name}`);
  });
  const themes = [];
  const cleanup = exported.default({ addTheme: (theme) => themes.push(theme) });
  assert.equal(typeof cleanup, "function");
  assert.deepEqual(
    themes.map(({ id }) => id),
    ["emerald", "azure", "contrast"],
  );
  console.log(`Paseo ${version}: installed, reloaded and served ${themes.length} themes.`);

  if (keepOpen) {
    console.log(`Open http://127.0.0.1:${port} and pick a theme in Settings > Appearance.`);
    await new Promise((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
  }
} catch (error) {
  console.error(log.split("\n").slice(-40).join("\n"));
  throw error;
} finally {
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

// Installs this plugin in a real Paseo daemon the way the app's "Install directory" button does,
// and calls it. The daemon gets its own temporary home, logs and port, and no relay.
//
//   npm install --prefix /tmp/paseo-0.7.0 @getpaseo/server@0.7.0
//   npm run verify:host -- /tmp/paseo-0.7.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const prefix = process.argv[2];
if (!prefix) throw new Error("Usage: real-host.mjs <folder with node_modules/@getpaseo/server>");
const packages = path.resolve(prefix, "node_modules", "@getpaseo");
const require = createRequire(import.meta.url);
const { version } = require(path.join(packages, "server", "package.json"));
const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const root = await mkdtemp(path.join(os.tmpdir(), "usage-clock-host-"));
// As unpacked by Windows: a folder within a folder, here with a space for good measure.
const plugin = path.join(root, "My Tools", "paseo-kit-main", "plugins", "usage-clock-legacy");
const home = path.join(root, "home");
const now = Date.now();
const iso = (at) => new Date(at).toISOString();
const claudeId = "11111111-2222-4333-8444-555555555555";
const codexId = "01a00000-0000-7000-8000-000000000001";

async function write(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

// A ZIP has neither node_modules nor anything else that is not committed.
await cp(source, plugin, {
  recursive: true,
  filter: (file) => !file.split(path.sep).includes("node_modules"),
});
await write(
  path.join(home, ".claude", "projects", "C--work", `${claudeId}.jsonl`),
  `${JSON.stringify({
    type: "assistant",
    timestamp: iso(now - 60_000),
    requestId: "req_1",
    message: {
      id: "msg_1",
      model: "claude-opus-5-6",
      usage: {
        input_tokens: 10,
        output_tokens: 100,
        cache_read_input_tokens: 90_000,
        cache_creation_input_tokens: 10_000,
        cache_creation: { ephemeral_1h_input_tokens: 10_000, ephemeral_5m_input_tokens: 0 },
      },
    },
  })}\n`,
);
const tokens = { input_tokens: 1000, cached_input_tokens: 900, output_tokens: 10 };
await write(
  path.join(home, ".codex", "sessions", "2026", "12", "28", `rollout-x-${codexId}.jsonl`),
  [
    { type: "session_meta", payload: { id: codexId } },
    { type: "turn_context", payload: { model: "gpt-6.3-astra" } },
    {
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { total_token_usage: tokens, last_token_usage: tokens },
        rate_limits: {
          primary: { used_percent: 25, window_minutes: 300, resets_at: now / 1000 + 3600 },
        },
      },
    },
  ]
    .map((row) => `${JSON.stringify({ timestamp: iso(now - 30_000), ...row })}\n`)
    .join(""),
);
const paseoHome = path.join(home, ".paseo");
await write(path.join(paseoHome, "usage-clock.json"), JSON.stringify({ claudeLimits: false }));
await write(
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
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let log = "";
for (const stream of [daemon.stdout, daemon.stderr]) stream.on("data", (chunk) => (log += chunk));

const { DaemonClient } = await import(
  pathToFileURL(path.join(packages, "client", "dist", "daemon-client.js")).href
);
let client;
try {
  for (let attempt = 0; ; attempt += 1) {
    client = new DaemonClient({
      url: `ws://127.0.0.1:${port}/ws`,
      clientId: "usage-clock-host-test",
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

  assert.equal((await client.inspectDirectoryPlugin(plugin)).id, "usage-clock-legacy");
  const installed = await client.installDirectoryPlugin(plugin);
  assert.equal(installed.id, "usage-clock-legacy");
  const call = (method, input) => client.invokePluginRpc("usage-clock-legacy", method, input);

  const report = await call("usage.report", {});
  assert.equal(report.scanning, null);
  assert.equal(report.error, null);
  assert.deepEqual(
    report.daily.at(-1).models.map(({ model, priced }) => [model, priced]),
    [
      ["claude-opus-5-6", true],
      ["gpt-6.3-astra", true],
    ],
  );

  const { agents } = await call("agents.status", {
    agents: [
      { agentId: "a", sessionId: claudeId, model: "claude-opus-5-6" },
      { agentId: "b", sessionId: codexId, model: null },
      { agentId: "c", sessionId: "unknown", model: null },
    ],
  });
  assert.deepEqual(
    agents.map(({ source: from, clock }) => [from, clock?.state, clock?.ttlMinutes]),
    [
      ["claude", "warm", 60],
      ["codex", undefined, undefined],
      [null, undefined, undefined],
    ],
  );

  const limits = await call("limits.read", {});
  assert.equal(limits.claude.problem, "Turned off in usage-clock.json.");
  assert.equal(limits.codex.windows[0].usedPercent, 25);

  await client.reloadPlugin("usage-clock-legacy");
  const bundle = (await client.getPluginCatalog()).find(({ id }) => id === "usage-clock-legacy");
  assert.equal(typeof (0, eval)(bundle.clientBundle), "function");
  if (process.env.CLIENT_BUNDLE_OUT) {
    await writeFile(process.env.CLIENT_BUNDLE_OUT, bundle.clientBundle);
  }
  console.log(`Paseo ${version}: installed, answered every request and reloaded.`);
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

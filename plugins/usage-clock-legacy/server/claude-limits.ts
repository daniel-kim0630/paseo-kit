import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Balance, LimitWindow, ProviderLimits } from "../contracts.shared";
import { readConfigState, type Config, type ConfigReadResult } from "./config";
import { parseJson } from "./log-file";
import { parseUsage } from "./usage-text";

// `claude -p /usage` is a local Claude Code command: no model turn and no tokens. Claude Code reads
// the numbers with its own sign-in; this plugin never touches a Claude token.

const TIMEOUT_MS = 45_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const MAX_OUTPUT_CHARS = 1_000_000;
const ARGS = ["-p", "/usage", "--output-format", "json", "--no-session-persistence"];
// An empty folder, so no project settings or CLAUDE.md load.
const WORK_DIR = path.join(os.tmpdir(), "paseo-usage-clock");

export interface SpawnSpec {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/** npm installs Claude Code on Windows as `claude.cmd`, which only cmd.exe can start. */
export function spawnSpec(
  claude: string,
  platform: NodeJS.Platform = process.platform,
  comspec = process.env.ComSpec || "cmd.exe",
): SpawnSpec {
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(claude)) return { file: claude, args: ARGS };
  if (/[\r\n"&|<>^%!]/.test(claude)) {
    throw new Error("The path of claude.cmd contains characters cmd.exe would interpret.");
  }
  return {
    file: comspec,
    args: ["/d", "/s", "/c", `""${claude}" ${ARGS.join(" ")}"`],
    windowsVerbatimArguments: true,
  };
}

const isFile = (file: string) =>
  fs.stat(file).then(
    (stat) => stat.isFile(),
    () => false,
  );

/** The configured path, else `claude` on PATH, else where its installers put it. */
export async function locateClaude(
  configured: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
): Promise<string | null> {
  const explicit = configured.trim().replace(/^~(?=[\\/])/, home);
  if (explicit) return (await isFile(explicit)) ? explicit : null;
  const windows = platform === "win32";
  const separator = windows ? ";" : ":";
  const dirs = [
    ...(env.PATH ?? env.Path ?? "").split(separator).filter(Boolean),
    path.join(home, ".local", "bin"),
    path.join(home, ".claude", "local"),
    ...(windows
      ? [path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "npm")]
      : ["/usr/local/bin", "/opt/homebrew/bin"]),
  ];
  for (const name of windows ? ["claude.exe", "claude.cmd"] : ["claude"]) {
    for (const dir of dirs) {
      const file = path.join(dir.replace(/^"|"$/g, ""), name);
      if (await isFile(file)) return file;
    }
  }
  return null;
}

const running = new Set<ChildProcess>();

const KILL_GRACE_MS = 2_000;

function stop(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid) {
    // Killing cmd.exe alone would leave the claude process it started. Fall back to child.kill()
    // if taskkill fails to spawn or exits non-zero (e.g. access denied).
    const killer = spawn("taskkill", ["/pid", `${child.pid}`, "/t", "/f"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => child.kill());
    killer.on("close", (code) => {
      if (code !== 0) child.kill();
    });
  } else {
    child.kill("SIGKILL");
  }
}

// The daemon disconnects a plugin it stops.
process.once("disconnect", () => {
  for (const child of running) stop(child);
});

export async function runUsage(claude: string, timeoutMs = TIMEOUT_MS): Promise<string> {
  await fs.mkdir(WORK_DIR, { recursive: true });
  const { file, args, windowsVerbatimArguments } = spawnSpec(claude);
  const env = { ...process.env };
  // Set for the daemon's own Electron process; it would change how other Electron apps start.
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: WORK_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments,
    });
    running.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk;
    });
    const finish = (outcome: { ok: true; value: string } | { ok: false; error: Error }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      running.delete(child);
      if (outcome.ok) resolve(outcome.value);
      else reject(outcome.error);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop(child);
      // Never leave `inflight` stuck forever if taskkill/kill fails to close stdio handles.
      graceTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish({ ok: false, error: new Error("claude -p /usage failed: it took too long") });
      }, KILL_GRACE_MS);
    }, timeoutMs);
    child.on("error", (error) => {
      finish({ ok: false, error: new Error(`Could not start claude: ${error.message}`) });
    });
    child.on("close", (code) => {
      const output = parseJson(Buffer.from(stdout));
      if (typeof output?.result === "string" && !output.is_error) {
        finish({ ok: true, value: output.result });
        return;
      }
      const reason = timedOut
        ? "it took too long"
        : `${output?.result ?? stderr.trim().split("\n").at(-1) ?? ""}` || `exit code ${code}`;
      finish({ ok: false, error: new Error(`claude -p /usage failed: ${reason.slice(0, 200)}`) });
    });
  });
}

interface ClaudeLimitsDeps {
  config(): Config;
  configState?: () => ConfigReadResult;
  locate(configured: string): Promise<string | null>;
  run(claude: string): Promise<string>;
  now(): number;
}

/**
 * Runs /usage only when a view asks, at most every `minRefreshMinutes`; failures back off up to an
 * hour. `read` answers at once with what is known.
 */
export class ClaudeLimits {
  private windows: LimitWindow[] = [];
  private balances: Balance[] = [];
  private observedAt: number | null = null;
  private problem: string | null = null;
  private attemptedAt: number | null = null;
  private failures = 0;
  private inflight: Promise<void> | null = null;

  private readonly deps: ClaudeLimitsDeps;
  private readonly readConfigResult: () => ConfigReadResult;

  constructor(deps: Partial<ClaudeLimitsDeps> = {}) {
    this.deps = {
      config: () => readConfigState().config,
      locate: locateClaude,
      run: runUsage,
      now: Date.now,
      ...deps,
    };
    this.readConfigResult =
      deps.configState ??
      (deps.config ? () => ({ config: deps.config!(), error: null }) : readConfigState);
  }

  read(refresh = false): ProviderLimits {
    const { config, error: configError } = this.readConfigResult();
    if (configError) {
      return {
        windows: [],
        balances: [],
        detail: null,
        observedAt: null,
        problem: configError,
        refreshing: false,
      };
    }
    if (!config.claudeLimits) {
      const problem = "Turned off in usage-clock.json.";
      return {
        windows: [],
        balances: [],
        detail: null,
        observedAt: null,
        problem,
        refreshing: false,
      };
    }
    const interval = config.minRefreshMinutes * 60_000;
    const backoff = Math.max(interval, Math.min(interval * 2 ** this.failures, MAX_BACKOFF_MS));
    const wait = refresh ? interval : backoff;
    const due = this.attemptedAt === null || this.deps.now() - this.attemptedAt >= wait;
    if (due && !this.inflight) {
      this.inflight = this.fetch(config).finally(() => {
        this.inflight = null;
      });
    }
    return {
      windows: this.windows,
      balances: this.balances,
      detail: null,
      observedAt: this.observedAt,
      problem: this.problem,
      refreshing: this.inflight !== null,
    };
  }

  /** Waits for a run started by `read`; for tests. */
  settled(): Promise<void> {
    return this.inflight ?? Promise.resolve();
  }

  private async fetch(config: Config): Promise<void> {
    this.attemptedAt = this.deps.now();
    try {
      const claude = await this.deps.locate(config.claudePath);
      if (!claude) {
        throw new Error(
          'Claude Code was not found on this computer. Set "claudePath" in usage-clock.json.',
        );
      }
      const { windows, balances } = parseUsage(await this.deps.run(claude), this.deps.now());
      if (windows.length + balances.length === 0) {
        throw new Error(
          "Claude Code shows no plan limits for this sign-in (as with an API key, Bedrock, Vertex or a setup token).",
        );
      }
      this.windows = windows;
      this.balances = balances;
      this.observedAt = this.deps.now();
      this.problem = null;
      this.failures = 0;
    } catch (error) {
      this.problem = (error as Error).message;
      this.failures += 1;
      console.warn(`[usage-clock] Claude plan limits: ${this.problem}`);
    }
  }
}

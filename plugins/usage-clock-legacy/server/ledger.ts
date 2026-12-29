import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  addUsage,
  EMPTY_USAGE,
  totalTokens,
  type AgentStatus,
  type AgentStatusInput,
  type ModelUsage,
  type Period,
  type Usage,
  type UsageReport,
} from "../contracts.shared";
import type { MonthSpend } from "./budget";
import { cacheClock } from "./cache-clock";
import { createClaudeLog, type ClaudeLogState, type ClaudeRequest } from "./claude-log";
import {
  createCodexLog,
  type CodexLimitsReading,
  type CodexLogState,
  type CodexRequest,
} from "./codex-log";
import { readConfig, type Config } from "./config";
import { claudeContext, codexContext } from "./context-window";
import { LogFile } from "./log-file";
import { costOf, normalizeModel, type Request } from "./pricing";

// Where the logs come from: Claude Code writes `<config>/projects/<project>/<session>.jsonl`, with
// subagents in `<session>/subagents/`; Codex writes `sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`,
// continues some threads in `rollout-<time>-<id>_<part>.jsonl` and compresses older logs to
// `.jsonl.zst`.

const DAYS = 30;
const MONTHS = 12;
// The oldest month shown can start a year before today.
const HISTORY_MS = 370 * 24 * 60 * 60_000;
// The app asks once a minute; a little less keeps its requests from just missing the next round.
const MINUTE_TTL_MS = 55_000;
// Listing folders is slow on Windows, where Defender looks on. A session that is not found, being
// new, is looked for sooner, but not forever: it may belong to another kind of agent.
const LISTING_TTL_MS = MINUTE_TTL_MS;
const SEARCH_EVERY_MS = 9_000;
const SEARCH_FOR_MS = 2 * 60_000;
const SEARCH_AGAIN_MS = 60_000;

/** Logs written less than `hotMs` ago are checked every time, others every `coldMs`. */
interface CheckRule {
  hotMs: number;
  coldMs: number;
}
/** All logs, for totals and Codex limits. */
const SCAN: CheckRule = { hotMs: 24 * 60 * 60_000, coldMs: 10 * 60_000 };
/** The logs of one session's subagents. */
const SUBAGENTS: CheckRule = { hotMs: 2 * 60_000, coldMs: MINUTE_TTL_MS };

const isDue = ({ seen, changedAt }: LogFile<unknown>, now: number, rule: CheckRule): boolean =>
  !seen || now - changedAt < rule.hotMs || now - seen.at >= rule.coldMs;

// The host gives up on a request after 30 seconds.
const PATIENCE_MS = 8_000;
// Limits should not wait for a long first scan; the app asks again.
const SPEND_PATIENCE_MS = 2_000;
const SPEND_TTL_MS = MINUTE_TTL_MS;
// Several views can ask at the same time.
const CODEX_LIMITS_TTL_MS = 9_000;

type Agent = ModelUsage["agent"];

export interface LogRoots {
  claude: string[];
  codex: string[];
}

export function defaultRoots(env = process.env, home = os.homedir()): LogRoots {
  const configured = (env.CLAUDE_CONFIG_DIR ?? "")
    .split(",")
    .map((dir) => dir.trim())
    .filter(Boolean);
  const claude = configured.length
    ? configured
    : [path.join(home, ".claude"), path.join(home, ".config", "claude")];
  const codex = env.CODEX_HOME || path.join(home, ".codex");
  return {
    claude: claude.map((dir) => path.join(dir, "projects")),
    codex: [path.join(codex, "sessions"), path.join(codex, "archived_sessions")],
  };
}

/** Every log below `root`. A missing folder is empty: not everyone uses both agents. */
async function listLogs(root: string, isLog: (name: string) => boolean): Promise<string[]> {
  const entries = await fs
    .readdir(root, { withFileTypes: true, recursive: true })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
  return entries
    .filter((entry) => entry.isFile() && isLog(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

/** `<project>/<session>.jsonl` and everything in `<project>/<session>/` belong to the session. */
export function claudeSessionOf(root: string, file: string): { id: string; main: boolean } {
  const [, session = "", ...rest] = path.relative(root, file).split(path.sep);
  return { id: session.replace(/\.jsonl$/, ""), main: rest.length === 0 };
}

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const CODEX_LOG = new RegExp(`^rollout-.*?(${UUID})(?:_${UUID})?\\.jsonl(?:\\.zst)?$`, "i");

interface ClaudeSession {
  main: LogFile<ClaudeLogState> | null;
  others: LogFile<ClaudeLogState>[];
}

class UsageSums {
  private readonly byModel = new Map<string, ModelUsage>();
  private readonly config: Config;

  constructor(config: Config) {
    this.config = config;
  }

  add(agent: Agent, request: Request): void {
    const model = normalizeModel(request.model);
    const cost = costOf(request, this.config);
    const key = `${agent}/${model}`;
    const known = this.byModel.get(key);
    const usage: Usage = {
      input: request.input,
      output: request.output,
      cacheWrite: request.cacheWrite,
      cacheRead: request.cacheRead,
      cost: cost ?? 0,
    };
    this.byModel.set(key, {
      agent,
      model,
      usage: known ? addUsage(known.usage, usage) : usage,
      priced: cost !== null && (known?.priced ?? true),
    });
  }

  get models(): ModelUsage[] {
    return [...this.byModel.values()].sort(
      (a, b) => b.usage.cost - a.usage.cost || totalTokens(b.usage) - totalTokens(a.usage),
    );
  }

  get usage(): Usage {
    return [...this.byModel.values()].reduce((sum, { usage }) => addUsage(sum, usage), EMPTY_USAGE);
  }
}

const pad = (value: number) => `${value}`.padStart(2, "0");
const monthKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
const dayKey = (date: Date) => `${monthKey(date)}-${pad(date.getDate())}`;

/** Each Claude reply once, though resumed and forked sessions repeat earlier ones. */
function uniqueReplies(logs: Iterable<LogFile<ClaudeLogState>>): Iterable<ClaudeRequest> {
  const replies = new Map<string, ClaudeRequest>();
  for (const { state } of logs) {
    for (const [key, request] of state.requests) {
      const known = replies.get(key);
      if (!known || request.output > known.output) replies.set(key, request);
    }
  }
  return replies.values();
}

interface Sums {
  usage: Usage;
  models: ModelUsage[];
}

export class Ledger {
  private claude = new Map<string, LogFile<ClaudeLogState>>();
  /** By file name, without the extension. */
  private codex = new Map<string, LogFile<CodexLogState>>();
  private threads = new Map<string, LogFile<CodexLogState>[]>();
  private sessions = new Map<string, ClaudeSession>();
  private listedAt = 0;
  private listing: Promise<void> | null = null;
  private scan: Promise<void> | null = null;
  private refreshedAt = 0;
  private progress = { done: 0, total: 0 };
  private unreadable = new Set<string>();
  private error: string | null = null;
  /** Goes up whenever a log, or the list of them, changed; totals are only added up again then. */
  private revision = 0;
  private spend: {
    at: number;
    month: string;
    revision: number;
    config: Config;
    byAgent: Record<Agent, MonthSpend>;
  } | null = null;
  private totals: { day: string; revision: number; config: Config; report: UsageReport } | null =
    null;
  private sessionSums = new Map<string, { key: string; config: Config; sums: Sums }>();
  private codexReading: { at: number; reading: CodexLimitsReading | null } | null = null;
  /** Sessions without a log: since when they are looked for, and when they were last asked for. */
  private searches = new Map<string, { since: number; askedAt: number }>();

  private readonly roots: () => LogRoots;
  private readonly now: () => number;

  constructor(roots: () => LogRoots = defaultRoots, now: () => number = Date.now) {
    this.roots = roots;
    this.now = now;
  }

  private list(force = false): Promise<void> {
    if (!force && this.listedAt > 0 && this.now() - this.listedAt < LISTING_TTL_MS) {
      return Promise.resolve();
    }
    this.listing ??= this.readFolders().finally(() => {
      this.listing = null;
    });
    return this.listing;
  }

  private async readFolders(): Promise<void> {
    const roots = this.roots();
    const before = new Set<unknown>([...this.claude.values(), ...this.codex.values()]);
    const claude = new Map<string, LogFile<ClaudeLogState>>();
    const sessions = new Map<string, ClaudeSession>();
    for (const root of roots.claude) {
      for (const file of await listLogs(root, (name) => name.endsWith(".jsonl"))) {
        const log = this.claude.get(file) ?? new LogFile(file, createClaudeLog);
        claude.set(file, log);
        const { id, main } = claudeSessionOf(root, file);
        const session = sessions.get(id) ?? { main: null, others: [] };
        if (main) session.main = log;
        else session.others.push(log);
        sessions.set(id, session);
      }
    }
    const codex = new Map<string, LogFile<CodexLogState>>();
    for (const root of roots.codex) {
      for (const file of await listLogs(root, (name) => CODEX_LOG.test(name))) {
        const name = path.basename(file).replace(/\.jsonl(?:\.zst)?$/i, "");
        // While Codex compresses a log, both forms can exist; the plain one is complete.
        if (codex.has(name) && file.endsWith(".zst")) continue;
        const known = this.codex.get(name);
        codex.set(name, known?.file === file ? known : new LogFile(file, createCodexLog));
      }
    }
    const threads = new Map<string, LogFile<CodexLogState>[]>();
    for (const log of codex.values()) {
      const id = CODEX_LOG.exec(path.basename(log.file))?.[1]?.toLowerCase() ?? "";
      threads.set(id, [...(threads.get(id) ?? []), log]);
    }
    this.claude = claude;
    this.sessions = sessions;
    this.codex = codex;
    this.threads = threads;
    const after = [...claude.values(), ...codex.values()];
    if (after.length !== before.size || after.some((log) => !before.has(log))) this.revision += 1;
    for (const id of this.sessionSums.keys()) {
      if (!sessions.has(id) && !threads.has(id)) this.sessionSums.delete(id);
    }
    this.listedAt = this.now();
  }

  private async update(log: LogFile<unknown>): Promise<void> {
    try {
      const isNew = await log.update(this.now());
      if (this.unreadable.delete(log.file) || isNew) this.revision += 1;
    } catch (error) {
      // Deleted meanwhile, or locked by another process; the next update tries again.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      if (!this.unreadable.has(log.file)) {
        console.warn(`[usage-clock] Could not read ${log.file}: ${(error as Error).message}`);
      }
      // Part of it may have been read.
      this.revision += 1;
      this.unreadable.add(log.file);
    }
  }

  private look(log: LogFile<unknown>, now: number): Promise<boolean> {
    return log.look(now).then(
      () => true,
      () => false,
    );
  }

  /** Reads what is new in the logs that need a check. */
  private refresh(): Promise<void> {
    this.scan ??= (async () => {
      try {
        await this.list();
        const now = this.now();
        const logs: LogFile<unknown>[] = [];
        for (const log of [...this.claude.values(), ...this.codex.values()]) {
          const due = isDue(log, now, SCAN);
          // Deleted meanwhile, or locked; the next list or check tells.
          if (due && !(await this.look(log, now))) continue;
          if (!log.isBehind || log.changedAt < now - HISTORY_MS) continue;
          // An old log that cannot be read is not tried every time.
          if (due || !this.unreadable.has(log.file)) logs.push(log);
        }
        logs.sort((a, b) => b.changedAt - a.changedAt);
        this.progress = { done: 0, total: logs.length };
        for (const log of logs) {
          await this.update(log);
          this.progress.done += 1;
        }
        this.error = null;
        this.refreshedAt = this.now();
      } catch (error) {
        this.error = (error as Error).message;
        console.error(`[usage-clock] ${this.error}`);
      }
    })().finally(() => {
      this.scan = null;
    });
    return this.scan;
  }

  private parentsOf(log: LogFile<CodexLogState>): LogFile<CodexLogState>[] {
    const { parentId } = log.state;
    const parents = parentId ? (this.threads.get(parentId.toLowerCase()) ?? []) : [];
    return parents.filter((parent) => parent !== log);
  }

  /** Codex requests in a log, without those copied from the thread it was forked from. */
  private codexRequests(log: LogFile<CodexLogState>): CodexRequest[] {
    const { requests } = log.state;
    const parents = this.parentsOf(log);
    if (parents.length === 0) return requests;
    const copied = new Set(
      parents.flatMap((parent) => parent.state.requests.map((request) => request.key)),
    );
    return requests.filter(({ key }) => key === "" || !copied.has(key));
  }

  /** Whether all logs were read within the time given; reading goes on either way. */
  private async refreshWithin(patienceMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finished = await Promise.race([
      this.refresh().then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), patienceMs);
      }),
    ]);
    clearTimeout(timer);
    return finished;
  }

  /** What an agent cost since the first of the month; null until all logs were read once. */
  async monthSpend(agent: Agent, patienceMs = SPEND_PATIENCE_MS): Promise<MonthSpend | null> {
    const today = new Date(this.now());
    const month = monthKey(today);
    const known = this.spend?.month === month ? this.spend : null;
    let at = known?.at ?? 0;
    const now = this.now();
    if (!known || now - at >= SPEND_TTL_MS) {
      if (!this.scan && this.refreshedAt > at && now - this.refreshedAt < SPEND_TTL_MS) {
        // A background scan already finished recently; reuse it instead of starting another.
        at = this.refreshedAt;
      } else if (await this.refreshWithin(patienceMs)) {
        if (this.error) throw new Error(this.error);
        at = this.now();
      } else if (this.refreshedAt > at) {
        // The new scan is still running, but an earlier background scan completed since `known`.
        at = this.refreshedAt;
      } else {
        return known?.byAgent[agent] ?? null;
      }
    }
    const config = readConfig();
    const { spend, revision } = this;
    const isSame = spend?.month === month && spend.config === config;
    // Within the minute only changed options count, not every new reply.
    if (spend && isSame && (spend.revision === revision || spend.at === at)) {
      spend.at = at;
      return spend.byAgent[agent];
    }
    const start = new Date(today.getFullYear(), today.getMonth(), 1).getTime();
    const end = new Date(today.getFullYear(), today.getMonth() + 1, 1).getTime();
    const sums = { claude: new UsageSums(config), codex: new UsageSums(config) };
    const add = (from: Agent, request: Request & { at: number }) => {
      if (request.at >= start && request.at < end) sums[from].add(from, request);
    };
    for (const request of uniqueReplies(this.claude.values())) add("claude", request);
    for (const log of this.codex.values()) {
      for (const request of this.codexRequests(log)) add("codex", request);
    }
    const skippedFor = (logs: Iterable<LogFile<unknown>>) => {
      let count = 0;
      for (const log of logs) if (this.unreadable.has(log.file)) count += 1;
      return count;
    };
    const total = ({ usage, models }: UsageSums, skippedFiles: number): MonthSpend => ({
      usd: usage.cost,
      unpriced: models.filter(({ priced }) => !priced).map(({ model }) => model),
      skippedFiles,
    });
    const byAgent = {
      claude: total(sums.claude, skippedFor(this.claude.values())),
      codex: total(sums.codex, skippedFor(this.codex.values())),
    };
    this.spend = { at, month, revision, config, byAgent };
    return byAgent[agent];
  }

  async report(patienceMs = PATIENCE_MS): Promise<UsageReport> {
    const finished = await this.refreshWithin(patienceMs);
    const config = readConfig();
    const { totals, revision } = this;
    const day = dayKey(new Date(this.now()));
    const isSame =
      totals?.day === day && totals.revision === revision && totals.config === config;
    if (finished && totals && isSame) {
      return { ...totals.report, generatedAt: this.now(), error: this.error };
    }
    const days = new Map<string, UsageSums>();
    const months = new Map<string, UsageSums>();
    const today = new Date(this.now());
    for (let back = DAYS - 1; back >= 0; back -= 1) {
      const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - back);
      days.set(dayKey(date), new UsageSums(config));
    }
    for (let back = MONTHS - 1; back >= 0; back -= 1) {
      const date = new Date(today.getFullYear(), today.getMonth() - back, 1);
      months.set(monthKey(date), new UsageSums(config));
    }
    const add = (agent: Agent, request: Request & { at: number }) => {
      const date = new Date(request.at);
      days.get(dayKey(date))?.add(agent, request);
      months.get(monthKey(date))?.add(agent, request);
    };
    for (const request of uniqueReplies(this.claude.values())) add("claude", request);
    for (const log of this.codex.values()) {
      for (const request of this.codexRequests(log)) add("codex", request);
    }
    const periods = (sums: Map<string, UsageSums>): Period[] =>
      [...sums].map(([period, { usage, models }]) => ({ period, usage, models }));
    const monthly = periods(months);
    const unpriced = monthly.flatMap(({ models }) =>
      models.filter(({ priced }) => !priced).map(({ model }) => model),
    );
    const report: UsageReport = {
      scanning: finished ? null : { ...this.progress },
      generatedAt: this.now(),
      daily: periods(days),
      monthly,
      unpriced: [...new Set(unpriced)],
      skippedFiles: this.unreadable.size,
      error: this.error,
    };
    if (finished) this.totals = { day, revision, config, report };
    return report;
  }

  /** What `requests` add up to, worked out again only when one of the logs behind them changed. */
  private sumsOf(
    agent: Agent,
    id: string,
    logs: LogFile<unknown>[],
    config: Config,
    requests: () => Iterable<Request>,
  ): Sums {
    const key = logs.map(({ file, version }) => `${version}:${file}`).join("|");
    const known = this.sessionSums.get(id);
    if (known?.key === key && known.config === config) return known.sums;
    const added = new UsageSums(config);
    for (const request of requests()) added.add(agent, request);
    const sums = { usage: added.usage, models: added.models };
    this.sessionSums.set(id, { key, config, sums });
    return sums;
  }

  /** Subagents start all the time, so their folder is looked at between two full listings. */
  private async findSubagents(session: ClaudeSession): Promise<void> {
    if (!session.main) return;
    const folder = path.join(session.main.file.replace(/\.jsonl$/, ""), "subagents");
    const files = await listLogs(folder, (name) => name.endsWith(".jsonl")).catch(() => []);
    for (const file of files) {
      if (this.claude.has(file)) continue;
      const log = new LogFile(file, createClaudeLog);
      this.claude.set(file, log);
      session.others.push(log);
      this.revision += 1;
    }
  }

  private async claudeStatus(
    id: string,
    session: ClaudeSession,
    model: string | null,
    config: Config,
  ): Promise<Omit<AgentStatus, "agentId">> {
    if (session.main) await this.update(session.main);
    await this.findSubagents(session);
    const now = this.now();
    for (const log of session.others) {
      if (log.isBehind || isDue(log, now, SUBAGENTS)) await this.update(log);
    }
    const logs = [...(session.main ? [session.main] : []), ...session.others];
    return {
      source: "claude",
      ...this.sumsOf("claude", id, logs, config, () => uniqueReplies(logs)),
      clock: session.main ? cacheClock(session.main.state, model, this.now(), config) : null,
      context: session.main ? claudeContext(session.main.state, model, config) : null,
    };
  }

  private async codexStatus(
    id: string,
    logs: LogFile<CodexLogState>[],
    model: string | null,
    config: Config,
  ): Promise<Omit<AgentStatus, "agentId">> {
    const now = this.now();
    const parents = new Set<LogFile<CodexLogState>>();
    for (const log of logs) {
      await this.update(log);
      for (const parent of this.parentsOf(log)) parents.add(parent);
    }
    // Only their beginning matters here, which was copied into this thread.
    for (const parent of parents) {
      if (parent.isBehind || isDue(parent, now, SUBAGENTS)) await this.update(parent);
    }
    const sums = this.sumsOf("codex", id, [...logs, ...parents], config, () =>
      logs.flatMap((log) => this.codexRequests(log)),
    );
    const states = logs.map(({ state }) => state);
    const context = codexContext(states, model, config);
    return { source: "codex", ...sums, clock: null, context };
  }

  private pruneSearches(now: number): void {
    for (const [id, entry] of this.searches) {
      if (now - entry.askedAt > SEARCH_AGAIN_MS) this.searches.delete(id);
    }
  }

  /** Whether a session without a log is new enough to list the folders for it. */
  private isWorthSearching(sessionId: string): boolean {
    const now = this.now();
    if (this.searches.size > 0) this.pruneSearches(now);
    if (this.sessions.has(sessionId) || this.threads.has(sessionId.toLowerCase())) {
      this.searches.delete(sessionId);
      return false;
    }
    let search = this.searches.get(sessionId);
    // The app asks often about a running session only, so after a pause it has just been started.
    if (!search) search = { since: now, askedAt: now };
    this.searches.set(sessionId, { ...search, askedAt: now });
    return now - search.since < SEARCH_FOR_MS && now - this.listedAt >= SEARCH_EVERY_MS;
  }

  /** Reads only the logs of the sessions asked about, so clocks never wait for a full scan. */
  async agents(agents: AgentStatusInput["agents"]): Promise<AgentStatus[]> {
    await this.list();
    const missing = agents.filter(
      ({ sessionId }) => sessionId !== null && this.isWorthSearching(sessionId),
    );
    if (missing.length > 0) await this.list(true);
    const config = readConfig();
    const statuses: AgentStatus[] = [];
    for (const { agentId, sessionId, model } of agents) {
      const threadId = sessionId?.toLowerCase() ?? "";
      const claude = sessionId ? this.sessions.get(sessionId) : undefined;
      const codex = this.threads.get(threadId);
      let status: Omit<AgentStatus, "agentId"> = {
        source: null,
        usage: null,
        models: [],
        clock: null,
        context: null,
      };
      if (sessionId && claude) status = await this.claudeStatus(sessionId, claude, model, config);
      else if (codex) status = await this.codexStatus(threadId, codex, model, config);
      statuses.push({ agentId, ...status });
    }
    return statuses;
  }

  /** The newest plan limits in the Codex logs written last. */
  async codexLimits(): Promise<CodexLimitsReading | null> {
    const known = this.codexReading;
    if (known && this.now() - known.at < CODEX_LIMITS_TTL_MS) return known.reading;
    await this.list();
    const now = this.now();
    const recent: LogFile<CodexLogState>[] = [];
    for (const log of this.codex.values()) {
      if (!isDue(log, now, SCAN) || (await this.look(log, now))) recent.push(log);
    }
    recent.sort((a, b) => b.changedAt - a.changedAt);
    let best: CodexLimitsReading | null = null;
    // A few files at least: mtimes can be stale while Codex holds a log open.
    for (const [index, log] of recent.slice(0, 20).entries()) {
      if (index >= 3 && best && log.changedAt + 60_000 < best.observedAt) break;
      if (log.isBehind) await this.update(log);
      const reading: CodexLimitsReading | null = log.state.limits;
      if (reading && (!best || reading.observedAt > best.observedAt)) best = reading;
    }
    this.codexReading = { at: now, reading: best };
    return best;
  }
}

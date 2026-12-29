// Answers the panel. Nothing here runs by itself: without a question from an open panel, no file is
// looked at and no timer is set.
import { createHash } from "node:crypto";
import type { EditsInput, EditsReport, EditsResult } from "../../edits.shared";
import { Chat, type FetchChat } from "./chat";
import { createClaudeJournal } from "./claude";
import { createCodexJournal, type CodexJournal } from "./codex";
import { report, type Journal } from "./journal";
import {
  CodexLogs,
  defaultRoots,
  findClaudeLog,
  isCodexId,
  listSubagentLogs,
  type LogRoots,
} from "./locate";
import { LogFile } from "./log-file";

/** Sessions kept in memory, as counts only, so that opening them again is quick. */
const MAX_SESSIONS = 6;
/** A session without a log is looked for again after this long. */
const SEARCH_AGAIN_MS = 30_000;
/** Logs of subagents that ended are checked less often. */
const QUIET_MS = 2 * 60_000;
const CHECK_QUIET_EVERY_MS = 60_000;
/** Avoid re-scanning Claude's subagents folder every 5s when the main log did not grow. */
const SUBAGENTS_LIST_EVERY_MS = 30_000;

interface Logs {
  main: Journal[];
  others: Journal[];
  /** Changes whenever one of the logs does. */
  version: string;
}

interface Session {
  key: string;
  source: EditsReport["source"] | null;
  claudeLog: string | null;
  subagentFiles: string[];
  subagentsListedAt: number;
  files: Map<string, LogFile<Journal | CodexJournal>>;
  chat: Chat;
  searchedAt: number;
  queue: Promise<unknown>;
  last: { version: string; report: EditsReport } | null;
}

const isGone = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export class EditsReader {
  private readonly sessions = new Map<string, Session>();
  private readonly codex: CodexLogs;
  private readonly roots: () => LogRoots;
  private readonly now: () => number;
  /** Versions of an earlier run of the plugin mean nothing to this one. */
  private readonly run: string;

  constructor(roots: () => LogRoots = defaultRoots, now: () => number = Date.now) {
    this.roots = roots;
    this.now = now;
    this.run = now().toString(36);
    this.codex = new CodexLogs(() => this.roots().codex, now);
  }

  read(input: EditsInput, fetchChat: FetchChat): Promise<EditsResult> {
    const session = this.session(input);
    // Two panels can show the same agent; the second then finds everything read.
    const answer = session.queue.then(() => this.answer(session, input, fetchChat));
    session.queue = answer.catch(() => {});
    return answer;
  }

  private session({ agentId, sessionId }: EditsInput): Session {
    const key = `${agentId}/${sessionId ?? ""}`;
    const session = this.sessions.get(key) ?? {
      key,
      source: null,
      claudeLog: null,
      subagentFiles: [],
      subagentsListedAt: -Infinity,
      files: new Map(),
      chat: new Chat(),
      searchedAt: -Infinity,
      queue: Promise.resolve(),
      last: null,
    };
    // The one used longest ago comes first.
    this.sessions.delete(key);
    this.sessions.set(key, session);
    for (const old of this.sessions.keys()) {
      if (this.sessions.size <= MAX_SESSIONS) break;
      this.sessions.delete(old);
    }
    return session;
  }

  private async answer(
    session: Session,
    input: EditsInput,
    fetchChat: FetchChat,
  ): Promise<EditsResult> {
    let logs = await this.readLogs(session, input);
    if (!logs) {
      await session.chat.update(fetchChat);
      logs = { main: [session.chat.journal], others: [], version: `${session.chat.version}` };
    }
    const source = session.source ?? "chat";
    const version = [this.run, source, input.turns, logs.version].join(" ");
    if (version === input.known) return { status: "unchanged" };
    if (session.last?.version !== version) {
      const { main, others } = logs;
      session.last = {
        version,
        report: { status: "ok", version, source, ...report(main, others, input) },
      };
    }
    return session.last.report;
  }

  private async readLogs(session: Session, input: EditsInput): Promise<Logs | null> {
    const { sessionId } = input;
    if (!sessionId) return null;
    if (!session.source) {
      if (this.now() - session.searchedAt < SEARCH_AGAIN_MS) return null;
      session.searchedAt = this.now();
      await this.findSource(session, sessionId, input);
      if (!session.source) return null;
    }
    try {
      return await (session.source === "claude"
        ? this.readClaude(session)
        : this.readCodex(session, sessionId));
    } catch (error) {
      if (!isGone(error)) throw error;
      // Moved or deleted. The next question looks for it again, and the chat answers this one.
      session.source = null;
      session.claudeLog = null;
      session.subagentFiles = [];
      session.subagentsListedAt = -Infinity;
      session.searchedAt = -Infinity;
      session.files.clear();
      this.codex.forget();
      return null;
    }
  }

  private async findSource(session: Session, id: string, input: EditsInput): Promise<void> {
    const inCodex = async () => {
      if (!isCodexId(id) || (await this.codex.find(id)).length === 0) return false;
      session.source = "codex";
      return true;
    };
    // Custom providers can run either under any name.
    const codexFirst = /codex/i.test(input.provider);
    if (codexFirst && (await inCodex())) return;
    session.claudeLog = await findClaudeLog(this.roots().claude, id, input.cwd);
    if (session.claudeLog) session.source = "claude";
    else if (!codexFirst) await inCodex();
  }

  private log<State extends Journal>(
    session: Session,
    file: string,
    create: ConstructorParameters<typeof LogFile<State>>[1],
    allowedRoots: readonly string[],
  ): LogFile<State> {
    const log =
      (session.files.get(file) as LogFile<State> | undefined) ??
      new LogFile(file, create, { allowedRoots });
    session.files.set(file, log);
    return log;
  }

  private async updateSubagent(session: Session, log: LogFile<unknown>): Promise<boolean> {
    const now = this.now();
    const isQuiet = log.seen !== null && !log.isBehind && now - log.changedAt > QUIET_MS;
    if (isQuiet && now - (log.seen?.at ?? 0) < CHECK_QUIET_EVERY_MS) return true;
    try {
      await log.update(now);
      return true;
    } catch (error) {
      if (!isGone(error)) throw error;
      session.files.delete(log.file);
      return false;
    }
  }

  private async readClaude(session: Session): Promise<Logs> {
    const file = session.claudeLog!;
    const claudeRoots = this.roots().claude;
    const main = this.log(session, file, createClaudeJournal, claudeRoots);
    const now = this.now();
    const grew = await main.update(now);
    if (grew || now - session.subagentsListedAt >= SUBAGENTS_LIST_EVERY_MS) {
      session.subagentFiles = await listSubagentLogs(file);
      session.subagentsListedAt = now;
    }
    const others: LogFile<Journal>[] = [];
    const activeFiles: string[] = [];
    for (const name of session.subagentFiles) {
      const log = this.log(session, name, createClaudeJournal, claudeRoots);
      if (await this.updateSubagent(session, log)) {
        activeFiles.push(name);
        others.push(log);
      }
    }
    session.subagentFiles = activeFiles;
    return logsOf([main], others);
  }

  private async readCodex(session: Session, threadId: string): Promise<Logs> {
    const codexRoots = this.roots().codex;
    const main: LogFile<CodexJournal>[] = [];
    for (const file of await this.codex.find(threadId)) {
      const log = this.log(session, file, createCodexJournal, codexRoots);
      await log.update(this.now());
      main.push(log);
    }
    if (main.length === 0) throw Object.assign(new Error("The log is gone"), { code: "ENOENT" });
    const others: LogFile<CodexJournal>[] = [];
    const seen = new Set([threadId.toLowerCase()]);
    const parents = [...main];
    for (let log = parents.shift(); log; log = parents.shift()) {
      for (const child of log.state.children) {
        const id = child.toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        for (const file of await this.codex.find(id)) {
          const childLog = this.log(session, file, createCodexJournal, codexRoots);
          if (await this.updateSubagent(session, childLog)) {
            others.push(childLog);
            parents.push(childLog);
          }
        }
      }
    }
    return logsOf(main, others);
  }
}

function logsOf(main: LogFile<Journal>[], others: LogFile<Journal>[]): Logs {
  // Hash the actual turn & edit content so rewrites or in-place Codex estimate replacements never
  // collide, while keeping `version` short regardless of subagent count and stable across non-edit rows.
  const digest = createHash("sha256");
  for (const { file, state } of [...main, ...others]) {
    digest.update(file);
    digest.update("\0");
    for (const { id, at, title } of state.turns) {
      digest.update(`T:${id}:${at ?? ""}:${title}\n`);
    }
    for (const { id, at, turnId, path, movedFrom, kind, added, removed, approximate } of state.edits) {
      digest.update(
        `E:${id}:${at ?? ""}:${turnId ?? ""}:${path}:${movedFrom ?? ""}:${kind}:${added}:${removed}:${approximate ? 1 : 0}\n`,
      );
    }
  }
  return {
    main: main.map(({ state }) => state),
    others: others.map(({ state }) => state),
    version: digest.digest("base64url").slice(0, 22),
  };
}

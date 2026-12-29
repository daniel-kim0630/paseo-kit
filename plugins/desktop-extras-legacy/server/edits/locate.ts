// Finds the log of a session. Claude Code writes `<config>/projects/<project>/<session>.jsonl` and
// its subagents' logs to `<session>/subagents/`. Codex writes `sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`,
// continues some threads in `rollout-<time>-<id>_<part>.jsonl` and compresses older logs.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspectSafeLogFile } from "./log-file";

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

/** True only for a real, non-symlink file with no symlink/junction ancestor below `root`. */
async function isSafeLogFile(file: string, root: string): Promise<boolean> {
  try {
    await inspectSafeLogFile(file, [root]);
    return true;
  } catch {
    return false;
  }
}

async function isRealDirectory(dir: string): Promise<boolean> {
  try {
    const stats = await fs.lstat(dir);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
}

export async function findClaudeLog(
  roots: string[],
  sessionId: string,
  cwd: string,
): Promise<string | null> {
  // It becomes part of a path.
  if (!/^[\w-]+$/.test(sessionId)) return null;
  const name = `${sessionId}.jsonl`;
  for (const root of roots) {
    const projectDir = path.join(root, cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    const usual = path.join(projectDir, name);
    if ((await isRealDirectory(projectDir)) && (await isSafeLogFile(usual, root))) return usual;
  }
  // Claude Code shortens long names, and a session can move to another folder.
  for (const root of roots) {
    const projects = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const project of projects) {
      if (!project.isDirectory() || project.isSymbolicLink()) continue;
      const projectDir = path.join(root, project.name);
      const file = path.join(projectDir, name);
      if ((await isRealDirectory(projectDir)) && (await isSafeLogFile(file, root))) return file;
    }
  }
  return null;
}

export async function listSubagentLogs(claudeLog: string): Promise<string[]> {
  const sessionDir = claudeLog.replace(/\.jsonl$/, "");
  const folder = path.join(sessionDir, "subagents");
  if (!(await isRealDirectory(sessionDir)) || !(await isRealDirectory(folder))) return [];
  const entries = await fs
    .readdir(folder, { withFileTypes: true, recursive: true })
    .catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".jsonl")) continue;
    const candidate = path.join(entry.parentPath, entry.name);
    if (await isSafeLogFile(candidate, folder)) files.push(candidate);
  }
  return files.sort();
}

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const CODEX_LOG = new RegExp(`^rollout-.*?(${UUID})(?:_${UUID})?\\.jsonl(?:\\.zst)?$`, "i");
export const isCodexId = (id: string) => new RegExp(`^${UUID}$`, "i").test(id);

const NEW_LOGS_EVERY_MS = 10_000;
const DAY_MS = 24 * 60 * 60_000;

/** The Codex logs by thread. All folders are listed once; after that, only where new logs appear. */
export class CodexLogs {
  private threads: Map<string, Map<string, string>> | null = null;
  private listedAt = 0;
  private listing: Promise<void> | null = null;
  private readonly roots: () => string[];
  private readonly now: () => number;

  constructor(roots: () => string[], now: () => number) {
    this.roots = roots;
    this.now = now;
  }

  /** In the order they were written. */
  async find(threadId: string): Promise<string[]> {
    if (!this.threads || this.now() - this.listedAt >= NEW_LOGS_EVERY_MS) {
      this.listing ??= this.list().finally(() => {
        this.listing = null;
      });
      await this.listing;
    }
    const files = this.threads?.get(threadId.toLowerCase());
    if (!files) return [];
    return [...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, file]) => file);
  }

  /** A log is gone, so the others may have moved too. */
  forget(): void {
    this.threads = null;
  }

  private async list(): Promise<void> {
    const now = this.now();
    const isFirst = this.threads === null;
    const threads = this.threads ?? new Map<string, Map<string, string>>();
    const folders = isFirst
      ? this.roots().map((root) => ({ root, folder: root }))
      : this.roots().slice(0, 1).flatMap((root) =>
          [now - DAY_MS, now].map((time) => {
            const date = new Date(time);
            const parts = [date.getFullYear(), date.getMonth() + 1, date.getDate()];
            return {
              root,
              folder: path.join(root, ...parts.map((part) => `${part}`.padStart(2, "0"))),
            };
          }),
        );
    for (const { root, folder } of folders) {
      if (!(await isRealDirectory(folder))) continue;
      const entries = await fs
        .readdir(folder, { withFileTypes: true, recursive: isFirst })
        .catch(() => []);
      for (const entry of entries) {
        const id = CODEX_LOG.exec(entry.name)?.[1]?.toLowerCase();
        if (!id || !entry.isFile() || entry.isSymbolicLink()) continue;
        const candidate = path.join(entry.parentPath, entry.name);
        if (!(await isSafeLogFile(candidate, root))) continue;
        const name = entry.name.replace(/\.zst$/i, "");
        const files = threads.get(id) ?? new Map<string, string>();
        // While Codex compresses a log, both forms can exist; the plain one is complete.
        if (files.get(name)?.endsWith(".jsonl") && /\.zst$/i.test(entry.name)) continue;
        files.set(name, candidate);
        threads.set(id, files);
      }
    }
    this.threads = threads;
    this.listedAt = now;
  }
}

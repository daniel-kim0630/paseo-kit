import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CodexLimitsSettings, CodexLimitsState, CodexWindow } from "../shared/limits";

// Codex plan limits from Codex's own session logs. Codex records the limits the server sent with
// every model response, as `rate_limits` on `token_count` events, so the newest event holds the
// latest known numbers. Only local files are read: no subprocess, no network, no Codex token.

const FIRST_TAIL_BYTES = 256 * 1024;
// Single log lines can run to megabytes (tool output, images), so the tail grows up to this.
const MAX_TAIL_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 20;
// Windows can report a stale mtime while Codex holds a log open: always look at a few files, and
// allow some slack before ruling a file out by its mtime.
const MIN_FILES = 3;
const MTIME_SLACK_MS = 60_000;
const STAT_BATCH = 64;
const FRESH_MS = 15_000;

export function codexSessionsDir(): string {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
}

interface LoggedWindow {
  percent: number;
  minutes: number;
  /** Epoch milliseconds. */
  resetsAt: number | null;
}

export interface CodexReading {
  /** When Codex logged the event, epoch milliseconds. */
  observedAt: number;
  /** Shortest window first. */
  windows: LoggedWindow[];
}

type Json = Record<string, unknown>;

const asObject = (value: unknown): Json | null =>
  typeof value === "object" && value !== null ? (value as Json) : null;

const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function parseWindow(value: unknown, defaultMinutes: number): LoggedWindow | null {
  const raw = asObject(value);
  const percent = asNumber(raw?.used_percent);
  if (!raw || percent === null) return null;
  const resetsAt = asNumber(raw.resets_at);
  return {
    percent: Math.max(percent, 0),
    minutes: asNumber(raw.window_minutes) || defaultMinutes,
    resetsAt: resetsAt !== null && resetsAt > 0 ? resetsAt * 1000 : null,
  };
}

/** The limits on one log line, or null for any other line, malformed ones included. */
export function parseRateLimitsLine(line: string): CodexReading | null {
  // Most lines carry none; skip parsing them.
  if (!line.includes('"rate_limits"')) return null;
  let entry: Json | null;
  try {
    entry = asObject(JSON.parse(line));
  } catch {
    return null;
  }
  const payload = asObject(entry?.payload);
  if (entry?.type !== "event_msg" || payload?.type !== "token_count") return null;
  const limits = asObject(payload.rate_limits);
  const observedAt = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
  if (!limits || Number.isNaN(observedAt)) return null;
  // The slots do not fix the length: a plan with only a weekly limit logs it as `primary`.
  const windows = [parseWindow(limits.primary, 300), parseWindow(limits.secondary, 10_080)]
    .filter((window): window is LoggedWindow => window !== null)
    .sort((a, b) => a.minutes - b.minutes);
  if (windows.length === 0) return null;
  // Older logs have no limit_id; what they record is the general plan limit. Ignore model- or
  // feature-specific limits (limit_id !== "codex") so they are never shown as the overall plan.
  const id = limits.limit_id ?? "codex";
  if (id !== "codex") return null;
  return { observedAt, windows };
}

/** Among valid general-plan readings, the later observation wins. */
function better(a: CodexReading | null, b: CodexReading | null): CodexReading | null {
  if (!a || !b) return a ?? b;
  return b.observedAt > a.observedAt ? b : a;
}

/** The last general-plan limits in a log, read from its end; at most MAX_TAIL_BYTES are read. */
export async function readLatestInFile(file: string): Promise<CodexReading | null> {
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    // Bytes already read that belong to a line starting further up.
    let carry = Buffer.alloc(0);
    let end = size;
    let chunk = FIRST_TAIL_BYTES;
    const floor = Math.max(0, size - MAX_TAIL_BYTES);
    while (end > floor) {
      const start = Math.max(floor, end - chunk);
      const buffer = Buffer.alloc(end - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      // Truncated meanwhile: the next read sees the new file.
      if (bytesRead < buffer.length) return null;
      const data = Buffer.concat([buffer, carry]);
      // Up to the first newline, the text may be the end of a line cut by this chunk.
      const cut = start === 0 ? 0 : data.indexOf(0x0a) + 1;
      if (start > 0 && cut === 0) {
        carry = data;
      } else {
        const lines = data.subarray(cut).toString("utf8").split("\n");
        for (let index = lines.length - 1; index >= 0; index -= 1) {
          const reading = parseRateLimitsLine(lines[index] ?? "");
          if (reading) return reading;
        }
        carry = data.subarray(0, cut);
      }
      end = start;
      chunk *= 2;
    }
    return null;
  } finally {
    await handle.close();
  }
}

interface LogFile {
  file: string;
  size: number;
  mtimeMs: number;
}

/**
 * Every rollout log, newest write first. All of them, not only the latest day folders: a resumed
 * session keeps writing to the log in the folder of the day it started.
 */
async function listLogs(root: string): Promise<LogFile[]> {
  const files: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      const { code } = error as NodeJS.ErrnoException;
      // No Codex on this host, or a folder removed meanwhile.
      if (code === "ENOENT" || (code === "ENOTDIR" && depth > 0)) return [];
      throw error;
    });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // YYYY/MM/DD
        if (depth < 3) await walk(full, depth + 1);
      } else if (entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
        files.push(full);
      }
    }
  };
  await walk(root, 0);
  const logs: LogFile[] = [];
  for (let index = 0; index < files.length; index += STAT_BATCH) {
    const batch = files.slice(index, index + STAT_BATCH).map(async (file) => {
      const stat = await fs.stat(file).catch(() => null);
      if (stat) logs.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
    });
    await Promise.all(batch);
  }
  return logs.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** A window whose reset time has passed is empty again: its logged percent no longer holds. */
export function currentWindows(reading: CodexReading, now: number): CodexWindow[] {
  return reading.windows.map(({ percent, minutes, resetsAt }) => {
    // Without a reset time, a window is surely over once its whole length has gone by.
    const reset = now >= (resetsAt ?? reading.observedAt + minutes * 60_000);
    return {
      percent: reset ? 0 : percent,
      minutes,
      resetsAt: reset ? null : resetsAt,
      resetsText: null,
      reset,
    };
  });
}

export interface CodexLimitsReader {
  read(): Promise<CodexLimitsState>;
  configure(settings: CodexLimitsSettings): void;
}

/** Reads the logs only when a view asks, and re-reads only files that changed. */
export function createCodexLimitsReader(
  initial: CodexLimitsSettings,
  sessionsDir: () => string = codexSessionsDir,
): CodexLimitsReader {
  let settings = initial;
  let latest: CodexReading | null = null;
  let error: string | null = null;
  let scannedAt: number | null = null;
  let inflight: Promise<void> | null = null;
  let seen = new Map<string, LogFile & { reading: CodexReading | null }>();

  const findLatest = async (): Promise<CodexReading | null> => {
    const logs = await listLogs(sessionsDir());
    const next: typeof seen = new Map();
    let best: CodexReading | null = null;
    for (const [index, log] of logs.slice(0, MAX_FILES).entries()) {
      // The files left were last written before the best reading, so they cannot hold a later one.
      if (index >= MIN_FILES && best && log.mtimeMs + MTIME_SLACK_MS < best.observedAt) {
        break;
      }
      const known = seen.get(log.file);
      const unchanged = known?.size === log.size && known.mtimeMs === log.mtimeMs;
      let reading: CodexReading | null;
      if (unchanged) {
        reading = known.reading;
        next.set(log.file, known);
      } else {
        try {
          reading = await readLatestInFile(log.file);
          next.set(log.file, { ...log, reading });
        } catch {
          // One transiently unreadable/locked log should not hide others, and must not be cached
          // as null so the next scan retries even if its size and mtime stay unchanged.
          reading = null;
        }
      }
      best = better(best, reading);
    }
    seen = next;
    return best;
  };

  const scan = () => {
    inflight ??= (async () => {
      try {
        latest = await findLatest();
        error = null;
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
        console.warn(`[ccusage-stats] Codex plan limits: ${error}`);
      } finally {
        scannedAt = Date.now();
        inflight = null;
      }
    })();
    return inflight;
  };

  return {
    async read() {
      // Off: no file is touched.
      if (!settings.enabled) return { enabled: false, windows: [], observedAt: null, error: null };
      if (scannedAt === null || Date.now() - scannedAt >= FRESH_MS) await scan();
      return {
        enabled: true,
        windows: latest ? currentWindows(latest, Date.now()) : [],
        observedAt: latest?.observedAt ?? null,
        error,
      };
    },
    configure(next) {
      settings = next;
    },
  };
}

import { accessSync, constants, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

// Paseo 0.5 to 0.7 have no plugin settings, so the few options live in an optional JSON file.
const configSchema = z
  .object({
    /** Run `claude -p /usage` for the Claude plan limits. */
    claudeLimits: z.boolean().default(true),
    /** The claude executable, when it is neither on PATH nor in a usual install folder. */
    claudePath: z.string().default(""),
    minRefreshMinutes: z.number().finite().min(1).max(1440).default(5),
    /** Dollars per million tokens, for models this plugin has no or another price for. */
    prices: z
      .record(
        z.string(),
        z
          .object({
            input: z.number().finite(),
            output: z.number().finite(),
            cacheRead: z.number().finite(),
            /** Defaults to 1.25 times the input price. */
            cacheWrite: z.number().finite().optional(),
            /** Claude's 1-hour cache; defaults to twice the input price. */
            cacheWrite1h: z.number().finite().optional(),
          })
          .strict(),
      )
      .default({}),
    /** Context window sizes in tokens, by model name or for all of "claude" or "codex". */
    contextWindows: z.record(z.string(), z.number().finite().int().min(1000)).default({}),
    /** What may be spent per calendar month, for plans that do not tell what is left. */
    monthlyBudget: z
      .object({
        /** Dollars, compared with the month's logs at API list prices. */
        claude: z.number().finite().positive().optional(),
        codex: z.number().finite().positive().optional(),
        codexCredits: z.number().finite().positive().optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

export type Config = z.infer<typeof configSchema>;

export const DEFAULT_CONFIG: Config = configSchema.parse({});

export function configPath(): string {
  const home = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
  return path.join(home, "usage-clock.json");
}

export interface ConfigReadResult {
  config: Config;
  /** Non-null when usage-clock.json exists (or could not be accessed) and failed to load/validate. */
  error: string | null;
}

const FAIL_CLOSED_CONFIG: Config = { ...DEFAULT_CONFIG, claudeLimits: false };

let cached: {
  file: string;
  mtimeMs: number;
  ctimeMs: number;
  mode: number;
  size: number;
  result: ConfigReadResult;
} | null = null;

/**
 * Reads options, re-reading when the file changes. Missing file (ENOENT) uses defaults; any
 * permission, JSON, or schema error fails closed (`claudeLimits: false`) and returns the error
 * so a malformed config never silently triggers external CLI calls.
 */
export function readConfigState(file = configPath()): ConfigReadResult {
  let mtimeMs: number;
  let ctimeMs: number;
  let mode: number;
  let size: number;
  try {
    ({ mtimeMs, ctimeMs, mode, size } = statSync(file));
    // Verify readability even when mtime/size are unchanged (e.g. chmod 000 after caching).
    accessSync(file, constants.R_OK);
  } catch (error) {
    cached = null;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { config: DEFAULT_CONFIG, error: null };
    }
    const message = `Could not read ${file}: ${(error as Error).message}`;
    console.warn(`[usage-clock] ${message}`);
    return { config: FAIL_CLOSED_CONFIG, error: message };
  }
  if (
    cached &&
    cached.file === file &&
    cached.mtimeMs === mtimeMs &&
    cached.ctimeMs === ctimeMs &&
    cached.mode === mode &&
    cached.size === size
  ) {
    return cached.result;
  }
  let rawText: string;
  try {
    // Notepad may save a byte order mark.
    rawText = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    // Transient or permission read error: fail closed without caching so a fix is picked up.
    cached = null;
    const message = `Could not read ${file}: ${(error as Error).message}`;
    console.warn(`[usage-clock] ${message}`);
    return { config: FAIL_CLOSED_CONFIG, error: message };
  }
  try {
    const config = configSchema.parse(JSON.parse(rawText));
    const result: ConfigReadResult = { config, error: null };
    cached = { file, mtimeMs, ctimeMs, mode, size, result };
    return result;
  } catch (error) {
    const message = `Invalid ${file} (Claude limits paused until fixed): ${(error as Error).message}`;
    console.warn(`[usage-clock] ${message}`);
    const result: ConfigReadResult = { config: FAIL_CLOSED_CONFIG, error: message };
    cached = { file, mtimeMs, ctimeMs, mode, size, result };
    return result;
  }
}

export function readConfig(file = configPath()): Config {
  return readConfigState(file).config;
}

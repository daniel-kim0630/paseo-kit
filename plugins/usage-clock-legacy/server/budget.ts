import { limitTag, type Balance, type LimitWindow, type ProviderLimits } from "../contracts.shared";
import type { Config } from "./config";

type Agent = "claude" | "codex";

/** Codex's rate card: 200 credits for what the API sells at $8. */
const USD_PER_CREDIT = 0.04;

export interface MonthSpend {
  /** US dollars at API list prices, since the first of the month. */
  usd: number;
  /** Models used this month without a known price; `usd` leaves them out. */
  unpriced: string[];
  /** Log files that could not be read, so `usd` may be understated. */
  skippedFiles?: number;
}

export type ReadMonthSpend = (agent: Agent) => Promise<MonthSpend | null>;

const NON_MONTHLY_PERIOD =
  /\b(?:week|weekly|day|daily|today|hour|hourly|session|\d+-(?:hour|day))\b/i;

/** True for monthly or account-wide balances (e.g. Codex "Credits"), false for daily/weekly or single-model ones. */
function coversMonth(balance: Balance): boolean {
  const { label } = balance;
  if (NON_MONTHLY_PERIOD.test(label)) return false;
  const scope = /\(([^)]*)\)/.exec(label)?.[1]?.trim();
  if (scope && !/^(?:all models|utc|gmt)$/i.test(scope)) return false;
  return true;
}

/**
 * Fills in what the plan itself does not tell from `monthlyBudget` in usage-clock.json. The plan's
 * own numbers always win. Spend is only read when a budget needs it; null means the logs are still
 * being read for the first time, when a balance would look too high.
 */
export async function withBudget(
  agent: Agent,
  limits: ProviderLimits,
  { monthlyBudget }: Config,
  readSpend: ReadMonthSpend,
  now: number,
): Promise<ProviderLimits> {
  const isKnown = (unit: Balance["unit"]) =>
    limits.balances.some(
      (balance) => balance.unit === unit && balance.remaining !== null && coversMonth(balance),
    );
  const usd = isKnown("$") ? undefined : monthlyBudget[agent];
  const credits = agent === "codex" && !isKnown("credits") ? monthlyBudget.codexCredits : undefined;
  if (usd === undefined && credits === undefined) return limits;

  // A plan may tell this month's spend but no limit. Never substitute a daily/weekly spend.
  const reported = limits.balances.find(
    (balance) => balance.unit === "$" && balance.used !== null && coversMonth(balance),
  );
  let spend: MonthSpend | null;
  try {
    spend =
      reported?.used != null && credits === undefined
        ? { usd: reported.used, unpriced: [], skippedFiles: 0 }
        : await readSpend(agent);
  } catch (error) {
    const problem = `Could not work out this month's spend: ${(error as Error).message}`;
    return { ...limits, problem: join(limits.problem, problem) };
  }
  if (!spend) return { ...limits, refreshing: true };

  const budgets: Balance[] = [];
  const add = (label: string, unit: Balance["unit"], limit: number, used: number) => {
    const remaining = Math.max(0, limit - used);
    budgets.push({ label, unit, used, limit, remaining, unlimited: false, source: "budget" });
  };
  if (usd !== undefined) add("Monthly budget", "$", usd, reported?.used ?? spend.usd);
  if (credits !== undefined) {
    add("Monthly credit budget", "credits", credits, spend.usd / USD_PER_CREDIT);
  }

  const today = new Date(now);
  const resetsAt = new Date(today.getFullYear(), today.getMonth() + 1, 1).getTime();
  const windows: LimitWindow[] = limits.windows.some(({ label }) => limitTag(label) === "M")
    ? []
    : budgets.map(({ label, used, limit }) => ({
        label,
        usedPercent: ((used ?? 0) / (limit ?? 1)) * 100,
        resetsAt,
        resetsText: null,
      }));
  const unpriced = spend.unpriced.length
    ? `The monthly budget leaves out ${spend.unpriced.join(", ")}: no price known.`
    : null;
  const skipped =
    (spend.skippedFiles ?? 0) > 0
      ? `Could not read ${spend.skippedFiles} ${spend.skippedFiles === 1 ? "log file" : "log files"}, so the monthly budget balance may be high.`
      : null;
  return {
    ...limits,
    windows: [...limits.windows, ...windows],
    balances: [...limits.balances, ...budgets],
    problem: join(limits.problem, unpriced, skipped),
  };
}

const join = (...parts: (string | null)[]) => parts.filter(Boolean).join(" ") || null;

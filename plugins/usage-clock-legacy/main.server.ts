import type { AgentStatusInput, Limits, UsageReport } from "./contracts.shared";
import { withBudget } from "./server/budget";
import { ClaudeLimits } from "./server/claude-limits";
import { currentBalances, currentWindows } from "./server/codex-log";
import { readConfig } from "./server/config";
import { Ledger } from "./server/ledger";

const ledger = new Ledger();
const claudeLimits = new ClaudeLimits();

export function readReport(): Promise<UsageReport> {
  return ledger.report();
}

export async function readAgentStatus({ agents }: AgentStatusInput) {
  const statuses = await ledger.agents(agents);
  return { now: Date.now(), agents: statuses };
}

async function codexLimits(): Promise<Limits["codex"]> {
  const base = { windows: [], balances: [], detail: null, observedAt: null, refreshing: false };
  try {
    const reading = await ledger.codexLimits();
    if (!reading) {
      return {
        ...base,
        problem: "No Codex session on this computer has logged plan limits (an API key has none).",
      };
    }
    return {
      windows: currentWindows(reading, Date.now()),
      balances: currentBalances(reading, Date.now()),
      detail: reading.detail,
      observedAt: reading.observedAt,
      problem: null,
      refreshing: false,
    };
  } catch (error) {
    return { ...base, problem: `Could not read Codex's logs: ${(error as Error).message}` };
  }
}

const IDLE_LIMITS: Limits["claude"] = {
  windows: [],
  balances: [],
  detail: null,
  observedAt: null,
  problem: null,
  refreshing: false,
};

export async function readLimits({
  refresh,
  only,
}: {
  refresh?: boolean;
  only?: "claude" | "codex";
}): Promise<Limits> {
  const budgeted = (agent: "claude" | "codex", limits: Limits["claude"]) =>
    withBudget(agent, limits, readConfig(), (name) => ledger.monthSpend(name), Date.now());
  const [claude, codex] = await Promise.all([
    only === "codex" ? IDLE_LIMITS : budgeted("claude", claudeLimits.read(refresh)),
    only === "claude" ? IDLE_LIMITS : codexLimits().then((limits) => budgeted("codex", limits)),
  ]);
  return { claude, codex };
}

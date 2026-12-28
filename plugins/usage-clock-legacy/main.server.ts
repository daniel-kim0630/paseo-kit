import type { AgentStatusInput, Limits, UsageReport } from "./contracts.shared";
import { ClaudeLimits } from "./server/claude-limits";
import { currentWindows } from "./server/codex-log";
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
  const base = { windows: [], detail: null, observedAt: null, refreshing: false };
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
  return {
    claude: only === "codex" ? IDLE_LIMITS : claudeLimits.read(refresh),
    codex: only === "claude" ? IDLE_LIMITS : await codexLimits(),
  };
}

import type { RawAgentRow, RawClaudeSession, RawModel, RawReport, RawRow } from "./ccusage";

// ccusage reports a cost of 0 for a model its built-in table does not know yet. These rates, in
// dollars per million tokens, stand in for such models only: a cost ccusage worked out itself is
// never touched. An entry goes unused once the bundled ccusage prices its model.
interface Rates {
  input: number;
  output: number;
  /** Claude: the 5-minute cache. */
  cacheWrite: number;
  /** Claude Code writes mostly to the 1-hour cache, billed at twice the input rate. */
  cacheWrite1h: number;
  cacheRead: number;
}

const FALLBACK_RATES: Readonly<Record<string, Rates>> = {
  "claude-opus-5-6": { input: 4, output: 20, cacheWrite: 5, cacheWrite1h: 8, cacheRead: 0.2 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheWrite: 2.5, cacheWrite1h: 4, cacheRead: 0.1 },
  "gpt-6.3-astra": { input: 8, output: 40, cacheWrite: 10, cacheWrite1h: 10, cacheRead: 0.4 },
  "gpt-6.2-sol": { input: 2, output: 10, cacheWrite: 2.5, cacheWrite1h: 2.5, cacheRead: 0.1 },
};

// What may follow a model name without making it another model: a release date, "latest", a
// reasoning effort, a Bedrock version or a context window size (e.g. [1m], [200k]). Anything else
// ("-mini", "-60", "-fast", "[fast]") is a different model or price tier, and stays unpriced.
const VARIANT =
  /^(?:[-@](?:\d{8}|\d{4}-\d{2}-\d{2}|latest|minimal|low|medium|high|xhigh|max|thinking|v\d+(?::\d+)?))*(?:\[\d+[km]\])?$/;

export function fallbackRates(modelName: string): Rates | null {
  // Drop a provider prefix: "anthropic/claude-...", "us.anthropic.claude-...".
  const name = modelName.toLowerCase().replace(/^(?:.*\/)?(?:(?:[a-z]+\.)?anthropic\.)?/, "");
  for (const [model, rates] of Object.entries(FALLBACK_RATES)) {
    if (name.startsWith(model) && VARIANT.test(name.slice(model.length))) return rates;
  }
  return null;
}

function priceModel(model: RawModel): RawModel {
  if (model.cost !== 0) return model;
  const rates = fallbackRates(model.modelName);
  if (!rates) return model;
  // The 1-hour cache writes are part of cacheCreationTokens.
  const write1h = Math.min(model.cacheCreation1hTokens, model.cacheCreationTokens);
  const cost =
    (model.inputTokens * rates.input +
      model.outputTokens * rates.output +
      (model.cacheCreationTokens - write1h) * rates.cacheWrite +
      write1h * rates.cacheWrite1h +
      model.cacheReadTokens * rates.cacheRead) /
    1_000_000;
  return { ...model, cost };
}

/** Prices a row's unpriced models and adds what that comes to, and only that, to its total. */
function priceBreakdown<T extends { modelBreakdowns: RawModel[]; totalCost: number }>(row: T): T {
  const modelBreakdowns = row.modelBreakdowns.map(priceModel);
  const added = modelBreakdowns.reduce(
    (sum, model, index) => sum + model.cost - (row.modelBreakdowns[index]?.cost ?? 0),
    0,
  );
  return added === 0 ? row : { ...row, modelBreakdowns, totalCost: row.totalCost + added };
}

function priceRow(row: RawRow): RawRow {
  if (!row.agents || row.agents.length === 0) return priceBreakdown(row);
  // The row's own breakdown repeats its agents' models: price each agent once, then apply the
  // exact per-model deltas to the combined breakdown so agent and row totals always match even
  // when one agent already had a non-zero cost for a shared model and another had 0.
  const agents: RawAgentRow[] = row.agents.map(priceBreakdown);
  const addedByModel = new Map<string, number>();
  let added = 0;
  for (let i = 0; i < agents.length; i += 1) {
    const nextAgent = agents[i];
    const prevAgent = row.agents[i];
    if (!nextAgent || !prevAgent) continue;
    added += nextAgent.totalCost - prevAgent.totalCost;
    for (let j = 0; j < nextAgent.modelBreakdowns.length; j += 1) {
      const nextModel = nextAgent.modelBreakdowns[j];
      const prevModel = prevAgent.modelBreakdowns[j];
      if (!nextModel || !prevModel) continue;
      const delta = nextModel.cost - prevModel.cost;
      if (delta !== 0) {
        addedByModel.set(nextModel.modelName, (addedByModel.get(nextModel.modelName) ?? 0) + delta);
      }
    }
  }
  if (added === 0) return row;
  const remaining = new Map(addedByModel);
  const modelBreakdowns = row.modelBreakdowns.map((entry) => {
    const delta = remaining.get(entry.modelName);
    if (!delta) return entry;
    remaining.delete(entry.modelName);
    return { ...entry, cost: entry.cost + delta };
  });
  return {
    ...row,
    agents,
    modelBreakdowns,
    totalCost: row.totalCost + added,
  };
}

export function priceReport(report: RawReport): RawReport {
  return {
    daily: report.daily.map(priceRow),
    weekly: report.weekly.map(priceRow),
    monthly: report.monthly.map(priceRow),
    session: report.session.map(priceRow),
  };
}

export function priceClaudeSessions(sessions: readonly RawClaudeSession[]): RawClaudeSession[] {
  return sessions.map(priceBreakdown);
}

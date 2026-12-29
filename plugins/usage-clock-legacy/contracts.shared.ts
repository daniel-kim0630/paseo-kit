import { defineRpc } from "@getpaseo/plugin/server";
import { z } from "zod";

const usageSchema = z.object({
  /** Prompt tokens neither read from nor written to a cache. */
  input: z.number(),
  output: z.number(),
  cacheWrite: z.number(),
  cacheRead: z.number(),
  /** US dollars at API list prices. */
  cost: z.number(),
});

const modelUsageSchema = z.object({
  agent: z.enum(["claude", "codex"]),
  model: z.string(),
  usage: usageSchema,
  /** False when no price is known, so the model's cost counts as 0. */
  priced: z.boolean(),
});

const periodSchema = z.object({
  /** "2026-12-28" or "2026-12", in the daemon's time zone. */
  period: z.string(),
  usage: usageSchema,
  models: z.array(modelUsageSchema),
});

export const usageReportRpc = defineRpc({
  name: "usage.report",
  input: z.object({}),
  output: z.object({
    /** The first scan of a long history can outlast one request; ask again while it runs. */
    scanning: z.object({ done: z.number(), total: z.number() }).nullable(),
    generatedAt: z.number(),
    /** Contiguous, oldest first; the last entry is the current period. */
    daily: z.array(periodSchema),
    monthly: z.array(periodSchema),
    unpriced: z.array(z.string()),
    /** Logs that could not be read. */
    skippedFiles: z.number(),
    error: z.string().nullable(),
  }),
});

const clockSchema = z.object({
  /**
   * warm: the next message reads the cache. expired: the TTL ran out. compacted: the conversation
   * was compacted and no reply has cached the new one yet. model-changed: the selected model has
   * no live cache; caches are per model.
   */
  state: z.enum(["warm", "expired", "compacted", "model-changed"]),
  ttlMinutes: z.number(),
  /** When the request that last wrote or read the cache started; the TTL counts from there. */
  startedAt: z.number(),
  expiresAt: z.number(),
  /** The model whose cache this is. */
  model: z.string(),
  /** Tokens in the cached conversation. */
  contextTokens: z.number(),
  /** The last request's share of prompt tokens read from cache. */
  lastHitRate: z.number(),
  /** What the prompt of the next message costs with a warm and with a cold cache, in dollars. */
  warmCost: z.number().nullable(),
  coldCost: z.number().nullable(),
});

const contextSchema = z.object({
  /** Tokens in the conversation after the last reply; null right after a compaction. */
  tokens: z.number().nullable(),
  /** The most the model can hold as configured; null when unknown. */
  window: z.number().nullable(),
  model: z.string(),
});

const agentStatusSchema = z.object({
  agentId: z.string(),
  /** Whose log the session was found in; null when it is in neither. */
  source: z.enum(["claude", "codex"]).nullable(),
  usage: usageSchema.nullable(),
  models: z.array(modelUsageSchema),
  /** Claude sessions with a cached reply only. */
  clock: clockSchema.nullable(),
  /** The main conversation's; null before the first reply. */
  context: contextSchema.nullable(),
});

export const agentStatusRpc = defineRpc({
  name: "agents.status",
  input: z.object({
    agents: z
      .array(
        z.object({
          agentId: z.string(),
          /** The provider's session id, which names its log. */
          sessionId: z.string().nullable(),
          /** The model selected in Paseo. */
          model: z.string().nullable(),
        }),
      )
      .max(200),
  }),
  output: z.object({
    /** The daemon's clock, so a client on another machine counts down correctly. */
    now: z.number(),
    agents: z.array(agentStatusSchema),
  }),
});

const limitWindowSchema = z.object({
  label: z.string(),
  usedPercent: z.number(),
  resetsAt: z.number().nullable(),
  /** The reset time as the provider wrote it, when it could not be worked out. */
  resetsText: z.string().nullable(),
});

const balanceSchema = z.object({
  label: z.string(),
  unit: z.enum(["$", "€", "£", "credits"]),
  /** Null when there is no limit to subtract from. */
  remaining: z.number().nullable(),
  used: z.number().nullable(),
  limit: z.number().nullable(),
  unlimited: z.boolean(),
  /** Told by the plan, or worked out from `monthlyBudget` in usage-clock.json. */
  source: z.enum(["plan", "budget"]),
});

const providerLimitsSchema = z.object({
  windows: z.array(limitWindowSchema),
  balances: z.array(balanceSchema),
  /** Plan name, when known. */
  detail: z.string().nullable(),
  /** When the numbers were read (Claude) or logged (Codex). */
  observedAt: z.number().nullable(),
  /** Why there are no numbers, or why they are old. */
  problem: z.string().nullable(),
  refreshing: z.boolean(),
});

export const limitsRpc = defineRpc({
  name: "limits.read",
  input: z.object({
    refresh: z.boolean().optional(),
    only: z.enum(["claude", "codex"]).optional(),
  }),
  output: z.object({ claude: providerLimitsSchema, codex: providerLimitsSchema }),
});

export type Usage = z.infer<typeof usageSchema>;
export type ModelUsage = z.infer<typeof modelUsageSchema>;
export type Period = z.infer<typeof periodSchema>;
export type UsageReport = z.infer<typeof usageReportRpc.output>;
export type CacheClock = z.infer<typeof clockSchema>;
export type SessionContext = z.infer<typeof contextSchema>;
export type AgentStatus = z.infer<typeof agentStatusSchema>;
export type AgentStatusInput = z.infer<typeof agentStatusRpc.input>;
export type LimitWindow = z.infer<typeof limitWindowSchema>;
export type Balance = z.infer<typeof balanceSchema>;
export type ProviderLimits = z.infer<typeof providerLimitsSchema>;
export type Limits = z.infer<typeof limitsRpc.output>;

export const EMPTY_USAGE: Usage = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 };

/** Codex's rate card: 200 credits for what the API sells at $8. */
export const USD_PER_CREDIT = 0.04;

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cacheRead: a.cacheRead + b.cacheRead,
    cost: a.cost + b.cost,
  };
}

export const totalTokens = (usage: Usage): number =>
  usage.input + usage.output + usage.cacheWrite + usage.cacheRead;

/** The share of prompt tokens read from cache; null without a prompt. */
export function cacheHitRate(usage: Usage): number | null {
  const prompt = usage.input + usage.cacheWrite + usage.cacheRead;
  return prompt > 0 ? usage.cacheRead / prompt : null;
}

/**
 * A limit's period in a few characters: "5h", "7d", "M" for a month, "Spend" for a spend limit of
 * unknown period. Null for limits of single models and unknown ones.
 */
export function limitTag(label: string): string | null {
  const scope = /\(([^)]*)\)/.exec(label)?.[1];
  if (scope && !/^all models$/i.test(scope)) return null;
  if (/\bmonth/i.test(label)) return "M";
  if (/\bweek/i.test(label)) return "7d";
  if (/\b(?:day|daily)\b/i.test(label) && !/\d/.test(label)) return "1d";
  if (/^current session$/i.test(label)) return "5h";
  const [, count, unit] = /^(\d+)-(hour|day)$/i.exec(label) ?? [];
  if (count && unit) return `${count}${unit[0]?.toLowerCase()}`;
  return /\bspend/i.test(label) ? "Spend" : null;
}

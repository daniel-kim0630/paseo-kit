import type { CacheClock } from "../contracts.shared";
import type { CacheUse, ClaudeLogState } from "./claude-log";
import { readConfig, type Config } from "./config";
import { costOf, normalizeModel } from "./pricing";

const FAMILY = /^(?:fable|mythos|opus|sonnet|haiku)$/;
const FULL_NAME = /^claude-[a-z]+-\d+(?:-\d+)*$/;

/**
 * The cache the next message would use. Paseo knows the selected model by full name, by family
 * ("opus") or not at all; anything else, such as a Bedrock ARN, cannot be compared and counts as
 * unchanged.
 */
function cacheFor(
  state: ClaudeLogState,
  latest: CacheUse,
  selected: string | null,
): { use: CacheUse; changed: boolean } {
  const name = normalizeModel(selected ?? "");
  const isSelected = (use: CacheUse) =>
    [use.model, use.requestedModel].some((model) => {
      if (!model) return false;
      const other = normalizeModel(model);
      return FAMILY.test(name) ? other.split("-").includes(name) : other === name;
    });
  if ((!FAMILY.test(name) && !FULL_NAME.test(name)) || isSelected(latest)) {
    return { use: latest, changed: false };
  }
  const earlier = [...state.caches.values()]
    .filter(isSelected)
    .sort((a, b) => b.startedAt - a.startedAt)[0];
  return earlier ? { use: earlier, changed: false } : { use: latest, changed: true };
}

/** The prompt of the next message: everything the last request sent, plus its reply. */
function nextPromptCost(use: CacheUse, model: string, warm: boolean, config: Config): number | null {
  const { input, output, cacheRead, cacheWrite } = use.request;
  const cached = input + cacheRead + cacheWrite;
  const written = warm ? output : cached + output;
  return costOf(
    {
      ...use.request,
      model,
      webSearches: 0,
      input: 0,
      output: 0,
      cacheRead: warm ? cached : 0,
      cacheWrite: written,
      cacheWrite1h: use.ttlMinutes === 60 ? written : 0,
    },
    config,
  );
}

export function cacheClock(
  state: ClaudeLogState,
  selectedModel: string | null,
  now: number,
  config: Config = readConfig(),
): CacheClock | null {
  const { latest } = state;
  if (!latest) return null;
  const { use, changed } = cacheFor(state, latest, selectedModel);
  const expiresAt = use.startedAt + use.ttlMinutes * 60_000;
  const { input, output, cacheRead, cacheWrite } = use.request;
  let status: CacheClock["state"] = now < expiresAt ? "warm" : "expired";
  if (changed) status = "model-changed";
  if (state.compacted) status = "compacted";
  // After a compaction the size of the next prompt is unknown.
  const sized = !state.compacted;
  const model = changed && selectedModel ? selectedModel : use.model;
  return {
    state: status,
    ttlMinutes: use.ttlMinutes,
    startedAt: use.startedAt,
    expiresAt,
    model: normalizeModel(use.model),
    contextTokens: input + output + cacheRead + cacheWrite,
    lastHitRate: cacheRead / (input + cacheRead + cacheWrite),
    warmCost: sized && status === "warm" ? nextPromptCost(use, model, true, config) : null,
    coldCost: sized ? nextPromptCost(use, model, false, config) : null,
  };
}

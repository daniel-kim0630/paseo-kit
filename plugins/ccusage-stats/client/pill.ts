import { cacheHitRate, type SessionMatch } from "../shared/usage";
import { formatCost, formatPercent, formatTokens } from "./format";

/** "142K · 92%": the session's tokens, then its cache hit rate when it has used a cache. */
export function pillLabel(match: SessionMatch | undefined): {
  visible: boolean;
  label?: string;
  title?: string;
} {
  if (match?.status !== "matched" || match.session.usage.totalTokens <= 0)
    return { visible: false };
  const { usage } = match.session;
  const tokens = formatTokens(usage.totalTokens);
  const usesCache = usage.cacheReadTokens + usage.cacheCreationTokens > 0;
  const rate = usesCache ? cacheHitRate(usage) : null;
  const hit = rate === null ? null : formatPercent(rate);
  return {
    visible: true,
    label: hit ? `${tokens} · ${hit}` : tokens,
    title: `Session usage: ${tokens} tokens${hit ? `, ${hit} cache hit rate` : ""}, ${formatCost(usage.cost)}`,
  };
}

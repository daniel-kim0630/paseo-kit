import {
  cacheHitRate,
  limitTag,
  totalTokens,
  USD_PER_CREDIT,
  type AgentStatus,
  type Balance,
  type CacheClock,
  type LimitWindow,
  type ProviderLimits,
  type SessionContext,
} from "../contracts.shared";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MINUTE = 60_000;

const pad = (value: number) => `${value}`.padStart(2, "0");

/** "999", "345K", "28.0M", "1.26B". */
export function formatTokens(tokens: number): string {
  if (tokens < 999.5) return `${Math.round(Math.max(tokens, 0))}`;
  let scaled = tokens;
  for (const unit of ["K", "M"]) {
    scaled /= 1000;
    // The limits sit below the rounding points: 9.996 would print as "10.00".
    if (scaled < 9.995) return `${scaled.toFixed(2)}${unit}`;
    if (scaled < 99.95) return `${scaled.toFixed(1)}${unit}`;
    if (scaled < 999.5) return `${Math.round(scaled)}${unit}`;
  }
  return `${(scaled / 1000).toFixed(2)}B`;
}

/** "$0.42", "$118", "$1.2K". */
export function formatCost(cost: number): string {
  if (cost <= 0) return "$0";
  if (cost < 0.005) return "<$0.01";
  if (cost < 99.995) return `$${cost.toFixed(2)}`;
  if (cost < 999.5) return `$${Math.round(cost)}`;
  return `$${(cost / 1000).toFixed(1)}K`;
}

/** Estimated Codex credits for a USD cost ("0 cr", "<1 cr", "20 cr", "1,200 cr"). */
export function formatCredits(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return "0 cr";
  const credits = costUsd / USD_PER_CREDIT;
  if (credits < 0.5) return "<1 cr";
  return `${Math.round(credits)}`.replace(/\B(?=(?:\d{3})+$)/g, ",") + " cr";
}

/** A context size: "850", "84k", "828k", "1M", "1.05M". */
export function formatContext(tokens: number): string {
  if (tokens < 999.5) return `${Math.round(Math.max(tokens, 0))}`;
  if (tokens < 999_500) return `${Math.round(tokens / 1000)}k`;
  return `${Number((tokens / 1_000_000).toFixed(2))}M`;
}

/** "42 cr", "1,240 cr", "18 $", "4.53 $". Rounded down, so it never shows more than there is. */
export function formatAmount(amount: number, unit: Balance["unit"]): string {
  const sign = unit === "credits" ? "cr" : unit;
  // Whole credits; cents only while they matter.
  const steps = unit === "credits" || amount >= 10 ? 1 : 100;
  // The small addition keeps 4.53 * 100 = 452.99… from losing a cent.
  const floored = Math.floor(Math.max(0, amount) * steps + 1e-6) / steps;
  if (floored === 0 && amount > 0) return `<${1 / steps} ${sign}`;
  const text = Number.isInteger(floored)
    ? `${floored}`.replace(/\B(?=(?:\d{3})+$)/g, ",")
    : floored.toFixed(2);
  return `${text} ${sign}`;
}

/** Whole percent, but never "100%" or "0%" for something that is not. */
export function formatPercent(fraction: number): string {
  const percent = Math.round(fraction * 100);
  if (percent >= 100 && fraction < 1) return "99%";
  if (percent <= 0 && fraction > 0) return "<1%";
  return `${percent}%`;
}

/** Time left as "52:10"; the last second shows as "0:01", not "0:00". */
export function formatCountdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`;
}

/** "45s", "12m", "3h 5m", "4d 2h". */
export function formatDuration(ms: number): string {
  if (ms < MINUTE) return `${Math.max(0, Math.round(ms / 1000))}s`;
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return hours % 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h` : `${Math.floor(hours / 24)}d`;
}

/** "14:05" today, "Fri 2 Jan 14:05" on another day. */
export function formatMoment(at: number, now: number): string {
  const date = new Date(at);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.toDateString() === new Date(now).toDateString()) return time;
  return `${WEEKDAYS[date.getDay()]} ${date.getDate()} ${MONTHS[date.getMonth()]} ${time}`;
}

/** "2026-12-28" as "28 Dec", "2026-12" as "Dec 2026". */
export function formatPeriod(period: string): string {
  const [year, month, day] = period.split("-");
  const name = MONTHS[Number(month) - 1] ?? "";
  return day ? `${Number(day)} ${name}` : `${name} ${year}`;
}

export function formatReset(limit: LimitWindow, now: number): string {
  if (limit.resetsAt === null) {
    return limit.resetsText ? limit.resetsText.replace(/^(?!has )/, "resets ") : "";
  }
  if (limit.resetsAt <= now) return "has reset since";
  return `resets ${formatMoment(limit.resetsAt, now)} (in ${formatDuration(limit.resetsAt - now)})`;
}

/** The clock's state now: a warm cache goes cold between two answers of the daemon. */
export function liveState(clock: CacheClock, now: number): CacheClock["state"] {
  return clock.state === "warm" && now >= clock.expiresAt ? "expired" : clock.state;
}

/** The clock in a few characters. */
export function clockLabel(clock: CacheClock, now: number): string {
  switch (liveState(clock, now)) {
    case "warm":
      return formatCountdown(clock.expiresAt - now);
    case "expired":
      return "Cold";
    case "compacted":
      return "Compacted";
    case "model-changed":
      return "New model";
  }
}

/** What the state means for the next message. */
export function clockExplanation(clock: CacheClock, now: number): string {
  switch (liveState(clock, now)) {
    case "warm":
      return `Warm until ${formatMoment(clock.expiresAt, now)}. Each message restarts the ${clock.ttlMinutes}-minute clock.`;
    case "expired":
      return `Went cold ${formatDuration(now - clock.expiresAt)} ago. The next message writes the whole conversation to the cache again.`;
    case "compacted":
      return "The conversation was compacted. The next message starts a new, smaller cache.";
    case "model-changed":
      return `The cache belongs to ${clock.model}. Caches are per model, so the next message starts cold unless you switch back.`;
  }
}

/** "52:10 · 92% · $1.24" for Claude, "142K · 92% · $0.80" for Codex; null without usage. */
export function pillText(status: AgentStatus, now: number): string | null {
  const { usage, clock } = status;
  if (!usage || totalTokens(usage) === 0) return null;
  const hit = cacheHitRate(usage);
  return [
    clock ? clockLabel(clock, now) : formatTokens(totalTokens(usage)),
    hit === null ? null : formatPercent(hit),
    status.models.some(({ priced }) => priced) ? formatCost(usage.cost) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The share of the context window in use; null while either is unknown. */
export function contextFraction(context: SessionContext | null): number | null {
  if (!context || context.tokens === null || !context.window) return null;
  return context.tokens / context.window;
}

/** "42% · 84k/200k", or "84k" when the window is unknown. */
export function contextText(context: SessionContext | null): string | null {
  if (!context || context.tokens === null) return null;
  const fraction = contextFraction(context);
  if (fraction === null || !context.window) return formatContext(context.tokens);
  const sizes = `${formatContext(context.tokens)}/${formatContext(context.window)}`;
  return `${formatPercent(fraction)} · ${sizes}`;
}

const joined = (parts: (string | null)[]) => parts.filter(Boolean).join(" · ") || null;

/** First chip: "52:10 · 42% · 84k/200k"; Codex has no clock. */
export function cacheChipText({ clock, context }: AgentStatus, now: number): string | null {
  return joined([clock && clockLabel(clock, now), contextText(context)]);
}

/** Second chip: "92% · $1.24" for Claude, "92% · 20 cr · $0.80" for Codex, else tokens. */
export function sessionChipText({ source, usage, models }: AgentStatus): string | null {
  if (!usage || totalTokens(usage) === 0) return null;
  const hit = cacheHitRate(usage);
  const priced = models.some(({ priced }) => priced);
  return (
    joined([
      hit === null ? null : formatPercent(hit),
      priced && source === "codex" ? formatCredits(usage.cost) : null,
      priced ? formatCost(usage.cost) : null,
    ]) ?? formatTokens(totalTokens(usage))
  );
}

/** The share left of a limit, from 0 to 1. */
export const limitLeft = ({ usedPercent }: LimitWindow): number =>
  Math.min(1, Math.max(0, 1 - usedPercent / 100));

/** One entry per period, the tightest: a plan can report the same month more than once. */
export function chipLimits(limits: ProviderLimits, now: number): { tag: string; left: number }[] {
  const byTag = new Map<string, number>();
  for (const window of limits.windows) {
    const tag = limitTag(window.label);
    // After its reset the old number no longer holds.
    if (!tag || (window.resetsAt !== null && window.resetsAt <= now)) continue;
    byTag.set(tag, Math.min(byTag.get(tag) ?? 1, limitLeft(window)));
  }
  // The month goes last, next to the balance.
  return [...byTag]
    .map(([tag, left]) => ({ tag, left }))
    .sort((a, b) => Number(a.tag === "M") - Number(b.tag === "M"));
}

/** "Bal 42 cr / 18 $"; the smallest amount left per unit, as that is what runs out first. */
export function balanceText({ balances }: ProviderLimits): string | null {
  const byUnit = new Map<Balance["unit"], number>();
  for (const { unit, remaining } of balances) {
    if (remaining !== null) byUnit.set(unit, Math.min(byUnit.get(unit) ?? Infinity, remaining));
  }
  if (byUnit.size === 0) return null;
  const amounts = [...byUnit]
    .sort(([a], [b]) => Number(b === "credits") - Number(a === "credits"))
    .map(([unit, amount]) => formatAmount(amount, unit));
  return `Bal ${amounts.join(" / ")}`;
}

/** Third chip: "5h 91% · 7d 78% · M 58% · Bal 42 cr / 18 $". */
export function limitsChipText(limits: ProviderLimits | null, now: number): string | null {
  if (!limits) return null;
  return joined([
    ...chipLimits(limits, now).map(({ tag, left }) => `${tag} ${formatPercent(left)}`),
    balanceText(limits),
  ]);
}

/** One balance in words, for the limits card. */
export function balanceDetail(balance: Balance): string {
  const { unit, remaining, used, limit, unlimited, source } = balance;
  const amount = (value: number) => formatAmount(value, unit);
  const parts = [
    remaining === null
      ? null
      : `${amount(remaining)} left${limit === null ? "" : ` of ${amount(limit)}`}`,
    used === null ? null : `${amount(used)} used`,
    unlimited ? "no limit" : null,
    source === "budget" ? "estimate" : null,
  ];
  return parts.filter(Boolean).join(" · ");
}

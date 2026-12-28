import {
  cacheHitRate,
  totalTokens,
  type AgentStatus,
  type CacheClock,
  type LimitWindow,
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

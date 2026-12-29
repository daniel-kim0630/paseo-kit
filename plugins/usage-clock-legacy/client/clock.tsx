import { View } from "react-native";
import type { CacheClock, SessionContext } from "../contracts.shared";
import {
  clockExplanation,
  clockLabel,
  contextFraction,
  formatContext,
  formatCost,
  formatPercent,
  formatTokens,
  liveState,
} from "./format";
import { useNow } from "./ticker";
import { Label, Meter, type Palette } from "./ui";

const HURRY_MS = 2 * 60_000;

export function clockColor(palette: Palette, clock: CacheClock, now: number): string {
  if (liveState(clock, now) !== "warm") return palette.muted;
  // The last fifth of a 5-minute cache, the last two minutes of a 1-hour one.
  const hurry = Math.min(HURRY_MS, clock.ttlMinutes * 60_000 * 0.2);
  return clock.expiresAt - now <= hurry ? palette.warn : palette.good;
}

export function warmFraction(clock: CacheClock, now: number): number {
  if (liveState(clock, now) !== "warm") return 0;
  return (clock.expiresAt - now) / (clock.ttlMinutes * 60_000);
}

/** Counts by itself, so the panel around it does not have to be drawn every second. */
export function BigClock({
  palette,
  clock,
  offset,
}: {
  palette: Palette;
  clock: CacheClock;
  offset: number;
}) {
  const now = useNow(offset);
  const warm = liveState(clock, now) === "warm";
  const { warmCost, coldCost } = clock;
  return (
    <View style={{ gap: 8 }}>
      <Label color={clockColor(palette, clock, now)} size={34} bold>
        {clockLabel(clock, now)}
      </Label>
      <Meter
        palette={palette}
        fraction={warmFraction(clock, now)}
        color={clockColor(palette, clock, now)}
      />
      <Label color={palette.text}>{clockExplanation(clock, now)}</Label>
      {coldCost === null ? null : (
        <Label color={palette.muted} size={12}>
          {warm && warmCost !== null
            ? `Next message's context: about ${formatCost(warmCost)} while warm, ${formatCost(coldCost)} once cold`
            : `Next message's context: about ${formatCost(coldCost)}`}
        </Label>
      )}
      <Label color={palette.muted} size={12}>
        {clock.model} · {formatTokens(clock.contextTokens)} context ·{" "}
        {formatPercent(clock.lastHitRate)} of the last prompt from cache
      </Label>
    </View>
  );
}

/** Muted until the context window fills up. */
export function contextColor(palette: Palette, context: SessionContext | null): string {
  const used = contextFraction(context) ?? 0;
  if (used >= 0.9) return palette.bad;
  return used >= 0.75 ? palette.warn : palette.muted;
}

export function ContextUsage({ palette, context }: { palette: Palette; context: SessionContext }) {
  const { tokens, window, model } = context;
  const used = contextFraction(context);
  const color = contextColor(palette, context);
  if (tokens === null) {
    return (
      <Label color={palette.muted}>
        The conversation was compacted. Its new size is known after the next reply.
      </Label>
    );
  }
  return (
    <View style={{ gap: 8 }}>
      <Label color={palette.text} size={20} bold>
        {used === null ? `${formatContext(tokens)} tokens` : `${formatPercent(used)} used`}
      </Label>
      {used === null ? null : (
        <Meter
          palette={palette}
          fraction={used}
          color={color === palette.muted ? palette.good : color}
        />
      )}
      <Label color={palette.muted} size={12}>
        {window === null
          ? `Window size unknown for ${model}. Set contextWindows in usage-clock.json.`
          : `${formatContext(tokens)} of ${formatContext(window)} · ${formatContext(Math.max(0, window - tokens))} free · ${model}`}
      </Label>
    </View>
  );
}

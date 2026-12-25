import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View, type PressableStateCallbackType } from "react-native";
import {
  claudeLimitsRpc,
  codexLimitsRpc,
  refreshClaudeLimitsRpc,
  type ClaudeLimitsState,
  type CodexLimitsState,
  type CodexWindow,
  type LimitWindow,
  type PlanLimits,
} from "../shared/limits";
import { formatAgo } from "./format";
import { FONT } from "./summary";

type HoverState = PressableStateCallbackType & { hovered?: boolean };

export const LIMITS_QUERY_KEY = ["claude-limits"] as const;
export const CODEX_LIMITS_QUERY_KEY = ["codex-limits"] as const;
// Asking is cheap: the daemon answers from its cache and runs /usage at most every few minutes.
const LIMITS_POLL_MS = 60_000;
// While the daemon runs /usage in the background, look again soon for the new numbers.
const LIMITS_REFRESHING_POLL_MS = 3_000;

export function useClaudeLimits() {
  const read = useRpc(claudeLimitsRpc);
  return useQuery({
    queryKey: LIMITS_QUERY_KEY,
    queryFn: () => read({}),
    refetchInterval: (query) =>
      query.state.data?.refreshing ? LIMITS_REFRESHING_POLL_MS : LIMITS_POLL_MS,
  });
}

export function useCodexLimits() {
  const read = useRpc(codexLimitsRpc);
  return useQuery({
    queryKey: CODEX_LIMITS_QUERY_KEY,
    queryFn: () => read({}),
    refetchInterval: LIMITS_POLL_MS,
  });
}

function useRefreshLimits() {
  const refresh = useRpc(refreshClaudeLimitsRpc);
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => refresh({}),
    onSuccess: (state) => queryClient.setQueryData(LIMITS_QUERY_KEY, state),
  });
}

/** Re-renders every `ms` so relative times and countdowns stay current. */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

/** The same thresholds as host-monitor's meters: yellow from 70%, red from 90%. */
export function limitColor(theme: PluginTheme, percent: number | null): string {
  if (percent === null) return theme.colors.foregroundMuted;
  if (percent >= 90) return theme.colors.statusDanger;
  if (percent >= 70) return theme.colors.statusWarning;
  return theme.colors.foregroundMuted;
}

export function formatPercentUsed(percent: number | null): string {
  if (percent === null) return "—";
  if (percent > 0 && percent < 1) return "<1%";
  return `${Math.round(percent)}%`;
}

/** What is left, rounded so that it and formatPercentUsed always add up to 100%. */
export function formatPercentLeft(percent: number | null): string {
  if (percent === null) return "—";
  if (percent > 0 && percent < 1) return ">99%";
  return `${Math.max(0, 100 - Math.round(percent))}%`;
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

const timeOf = (date: Date) =>
  date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** "today 7:00 PM", "tomorrow 9:00 AM", "Nov 21, 9:00 AM": in this device's time zone and locale. */
export function formatReset(resetsAt: number, now = Date.now()): string {
  const date = new Date(resetsAt);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (sameDay(date, new Date(now))) return `today ${timeOf(date)}`;
  if (sameDay(date, tomorrow)) return `tomorrow ${timeOf(date)}`;
  const day = date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `${day}, ${timeOf(date)}`;
}

/** The popover's short form: "7:00 PM" today, "Thu 9:00 AM" this week, else "Nov 21". */
function formatResetShort(resetsAt: number, now: number): string {
  const date = new Date(resetsAt);
  if (sameDay(date, new Date(now))) return timeOf(date);
  if (resetsAt - now < 6 * 24 * 60 * 60_000) {
    return `${date.toLocaleDateString(undefined, { weekday: "short" })} ${timeOf(date)}`;
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** "in 2h 5m", "in 3d 4h". */
function formatIn(resetsAt: number, now: number): string {
  const minutes = Math.max(0, Math.round((resetsAt - now) / 60_000));
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `in ${hours}h ${minutes % 60}m`;
  return `in ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

const METHOD_LABEL = {
  headless: "claude -p /usage",
  interactive: "/usage in an interactive Claude Code session",
} as const;

/** Why there are no numbers, or null when there are (or will be shortly). */
function problemText(state: ClaudeLimitsState): string | null {
  if (state.missingClaude) {
    return "Claude Code (claude) was not found on this host. Install it, or set its path in this plugin's settings.";
  }
  if (!state.limits && state.error) return `Could not read plan limits: ${state.error}`;
  return null;
}

/** The short form for the sidebar. */
function problemShort(state: ClaudeLimitsState): string | null {
  if (state.missingClaude) return "Claude Code not found";
  if (!state.limits && state.error) return "Plan limits unavailable";
  return null;
}

export function LimitBar({
  theme,
  percent,
  height = 6,
}: {
  theme: PluginTheme;
  percent: number | null;
  height?: number;
}) {
  const fill = Math.min(Math.max(percent ?? 0, 0), 100) / 100;
  return (
    <View
      style={{
        height,
        borderRadius: height / 2,
        borderWidth: 1,
        borderColor: theme.colors.border,
        overflow: "hidden",
        backgroundColor: theme.colors.surface2,
      }}
    >
      {fill > 0 ? (
        <View
          style={{
            width: `${fill * 100}%`,
            minWidth: 2,
            height: "100%",
            backgroundColor: limitColor(theme, percent),
          }}
        />
      ) : null}
    </View>
  );
}

// Below these widths the sidebar line drops its bars, then keeps only the fuller of the two spans.
const SIDEBAR_WIDTH_FOR_BARS = 170;
const SIDEBAR_WIDTH_FOR_BOTH = 104;
// "Claude" or "Codex" in the caption size, with its gap.
const SIDEBAR_NAME_WIDTH = 44;

function SidebarWindow({
  theme,
  label,
  span,
  bar,
}: {
  theme: PluginTheme;
  label: string;
  span: LimitWindow | null;
  bar: boolean;
}) {
  const percent = span?.percent ?? null;
  const hot = percent !== null && percent >= 70;
  return (
    <View
      style={{
        flex: bar ? 1 : undefined,
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        minWidth: 0,
      }}
    >
      <Text style={{ fontSize: FONT.caption, color: theme.colors.foregroundMuted }}>{label}</Text>
      {bar ? (
        <View style={{ flex: 1, minWidth: 16 }}>
          <LimitBar theme={theme} percent={percent} height={5} />
        </View>
      ) : null}
      <Text
        numberOfLines={1}
        style={{
          fontSize: FONT.body,
          color: hot ? limitColor(theme, percent) : theme.colors.foreground,
          fontVariant: ["tabular-nums"],
        }}
      >
        {formatPercentUsed(percent)}
      </Text>
    </View>
  );
}

/** "24% used, 76% left"; "—" when unknown. */
function usedAndLeft(percent: number | null): string {
  if (percent === null) return "—";
  return `${formatPercentUsed(percent)} used, ${formatPercentLeft(percent)} left`;
}

/** A limit as the views show it. */
interface LabeledWindow {
  /** "5h", for the sidebar. */
  short: string;
  /** "5-hour", for the popover. */
  label: string;
  /** For the Details screen. */
  long: string;
  span: LimitWindow | null;
}

function claudeWindows(limits: PlanLimits): LabeledWindow[] {
  return [
    {
      short: "5h",
      label: "5-hour",
      long: "Current session (5 hours)",
      span: limits.fiveHour,
    },
    {
      short: "7d",
      label: "Weekly",
      long: "Current week (all models)",
      span: limits.sevenDay,
    },
  ];
}

/** Codex plans differ in their windows, so the names come from each window's length. */
function codexWindows(state: CodexLimitsState): LabeledWindow[] {
  return state.windows.map((span) => {
    if (span.minutes === 10_080) {
      return { short: "7d", label: "Weekly", long: "Weekly limit", span };
    }
    const hours = Math.max(1, Math.round(span.minutes / 60));
    const [count, unit] = hours < 48 ? [hours, "hour"] : [Math.round(hours / 24), "day"];
    const label = `${count}-${unit}`;
    return { short: `${count}${unit.charAt(0)}`, label, long: `${label} limit`, span };
  });
}

/** Whether there is anything to show: never on a host without Codex plan limits in its logs. */
export function hasCodexLimits(state: CodexLimitsState | undefined): state is CodexLimitsState {
  return state?.enabled === true && state.windows.length > 0;
}

function accessibilityText(name: string, windows: readonly LabeledWindow[]): string {
  const parts = windows.map(
    ({ label, span }) => `${label.toLowerCase()} ${usedAndLeft(span?.percent ?? null)}`,
  );
  return `. ${name} plan: ${parts.join("; ")}`;
}

/** Text for the sidebar trigger's accessibility label; empty when the feature is off. */
export function limitsAccessibilityText(state: ClaudeLimitsState | undefined): string {
  if (!state?.enabled) return "";
  const problem = problemShort(state);
  if (problem) return `. ${problem}`;
  return state.limits ? accessibilityText("Claude", claudeWindows(state.limits)) : "";
}

export function codexAccessibilityText(state: CodexLimitsState | undefined): string {
  return hasCodexLimits(state) ? accessibilityText("Codex", codexWindows(state)) : "";
}

const percentOf = ({ span }: LabeledWindow) => span?.percent ?? -1;

/** One sidebar footer line: a gauge, whose limits these are, then each window or a problem. */
function SidebarLine({
  theme,
  name,
  windows,
  problem,
  width,
}: {
  theme: PluginTheme;
  name: string | null;
  windows: readonly LabeledWindow[];
  problem?: string | null;
  width: number;
}) {
  const room = name ? width - SIDEBAR_NAME_WIDTH : width;
  let content;
  if (problem) {
    content = (
      <Text
        numberOfLines={1}
        style={{ flex: 1, fontSize: FONT.caption, color: theme.colors.foregroundMuted }}
      >
        {problem}
      </Text>
    );
  } else {
    const bars = room >= SIDEBAR_WIDTH_FOR_BARS;
    // Narrow: only the window closest to its limit.
    const shown =
      room >= SIDEBAR_WIDTH_FOR_BOTH
        ? windows
        : [...windows].sort((a, b) => percentOf(b) - percentOf(a)).slice(0, 1);
    content = (
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 10 }}>
        {shown.map(({ short, span }) => (
          <SidebarWindow key={short} theme={theme} label={short} span={span} bar={bars} />
        ))}
      </View>
    );
  }
  const full = windows.some((entry) => percentOf(entry) >= 100);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, overflow: "hidden" }}>
      <Icon
        name="Gauge"
        size={14}
        color={full ? theme.colors.statusDanger : theme.colors.foregroundMuted}
      />
      {name ? (
        <Text
          numberOfLines={1}
          style={{
            width: SIDEBAR_NAME_WIDTH - 6,
            fontSize: FONT.caption,
            color: theme.colors.foregroundMuted,
          }}
        >
          {name}
        </Text>
      ) : null}
      {content}
    </View>
  );
}

/**
 * The sidebar footer line for Claude: the 5-hour and weekly windows. Nothing at all while the
 * feature is off or before the first answer. `named` tells it apart from the Codex line.
 */
export function LimitsSidebarLine({
  theme,
  state,
  width,
  named,
}: {
  theme: PluginTheme;
  state: ClaudeLimitsState | undefined;
  width: number;
  named: boolean;
}) {
  if (!state?.enabled) return null;
  const problem = problemShort(state);
  const { limits } = state;
  if (!problem && !limits) return null;
  return (
    <SidebarLine
      theme={theme}
      name={named ? "Claude" : null}
      windows={limits ? claudeWindows(limits) : []}
      problem={problem}
      width={width}
    />
  );
}

/** The sidebar footer line for Codex. Nothing without limits in the logs. */
export function CodexSidebarLine({
  theme,
  state,
  width,
}: {
  theme: PluginTheme;
  state: CodexLimitsState | undefined;
  width: number;
}) {
  if (!hasCodexLimits(state)) return null;
  return <SidebarLine theme={theme} name="Codex" windows={codexWindows(state)} width={width} />;
}

const hasReset = (span: LimitWindow | CodexWindow) => "reset" in span && span.reset;

function resetLine(span: LimitWindow | null, now: number): string {
  if (!span) return "Not shown by /usage";
  if (hasReset(span)) return "Has reset since Codex last logged it";
  if (span.resetsAt) {
    return `Resets ${formatReset(span.resetsAt, now)} (${formatIn(span.resetsAt, now)})`;
  }
  if (span.resetsText) return `Resets ${span.resetsText}`;
  return "Reset time not shown";
}

/** The Details screen's row: label and percent, a bar, then the reset time. */
function WindowRow({
  theme,
  label,
  span,
  now,
}: {
  theme: PluginTheme;
  label: string;
  span: LimitWindow | null;
  now: number;
}) {
  const percent = span?.percent ?? null;
  const hot = percent !== null && percent >= 70;
  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
        <Text style={{ flex: 1, fontSize: FONT.body, color: theme.colors.foreground }}>
          {label}
        </Text>
        <Text
          style={{
            fontSize: 18,
            fontWeight: "600",
            color: hot ? limitColor(theme, percent) : theme.colors.foreground,
            fontVariant: ["tabular-nums"],
          }}
        >
          {span ? `${formatPercentUsed(percent)} used` : "—"}
        </Text>
        {span ? (
          <Text
            style={{
              fontSize: FONT.body,
              color: theme.colors.foregroundMuted,
              fontVariant: ["tabular-nums"],
            }}
          >
            {formatPercentLeft(percent)} left
          </Text>
        ) : null}
      </View>
      <LimitBar theme={theme} percent={percent} height={8} />
      <Text style={{ fontSize: FONT.caption, color: theme.colors.foregroundMuted }}>
        {resetLine(span, now)}
        {percent !== null && percent >= 100 ? " · limit reached" : ""}
      </Text>
    </View>
  );
}

/** The popover's row: one line of label, bar, percent used, percent left and reset time. */
function CompactWindowRow({
  theme,
  label,
  span,
  now,
}: {
  theme: PluginTheme;
  label: string;
  span: LimitWindow | null;
  now: number;
}) {
  const percent = span?.percent ?? null;
  const hot = percent !== null && percent >= 70;
  const reset = !span
    ? ""
    : hasReset(span)
      ? "Reset"
      : span.resetsAt
        ? formatResetShort(span.resetsAt, now)
        : (span.resetsText ?? "");
  return (
    <View
      accessible
      accessibilityLabel={`${label}: ${span ? usedAndLeft(percent) : "not shown"}${span ? `, ${resetLine(span, now)}` : ""}`}
      style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
    >
      <Text style={{ width: 44, fontSize: FONT.body, color: theme.colors.foreground }}>
        {label}
      </Text>
      <View style={{ flex: 1, minWidth: 24 }}>
        <LimitBar theme={theme} percent={percent} />
      </View>
      <Text
        style={{
          width: 34,
          textAlign: "right",
          fontSize: FONT.body,
          fontWeight: "600",
          color: hot ? limitColor(theme, percent) : theme.colors.foreground,
          fontVariant: ["tabular-nums"],
        }}
      >
        {formatPercentUsed(percent)}
      </Text>
      <Text
        numberOfLines={1}
        style={{
          width: 50,
          textAlign: "right",
          fontSize: FONT.caption,
          color: theme.colors.foregroundMuted,
          fontVariant: ["tabular-nums"],
        }}
      >
        {span ? `${formatPercentLeft(percent)} left` : ""}
      </Text>
      <Text
        numberOfLines={1}
        style={{
          width: 78,
          fontSize: FONT.caption,
          color: theme.colors.foregroundMuted,
          fontVariant: ["tabular-nums"],
        }}
      >
        {reset}
      </Text>
    </View>
  );
}

/** A manual refresh, still limited to the minimum interval. Nothing while the feature is off. */
export function LimitsRefreshButton({ theme }: { theme: PluginTheme }) {
  const { data: state } = useClaudeLimits();
  const refresh = useRefreshLimits();
  const now = useNow(30_000);
  if (!state?.enabled) return null;
  const busy = state.refreshing || refresh.isPending;
  const waitMs = state.nextManualAt !== null ? state.nextManualAt - now : 0;
  const disabled = busy || waitMs > 0;
  const label = busy
    ? "Refreshing..."
    : waitMs > 0
      ? `Refresh in ${Math.max(1, Math.ceil(waitMs / 60_000))}m`
      : "Refresh";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        waitMs > 0 && !busy
          ? `Plan limits can be refreshed ${formatIn(state.nextManualAt ?? now, now)}`
          : "Refresh plan limits"
      }
      disabled={disabled}
      onPress={() => refresh.mutate()}
      style={({ hovered }: HoverState) => ({
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingVertical: 3,
        paddingHorizontal: 8,
        borderRadius: 6,
        backgroundColor: hovered && !disabled ? theme.colors.surface2 : undefined,
        opacity: disabled ? 0.6 : 1,
      })}
    >
      <Icon name="RefreshCw" size={12} color={theme.colors.foregroundMuted} />
      <Text style={{ fontSize: FONT.caption, color: theme.colors.foreground }}>{label}</Text>
    </Pressable>
  );
}

function WindowRows({
  theme,
  windows,
  compact,
  now,
}: {
  theme: PluginTheme;
  windows: readonly LabeledWindow[];
  compact: boolean;
  now: number;
}) {
  return windows.map(({ label, long, span }) =>
    compact ? (
      <CompactWindowRow key={label} theme={theme} label={label} span={span} now={now} />
    ) : (
      <WindowRow key={label} theme={theme} label={long} span={span} now={now} />
    ),
  );
}

/**
 * The Claude plan limits block. `compact` is the popover's: a title row with the refresh button and
 * one line for each limit; the full form, for the Details screen card, leaves the title and refresh
 * button to the card. Renders nothing while the feature is off.
 */
export function ClaudeLimitsSection({
  theme,
  compact = false,
}: {
  theme: PluginTheme;
  compact?: boolean;
}) {
  const { data: state, error, isPending } = useClaudeLimits();
  const now = useNow(30_000);
  if (isPending || (!state && !error) || (state && !state.enabled)) return null;

  const note = (text: string, color = theme.colors.foregroundMuted) => (
    <Text style={{ fontSize: FONT.caption, color }}>{text}</Text>
  );
  const problem = state ? problemText(state) : null;
  const limits = state?.limits ?? null;
  const updated = state?.fetchedAt ? `Updated ${formatAgo(state.fetchedAt, now)}` : null;
  const scope = limits?.partial
    ? "Only the 5-hour and weekly limits: /usage shows no others for this sign-in."
    : "Only the 5-hour and weekly limits, the same two /usage shows for a setup token.";

  return (
    <View style={{ gap: compact ? 8 : 10 }}>
      {compact ? (
        <>
          <View style={{ height: 1, backgroundColor: theme.colors.border }} />
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text style={{ flex: 1, fontSize: FONT.title, color: theme.colors.foreground }}>
              Claude plan limits
            </Text>
            <LimitsRefreshButton theme={theme} />
          </View>
        </>
      ) : null}
      {!state
        ? note(
            `Plan limits are unavailable: ${error?.message ?? "no answer"}`,
            theme.colors.statusDanger,
          )
        : null}
      {problem ? (
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
          <View style={{ paddingTop: 1 }}>
            <Icon name="CircleAlert" size={12} color={theme.colors.statusWarning} />
          </View>
          <Text style={{ flex: 1, fontSize: FONT.caption, color: theme.colors.statusWarning }}>
            {problem}
          </Text>
        </View>
      ) : null}
      {state && !limits && !problem
        ? note(state.refreshing ? "Running Claude Code's /usage..." : "No plan limits read yet.")
        : null}
      {limits ? (
        <WindowRows theme={theme} windows={claudeWindows(limits)} compact={compact} now={now} />
      ) : null}
      {limits && state?.error
        ? note(`Showing older numbers: ${state.error}`, theme.colors.statusWarning)
        : null}
      {compact
        ? note([updated, scope].filter(Boolean).join(" · "))
        : note(
            [
              updated,
              state?.method ? `from ${METHOD_LABEL[state.method]} on the daemon host.` : null,
              scope,
            ]
              .filter(Boolean)
              .join(" "),
          )}
    </View>
  );
}

/**
 * The Codex plan limits block, in the same two forms. Renders nothing while the feature is off or
 * when no log on the host has limits.
 */
export function CodexLimitsSection({
  theme,
  compact = false,
}: {
  theme: PluginTheme;
  compact?: boolean;
}) {
  const { data: state } = useCodexLimits();
  const now = useNow(30_000);
  if (!state?.enabled || (state.windows.length === 0 && !state.error)) return null;
  return (
    <View style={{ gap: compact ? 8 : 10 }}>
      {compact ? (
        <>
          <View style={{ height: 1, backgroundColor: theme.colors.border }} />
          <Text style={{ fontSize: FONT.title, color: theme.colors.foreground }}>
            Codex plan limits
          </Text>
        </>
      ) : null}
      <WindowRows theme={theme} windows={codexWindows(state)} compact={compact} now={now} />
      {state.error ? (
        <Text style={{ fontSize: FONT.caption, color: theme.colors.statusWarning }}>
          Could not read Codex's session logs: {state.error}
        </Text>
      ) : null}
      {state.observedAt !== null ? (
        <Text style={{ fontSize: FONT.caption, color: theme.colors.foregroundMuted }}>
          {compact
            ? `Logged by Codex ${formatAgo(state.observedAt, now)}`
            : `Logged by Codex ${formatAgo(state.observedAt, now)}, read from its session logs on the daemon host. Use on other devices since then is not included.`}
        </Text>
      ) : null}
    </View>
  );
}

/** The Details screen's single line while the feature is off. */
export function ClaudeLimitsOffNote({ theme }: { theme: PluginTheme }) {
  const { data } = useClaudeLimits();
  if (!data || data.enabled) return null;
  return (
    <Text style={{ fontSize: FONT.caption, color: theme.colors.foregroundMuted }}>
      Claude plan limits (5-hour and weekly) are off. Turn them on in this plugin's settings.
    </Text>
  );
}

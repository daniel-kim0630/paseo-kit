import type { PluginTheme } from "@getpaseo/plugin";
import type { ReactNode } from "react";
import { Pressable, Text, View, type TextStyle } from "react-native";
import {
  cacheHitRate,
  totalTokens,
  type ModelUsage,
  type Period,
  type Usage,
} from "../contracts.shared";
import { formatCost, formatCredits, formatPercent, formatPeriod, formatTokens } from "./format";

export interface Palette {
  text: string;
  muted: string;
  accent: string;
  onAccent: string;
  card: string;
  line: string;
  good: string;
  warn: string;
  bad: string;
}

/** Paseo 0.5 and 0.6 pass six colors only; the rest gets values that work on light and dark. */
export function paletteOf({ colors }: PluginTheme): Palette {
  const known: Partial<PluginTheme["colors"]> = colors;
  return {
    text: colors.foreground,
    muted: colors.foregroundMuted,
    accent: colors.accent,
    onAccent: colors.accentForeground,
    card: known.surface1 ?? "rgba(128,128,128,0.12)",
    line: known.border ?? "rgba(128,128,128,0.28)",
    good: known.statusSuccess ?? "#22a06b",
    warn: known.statusWarning ?? "#c98a04",
    bad: colors.statusDanger,
  };
}

export function Label({
  color,
  size = 13,
  bold = false,
  lines,
  style,
  children,
}: {
  color: string;
  size?: number;
  bold?: boolean;
  lines?: number;
  style?: TextStyle;
  children: ReactNode;
}) {
  return (
    <Text
      numberOfLines={lines}
      style={[
        { color, fontSize: size, fontWeight: bold ? "600" : "400", fontVariant: ["tabular-nums"] },
        style,
      ]}
    >
      {children}
    </Text>
  );
}

export function Dot({ color, size = 8 }: { color: string; size?: number }) {
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />
  );
}

export function Card({
  palette,
  title,
  action,
  children,
}: {
  palette: Palette;
  title?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <View
      style={{
        backgroundColor: palette.card,
        borderColor: palette.line,
        borderWidth: 1,
        borderRadius: 10,
        padding: 14,
        gap: 10,
      }}
    >
      {title || action ? (
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
          <Label color={palette.text} bold>
            {title}
          </Label>
          {action}
        </View>
      ) : null}
      {children}
    </View>
  );
}

export function TextButton({
  palette,
  title,
  disabled = false,
  onPress,
}: {
  palette: Palette;
  title: string;
  disabled?: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
    >
      <Label color={disabled ? palette.muted : palette.accent}>{title}</Label>
    </Pressable>
  );
}

/** A bar filled to `fraction`. */
export function Meter({
  palette,
  fraction,
  color,
}: {
  palette: Palette;
  fraction: number;
  color: string;
}) {
  const width = Math.min(1, Math.max(0, fraction)) * 100;
  return (
    <View
      style={{ height: 6, borderRadius: 3, backgroundColor: palette.line, overflow: "hidden" }}
    >
      <View style={{ width: `${width}%`, height: 6, backgroundColor: color }} />
    </View>
  );
}

export function Tile({
  palette,
  title,
  usage,
  credits = false,
}: {
  palette: Palette;
  title: string;
  usage: Usage;
  credits?: boolean;
}) {
  const hit = cacheHitRate(usage);
  const headline =
    credits && usage.cost > 0
      ? `${formatCredits(usage.cost)} · ${formatCost(usage.cost)}`
      : formatCost(usage.cost);
  return (
    <View
      style={{
        flexGrow: 1,
        flexBasis: 140,
        backgroundColor: palette.card,
        borderColor: palette.line,
        borderWidth: 1,
        borderRadius: 10,
        padding: 12,
        gap: 2,
      }}
    >
      <Label color={palette.muted} size={12}>
        {title}
      </Label>
      <Label color={palette.text} size={20} bold>
        {headline}
      </Label>
      <Label color={palette.muted} size={12}>
        {formatTokens(totalTokens(usage))} tokens{hit === null ? "" : ` · ${formatPercent(hit)} hit`}
      </Label>
    </View>
  );
}

/** Cost per day; pressing a day selects it. */
export function DayBars({
  palette,
  days,
  selected,
  onSelect,
}: {
  palette: Palette;
  days: Period[];
  selected: string | null;
  onSelect(period: string | null): void;
}) {
  const height = 72;
  const peak = Math.max(...days.map(({ usage }) => usage.cost), 0.01);
  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", gap: 2, height }}>
        {days.map(({ period, usage }) => (
          <Pressable
            key={period}
            accessibilityRole="button"
            accessibilityLabel={`${formatPeriod(period)}: ${formatCost(usage.cost)}`}
            accessibilityState={{ selected: period === selected }}
            onPress={() => onSelect(period === selected ? null : period)}
            style={{ flex: 1, height, justifyContent: "flex-end" }}
          >
            <View
              style={{
                height: Math.max(2, (usage.cost / peak) * height),
                borderRadius: 2,
                backgroundColor: usage.cost > 0 ? palette.accent : palette.line,
                opacity: selected === null || period === selected ? 1 : 0.4,
              }}
            />
          </Pressable>
        ))}
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        {[days[0], days[days.length - 1]].map((day, index) => (
          <Label key={index} color={palette.muted} size={11}>
            {day ? formatPeriod(day.period) : ""}
          </Label>
        ))}
      </View>
    </View>
  );
}

const CELL: TextStyle = { width: 62, textAlign: "right" };

export function ModelTable({ palette, models }: { palette: Palette; models: ModelUsage[] }) {
  if (models.length === 0) return <Label color={palette.muted}>No usage.</Label>;
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row" }}>
        <Label color={palette.muted} size={11} style={{ flex: 1 }}>
          Model
        </Label>
        {["Tokens", "Hit rate", "Cost"].map((title) => (
          <Label key={title} color={palette.muted} size={11} style={CELL}>
            {title}
          </Label>
        ))}
      </View>
      {models.map(({ agent, model, usage, priced }) => {
        const hit = cacheHitRate(usage);
        return (
          <View key={`${agent}/${model}`} style={{ flexDirection: "row" }}>
            <Label color={palette.text} size={12} lines={1} style={{ flex: 1 }}>
              {model}
            </Label>
            <Label color={palette.text} size={12} style={CELL}>
              {formatTokens(totalTokens(usage))}
            </Label>
            <Label color={palette.text} size={12} style={CELL}>
              {hit === null ? "–" : formatPercent(hit)}
            </Label>
            <Label color={priced ? palette.text : palette.warn} size={12} style={CELL}>
              {priced ? formatCost(usage.cost) : "no price"}
            </Label>
          </View>
        );
      })}
    </View>
  );
}

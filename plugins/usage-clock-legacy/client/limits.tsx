import { useState } from "react";
import { View } from "react-native";
import type { Balance, ProviderLimits } from "../contracts.shared";
import { useLimits } from "./data";
import { balanceDetail, formatDuration, formatPercent, formatReset, limitLeft } from "./format";
import { useNow } from "./ticker";
import { Card, Label, Meter, TextButton, type Palette } from "./ui";

/** Ages and reset times are in minutes mostly. */
const STEP_MS = 10_000;

export const leftColor = (palette: Palette, left: number): string =>
  left <= 0.1 ? palette.bad : left <= 0.25 ? palette.warn : palette.good;

function Provider({
  palette,
  name,
  limits,
  offset,
}: {
  palette: Palette;
  name: string;
  limits: ProviderLimits;
  offset: number;
}) {
  const now = useNow(offset, STEP_MS);
  const age = limits.observedAt === null ? null : Math.max(0, now - limits.observedAt);
  // An amount that belongs to a limit is written below its bar.
  const isAlone = ({ label }: Balance) => !limits.windows.some((limit) => limit.label === label);
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
        <Label color={palette.text} bold>
          {name}
        </Label>
        <Label color={palette.muted} size={12} lines={1}>
          {[
            limits.detail,
            limits.refreshing ? "reading…" : age === null ? null : `${formatDuration(age)} ago`,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Label>
      </View>
      {limits.windows.map((limit) => {
        const left = limitLeft(limit);
        const balance = limits.balances.find(({ label }) => label === limit.label);
        return (
          <View key={limit.label} style={{ gap: 4 }}>
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                justifyContent: "space-between",
                columnGap: 8,
              }}
            >
              <Label color={palette.text} size={12}>
                {limit.label}: {formatPercent(left)} left
              </Label>
              <Label color={palette.muted} size={12}>
                {formatReset(limit, now)}
              </Label>
            </View>
            <Meter palette={palette} fraction={left} color={leftColor(palette, left)} />
            {balance ? (
              <Label color={palette.muted} size={12}>
                {balanceDetail(balance)}
              </Label>
            ) : null}
          </View>
        );
      })}
      {limits.balances.filter(isAlone).map((balance) => (
        <Label key={balance.label} color={palette.text} size={12}>
          {balance.label}: {balanceDetail(balance)}
        </Label>
      ))}
      {limits.problem ? (
        <Label color={palette.muted} size={12}>
          {limits.problem}
        </Label>
      ) : null}
    </View>
  );
}

export function LimitsCard({
  palette,
  offset,
  only,
}: {
  palette: Palette;
  offset: number;
  only?: "claude" | "codex";
}) {
  const { data, error, refresh } = useLimits(only);
  const [failure, setFailure] = useState<string | null>(null);
  const press = () => {
    setFailure(null);
    refresh().catch((reason: Error) => setFailure(reason.message));
  };
  const problem = failure ?? error?.message;
  return (
    <Card
      palette={palette}
      title="Plan limits & balance"
      action={
        <TextButton
          palette={palette}
          title="Refresh"
          disabled={data?.claude.refreshing || data?.codex.refreshing}
          onPress={press}
        />
      }
    >
      {data && only !== "codex" ? (
        <Provider palette={palette} name="Claude" limits={data.claude} offset={offset} />
      ) : null}
      {data && only !== "claude" ? (
        <Provider palette={palette} name="Codex" limits={data.codex} offset={offset} />
      ) : null}
      {problem ? <Label color={palette.bad}>{problem}</Label> : null}
      {!data && !problem ? <Label color={palette.muted}>Reading…</Label> : null}
    </Card>
  );
}

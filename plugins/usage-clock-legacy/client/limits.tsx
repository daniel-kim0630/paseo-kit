import { useState } from "react";
import { View } from "react-native";
import type { ProviderLimits } from "../contracts.shared";
import { useLimits } from "./data";
import { formatDuration, formatPercent, formatReset } from "./format";
import { Card, Label, Meter, TextButton, type Palette } from "./ui";

function Provider({
  palette,
  name,
  limits,
  now,
}: {
  palette: Palette;
  name: string;
  limits: ProviderLimits;
  now: number;
}) {
  const age = limits.observedAt === null ? null : Math.max(0, now - limits.observedAt);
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
        const left = Math.max(0, 100 - limit.usedPercent) / 100;
        const color = left <= 0.1 ? palette.bad : left <= 0.25 ? palette.warn : palette.good;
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
            <Meter palette={palette} fraction={left} color={color} />
          </View>
        );
      })}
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
  now,
  only,
}: {
  palette: Palette;
  now: number;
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
      title="Plan limits"
      action={
        <TextButton
          palette={palette}
          title="Refresh"
          disabled={only !== "codex" && data?.claude.refreshing}
          onPress={press}
        />
      }
    >
      {data && only !== "codex" ? (
        <Provider palette={palette} name="Claude" limits={data.claude} now={now} />
      ) : null}
      {data && only !== "claude" ? (
        <Provider palette={palette} name="Codex" limits={data.codex} now={now} />
      ) : null}
      {problem ? <Label color={palette.bad}>{problem}</Label> : null}
      {!data && !problem ? <Label color={palette.muted}>Reading…</Label> : null}
    </Card>
  );
}

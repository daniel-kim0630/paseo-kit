import type { PluginAgentPanelProps } from "@getpaseo/plugin";
import { ScrollView, View } from "react-native";
import { totalTokens } from "../contracts.shared";
import { BigClock, ContextUsage } from "./clock";
import { useStatuses } from "./data";
import { LimitsCard } from "./limits";
import { Card, Label, ModelTable, paletteOf, Tile } from "./ui";

export function SessionPanel({ theme, agentId }: PluginAgentPanelProps) {
  const palette = paletteOf(theme);
  const { data, error } = useStatuses(agentId);
  const offset = data?.offset ?? 0;
  const status = data?.byAgent.get(agentId);
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: 14, gap: 12 }}
    >
      {error ? <Label color={palette.bad}>{error.message}</Label> : null}
      {!data && !error ? <Label color={palette.muted}>Reading the session…</Label> : null}
      {data && !status?.source ? (
        <Label color={palette.muted}>
          No Claude Code or Codex log for this agent yet. It appears after the first reply.
        </Label>
      ) : null}
      {status?.source === "claude" ? (
        <Card palette={palette} title="Prompt cache">
          {status.clock ? (
            <BigClock palette={palette} clock={status.clock} offset={offset} />
          ) : (
            <Label color={palette.muted}>Nothing cached yet.</Label>
          )}
        </Card>
      ) : null}
      {status?.context ? (
        <Card palette={palette} title="Context window">
          <ContextUsage palette={palette} context={status.context} />
        </Card>
      ) : null}
      {status?.usage && totalTokens(status.usage) > 0 ? (
        <>
          <View style={{ flexDirection: "row" }}>
            <Tile
              palette={palette}
              title="This session"
              usage={status.usage}
              credits={status.source === "codex" && status.models.some(({ priced }) => priced)}
            />
          </View>
          <Card palette={palette} title="Models">
            <ModelTable palette={palette} models={status.models} />
          </Card>
        </>
      ) : null}
      {status?.source ? <LimitsCard palette={palette} offset={offset} only={status.source} /> : null}
    </ScrollView>
  );
}

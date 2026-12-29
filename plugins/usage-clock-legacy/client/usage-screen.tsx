import type { PluginSurfaceProps } from "@getpaseo/plugin";
import type { PaseoAgent } from "@getpaseo/client";
import { memo, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import {
  addUsage,
  EMPTY_USAGE,
  type AgentStatus,
  type Period,
  type Usage,
  type UsageReport,
} from "../contracts.shared";
import { clockColor } from "./clock";
import { MAX_AGENTS, useReport, useStatuses } from "./data";
import { formatPeriod, pillText } from "./format";
import { LimitsCard } from "./limits";
import { openSessions, type Statuses } from "./status-tracker";
import { ticker, useLive } from "./ticker";
import { Card, DayBars, Dot, Label, ModelTable, paletteOf, Tile, type Palette } from "./ui";

const sum = (periods: Period[]): Usage =>
  periods.reduce((total, { usage }) => addUsage(total, usage), EMPTY_USAGE);

type OpenAgent = NonNullable<PluginSurfaceProps["navigation"]>["openAgent"];

function AgentRow({
  palette,
  agent,
  status,
  offset,
  open,
}: {
  palette: Palette;
  agent: PaseoAgent;
  status: AgentStatus;
  offset: number;
  open?: OpenAgent;
}) {
  const { clock } = status;
  const color = useLive(offset, (now) =>
    clock ? clockColor(palette, clock, now) : palette.line,
  );
  const text = useLive(offset, (now) => pillText(status, now));
  return (
    <Pressable
      accessibilityRole={open ? "button" : undefined}
      disabled={!open}
      onPress={() => open?.({ agentId: agent.id })}
      style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
    >
      <Dot color={color} />
      <Label color={palette.text} lines={1} style={{ flex: 1 }}>
        {agent.title ?? agent.cwd}
      </Label>
      <Label color={palette.muted} size={12}>
        {text}
      </Label>
    </Pressable>
  );
}

function AgentsCard({
  palette,
  statuses,
  error,
  open,
}: {
  palette: Palette;
  statuses: Statuses | undefined;
  error: Error | null;
  open?: OpenAgent;
}) {
  const offset = statuses?.offset ?? 0;
  const rowsAt = (now: number) => (statuses ? openSessions(statuses, now) : []);
  // Draws again when a cache going cold changes the order; the rows count down by themselves.
  useLive(offset, (now) =>
    rowsAt(now)
      .map(({ agent }) => agent.id)
      .join(),
  );
  const rows = rowsAt(ticker.now() + offset);
  return (
    <Card palette={palette} title="Open sessions">
      {rows.slice(0, MAX_AGENTS).map(({ agent, status }) => (
        <AgentRow
          key={agent.id}
          palette={palette}
          agent={agent}
          status={status}
          offset={offset}
          open={open}
        />
      ))}
      {rows.length > MAX_AGENTS ? (
        <Label color={palette.muted} size={12}>
          and {rows.length - MAX_AGENTS} more
        </Label>
      ) : null}
      {error ? <Label color={palette.bad}>{error.message}</Label> : null}
      {rows.length === 0 && !error ? (
        <Label color={palette.muted}>
          {statuses ? "No open Claude Code or Codex session has usage yet." : "Reading…"}
        </Label>
      ) : null}
      <Label color={palette.muted} size={11}>
        Claude: time until the prompt cache goes cold · cache hit rate · cost. Codex: tokens first.
      </Label>
    </Card>
  );
}

const Report = memo(function Report({
  palette,
  report,
}: {
  palette: Palette;
  report: UsageReport;
}) {
  const [day, setDay] = useState<string | null>(null);
  const { daily, monthly, scanning, unpriced, skippedFiles, error } = report;
  const month = monthly[monthly.length - 1];
  const shown = daily.find(({ period }) => period === day) ?? month;
  return (
    <>
      {scanning ? (
        <Label color={palette.warn}>
          Reading logs for the first time: {scanning.done} of {scanning.total}. Totals are not
          complete yet.
        </Label>
      ) : null}
      {error ? <Label color={palette.bad}>Could not read the logs: {error}</Label> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
        <Tile palette={palette} title="Today" usage={sum(daily.slice(-1))} />
        <Tile palette={palette} title="Last 7 days" usage={sum(daily.slice(-7))} />
        <Tile palette={palette} title="Last 30 days" usage={sum(daily)} />
        {month ? (
          <Tile palette={palette} title={formatPeriod(month.period)} usage={month.usage} />
        ) : null}
      </View>
      <Card palette={palette} title="Cost per day">
        <DayBars palette={palette} days={daily} selected={day} onSelect={setDay} />
      </Card>
      {shown ? (
        <Card palette={palette} title={`Models, ${formatPeriod(shown.period)}`}>
          <ModelTable palette={palette} models={shown.models} />
        </Card>
      ) : null}
      {unpriced.length > 0 ? (
        <Label color={palette.warn} size={12}>
          No price known for {unpriced.join(", ")}; counted as $0. Add prices in usage-clock.json.
        </Label>
      ) : null}
      {skippedFiles > 0 ? (
        <Label color={palette.warn} size={12}>
          {skippedFiles} log {skippedFiles === 1 ? "file" : "files"} could not be read; see the
          plugin's logs.
        </Label>
      ) : null}
      <Label color={palette.muted} size={11}>
        Costs are estimates at API list prices, not what a subscription charges.
      </Label>
    </>
  );
});

export function UsageScreen({ theme, navigation }: PluginSurfaceProps) {
  const palette = useMemo(() => paletteOf(theme), [theme]);
  const statuses = useStatuses();
  const report = useReport();
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: 16, gap: 12, width: "100%", maxWidth: 860 }}
    >
      <AgentsCard
        palette={palette}
        statuses={statuses.data}
        error={statuses.error}
        open={navigation?.openAgent}
      />
      <LimitsCard palette={palette} offset={statuses.data?.offset ?? 0} />
      {report.data ? <Report palette={palette} report={report.data} /> : null}
      {report.error ? <Label color={palette.bad}>{report.error.message}</Label> : null}
      {!report.data && !report.error ? <Label color={palette.muted}>Reading logs…</Label> : null}
    </ScrollView>
  );
}

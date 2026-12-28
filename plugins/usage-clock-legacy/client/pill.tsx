import type { PluginClientContext, PluginComposerPillProps } from "@getpaseo/plugin";
import { useSyncExternalStore } from "react";
import { clockColor, contextColor } from "./clock";
import { useNow } from "./data";
import { cacheChipText, chipLimits, limitsChipText, sessionChipText } from "./format";
import { leftColor } from "./limits";
import { pillStore, syncPills, type PillState } from "./pill-sync";
import { Dot, Label, paletteOf, type Palette } from "./ui";

function usePillState({ theme, agentId }: PluginComposerPillProps) {
  const read = () => pillStore.get(agentId);
  const state = useSyncExternalStore(pillStore.subscribe, read, read);
  return { palette: paletteOf(theme), state };
}

function CachePill(props: PluginComposerPillProps) {
  const { palette, state } = usePillState(props);
  const now = useNow(state?.offset);
  if (!state) return null;
  const { clock, context } = state.status;
  return (
    <>
      {clock ? <Dot color={clockColor(palette, clock, now)} size={7} /> : null}
      <Label color={contextColor(palette, context)} size={12} lines={1}>
        {cacheChipText(state.status, now)}
      </Label>
    </>
  );
}

function SessionPill(props: PluginComposerPillProps) {
  const { palette, state } = usePillState(props);
  if (!state) return null;
  return (
    <Label color={palette.muted} size={12} lines={1}>
      {sessionChipText(state.status)}
    </Label>
  );
}

/** Muted until one of the limits or the balance runs low. */
function limitsColor(palette: Palette, limits: NonNullable<PillState["limits"]>, now: number) {
  const lefts = chipLimits(limits, now).map((limit) => limit.left);
  // An empty balance only matters when no plan limit has room left instead.
  if (lefts.length === 0 && limits.balances.some(({ remaining }) => remaining === 0)) {
    return palette.bad;
  }
  const color = leftColor(palette, Math.min(1, ...lefts));
  return color === palette.good ? palette.muted : color;
}

function LimitsPill(props: PluginComposerPillProps) {
  const { palette, state } = usePillState(props);
  const now = useNow(state?.offset);
  if (!state?.limits) return null;
  return (
    <Label color={limitsColor(palette, state.limits, now)} size={12} lines={1}>
      {limitsChipText(state.limits, now)}
    </Label>
  );
}

export const contributePills = (client: PluginClientContext) =>
  syncPills(client, { cache: CachePill, session: SessionPill, limits: LimitsPill });

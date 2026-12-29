import type { PluginClientContext, PluginComposerPillProps } from "@getpaseo/plugin";
import { useEffect, useSyncExternalStore } from "react";
import { clockColor, contextColor } from "./clock";
import { cacheChipText, chipLimits, limitsChipText, sessionChipText } from "./format";
import { leftColor } from "./limits";
import { pillStore, syncPills, type PillState } from "./pill-sync";
import { ticker } from "./ticker";
import { Dot, Label, paletteOf, type Palette } from "./ui";

function subscribe(listener: () => void): () => void {
  const stops = [pillStore.subscribe(listener), ticker.subscribe(listener)];
  return () => stops.forEach((stop) => stop());
}

/** A text or color of a chip; it is only drawn again when that changes, not every second. */
function useChip(
  agentId: string,
  select: (state: PillState, now: number) => string | null,
): string | null {
  const read = () => {
    const state = pillStore.get(agentId);
    return state ? select(state, ticker.now() + state.offset) : null;
  };
  return useSyncExternalStore(subscribe, read, read);
}

/** Tells that the agent is on screen. */
const useWatch = (agentId: string) => useEffect(() => pillStore.watch(agentId), [agentId]);

function CachePill({ theme, agentId }: PluginComposerPillProps) {
  const palette = paletteOf(theme);
  useWatch(agentId);
  const text = useChip(agentId, ({ status }, now) => cacheChipText(status, now));
  const color = useChip(agentId, ({ status }) => contextColor(palette, status.context));
  const dot = useChip(agentId, ({ status: { clock } }, now) =>
    clock ? clockColor(palette, clock, now) : null,
  );
  if (text === null) return null;
  return (
    <>
      {dot ? <Dot color={dot} size={7} /> : null}
      <Label color={color ?? palette.muted} size={12} lines={1}>
        {text}
      </Label>
    </>
  );
}

function SessionPill({ theme, agentId }: PluginComposerPillProps) {
  useWatch(agentId);
  const text = useChip(agentId, ({ status }) => sessionChipText(status));
  if (text === null) return null;
  return (
    <Label color={paletteOf(theme).muted} size={12} lines={1}>
      {text}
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

function LimitsPill({ theme, agentId }: PluginComposerPillProps) {
  const palette = paletteOf(theme);
  useWatch(agentId);
  const text = useChip(agentId, ({ limits }, now) => limitsChipText(limits, now));
  const color = useChip(agentId, ({ limits }, now) =>
    limits ? limitsColor(palette, limits, now) : null,
  );
  if (text === null) return null;
  return (
    <Label color={color ?? palette.muted} size={12} lines={1}>
      {text}
    </Label>
  );
}

export const contributePills = (client: PluginClientContext) =>
  syncPills(client, { cache: CachePill, session: SessionPill, limits: LimitsPill });

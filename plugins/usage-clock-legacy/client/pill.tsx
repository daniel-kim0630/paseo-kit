import type { PluginClientContext, PluginComposerPillProps } from "@getpaseo/plugin";
import { useSyncExternalStore } from "react";
import { clockColor } from "./clock";
import { useNow } from "./data";
import { pillText } from "./format";
import { pillStore, syncPills } from "./pill-sync";
import { Dot, Label, paletteOf } from "./ui";

function Pill({ theme, agentId }: PluginComposerPillProps) {
  const read = () => pillStore.get(agentId);
  const state = useSyncExternalStore(pillStore.subscribe, read, read);
  const now = useNow(state?.offset);
  if (!state) return null;
  const palette = paletteOf(theme);
  const { clock } = state.status;
  return (
    <>
      {clock ? <Dot color={clockColor(palette, clock, now)} size={7} /> : null}
      <Label color={palette.muted} size={12} lines={1}>
        {pillText(state.status, now)}
      </Label>
    </>
  );
}

export const contributePills = (client: PluginClientContext) => syncPills(client, Pill);

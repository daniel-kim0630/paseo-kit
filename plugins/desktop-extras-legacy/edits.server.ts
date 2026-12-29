import type { PluginHandlerContext } from "@getpaseo/plugin";
import type { EditsInput, EditsResult } from "./edits.shared";
import { EditsReader } from "./server/edits/reader";

const reader = new EditsReader();

export function readEdits(
  input: EditsInput,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
): Promise<EditsResult> {
  return reader.read(input, (options) => paseo.agents.ref(input.agentId).timeline.refetch(options));
}

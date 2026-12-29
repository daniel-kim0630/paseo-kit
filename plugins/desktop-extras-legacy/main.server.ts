import type { PluginHandlerContext } from "@getpaseo/plugin";
import type { OpenLinkInput, OpenLinkResult } from "./contracts.shared";
import { launch, mayOpen } from "./server/launch";
import { locate } from "./server/locate";

type Paseo = PluginHandlerContext["paseo"];

async function workingDirectory(input: OpenLinkInput, paseo: Paseo): Promise<string | undefined> {
  if (input.cwd) return input.cwd;
  if (input.agentId) return (await paseo.agents.ref(input.agentId).refresh())?.agent.cwd;
  if (!input.workspaceId) return undefined;
  return (await paseo.workspaces.ref(input.workspaceId).refresh())?.workspaceDirectory;
}

export async function openLink(
  input: OpenLinkInput,
  { paseo }: { paseo: Paseo },
): Promise<OpenLinkResult> {
  const { platform } = process;
  if (platform !== "win32" && platform !== "darwin") return { status: "unsupported" };
  try {
    const target = await locate(input.href, await workingDirectory(input, paseo), platform);
    if (!target) return { status: "missing" };
    const { path } = target;
    const allowed = input.action === "reveal" || (await mayOpen(target, platform));
    await launch(allowed ? input.action : "reveal", target, platform);
    return { status: allowed ? "done" : "revealed-instead", path };
  } catch (error) {
    return { status: "failed", message: error instanceof Error ? error.message : String(error) };
  }
}

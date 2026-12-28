import type { PluginClientContext, PluginComposerPillContribution } from "@getpaseo/plugin";
import { agentStatusRpc, type AgentStatus } from "../contracts.shared";
import { listAgents, readStatuses } from "./data";
import { pillText } from "./format";

const SYNC_MS = 30_000;
/** A running turn sends many updates; one look a few seconds after the first is enough. */
const SETTLE_MS = 2_000;

export interface PillState {
  status: AgentStatus;
  offset: number;
}

const states = new Map<string, PillState>();
const listeners = new Set<() => void>();

export const pillStore = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  get: (agentId: string) => states.get(agentId),
};

/** Keeps one pill on the composer of every agent that has usage. Returns the cleanup. */
export function syncPills(
  client: Pick<PluginClientContext, "paseo" | "rpc" | "addComposerPill" | "openPanel">,
  Component: PluginComposerPillContribution["Component"],
): () => void {
  const pills = new Map<string, { workspaceId: string; remove: () => unknown }>();
  let stopped = false;
  let running = false;
  let again = false;
  let pending: ReturnType<typeof setTimeout> | null = null;

  function drop(agentId: string): void {
    void pills.get(agentId)?.remove();
    pills.delete(agentId);
    states.delete(agentId);
  }

  async function sync(): Promise<void> {
    const { agents, byAgent, offset } = await readStatuses(
      await listAgents(client.paseo),
      (input) => client.rpc(agentStatusRpc, input),
    );
    if (stopped) return;
    const wanted = new Set<string>();
    for (const { id: agentId, workspaceId } of agents) {
      const status = byAgent.get(agentId);
      if (!workspaceId || !status || !pillText(status, Date.now())) continue;
      wanted.add(agentId);
      states.set(agentId, { status, offset });
      if (pills.get(agentId)?.workspaceId === workspaceId) continue;
      void pills.get(agentId)?.remove();
      const remove = client.addComposerPill({
        // Ids are unique per plugin, not per agent.
        id: `usage-${agentId.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`,
        title: "Usage & cache clock",
        workspaceId,
        agentId,
        Component,
        onPress: () => client.openPanel("session", { workspaceId, agentId }),
      });
      pills.set(agentId, { workspaceId, remove });
    }
    for (const agentId of [...pills.keys()]) if (!wanted.has(agentId)) drop(agentId);
    for (const listener of listeners) listener();
  }

  async function run(): Promise<void> {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await sync();
    } catch (error) {
      // Offline or reloading: the pills keep counting down, and the next round tries again.
      if (!stopped) console.warn("[usage-clock] Could not update the composer pills", error);
    } finally {
      running = false;
    }
    if (again) {
      again = false;
      soon();
    }
  }

  function soon(): void {
    if (stopped) return;
    pending ??= setTimeout(() => {
      pending = null;
      void run();
    }, SETTLE_MS);
  }

  const unsubscribe = client.paseo.agents.subscribe(soon);
  const timer = setInterval(() => void run(), SYNC_MS);
  void run();
  return () => {
    stopped = true;
    unsubscribe();
    clearInterval(timer);
    if (pending) clearTimeout(pending);
    for (const agentId of [...pills.keys()]) drop(agentId);
  };
}

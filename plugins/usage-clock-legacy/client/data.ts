import { usePaseo, useRpc } from "@getpaseo/plugin";
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  agentStatusRpc,
  limitsRpc,
  usageReportRpc,
  type AgentStatus,
  type AgentStatusInput,
} from "../contracts.shared";

const STATUS_INTERVAL_MS = 10_000;

/** The current time, every second. `offset` turns it into the daemon's. */
export function useNow(offset = 0): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now + offset;
}

/**
 * What the daemon needs to find an agent's log. The app looks agents up because Paseo 0.5 and 0.6
 * hide agents of custom providers from a plugin's daemon side.
 */
export function statusInput(agent: PaseoAgent): AgentStatusInput["agents"][number] {
  const session = agent.persistence;
  return {
    agentId: agent.id,
    sessionId: session?.nativeHandle || session?.sessionId || agent.runtimeInfo?.sessionId || null,
    model: agent.model ?? agent.runtimeInfo?.model ?? null,
  };
}

/** Open agents, the last active ones first. */
export async function listAgents(paseo: PaseoApi, limit = 100): Promise<PaseoAgent[]> {
  const { entries } = await paseo.agents.list({
    page: { limit },
    sort: [{ key: "updated_at", direction: "desc" }],
  });
  return entries.map(({ agent }) => agent).filter((agent) => !agent.archivedAt);
}

export interface Statuses {
  agents: PaseoAgent[];
  byAgent: Map<string, AgentStatus>;
  /** Daemon clock minus this device's. */
  offset: number;
}

type ReadStatus = (input: AgentStatusInput) => Promise<{ now: number; agents: AgentStatus[] }>;

export async function readStatuses(agents: PaseoAgent[], read: ReadStatus): Promise<Statuses> {
  if (agents.length === 0) return { agents, byAgent: new Map(), offset: 0 };
  const sentAt = Date.now();
  const answer = await read({ agents: agents.map(statusInput) });
  const receivedAt = Date.now();
  const offset = answer.now - receivedAt;
  return {
    agents,
    byAgent: new Map(answer.agents.map((status) => [status.agentId, status])),
    // Within the round trip the clocks cannot be told apart, so they count as equal.
    offset: Math.abs(offset) <= receivedAt - sentAt + 1000 ? 0 : offset,
  };
}

/** Statuses of all open agents, or of one. */
export function useStatuses(agentId?: string) {
  const paseo = usePaseo();
  const read = useRpc(agentStatusRpc);
  return useQuery({
    queryKey: ["statuses", agentId ?? "all"],
    queryFn: async () => {
      if (!agentId) return readStatuses(await listAgents(paseo), read);
      // Not from the list: an older agent may not be on its first page.
      const found = await paseo.agents.ref(agentId).refresh();
      return readStatuses(found ? [found.agent] : [], read);
    },
    refetchInterval: STATUS_INTERVAL_MS,
    placeholderData: keepPreviousData,
  });
}

export function useReport() {
  const read = useRpc(usageReportRpc);
  return useQuery({
    queryKey: ["report"],
    queryFn: () => read({}),
    refetchInterval: ({ state }) => (state.data?.scanning ? 1000 : 60_000),
  });
}

export function useLimits(only?: "claude" | "codex") {
  const read = useRpc(limitsRpc);
  const queries = useQueryClient();
  const key = ["limits", only ?? "all"] as const;
  const query = useQuery({
    queryKey: key,
    queryFn: () => read(only ? { only } : {}),
    refetchInterval: ({ state }) =>
      state.data?.claude.refreshing || state.data?.codex.refreshing ? 2000 : 60_000,
  });
  return {
    ...query,
    refresh: async () =>
      queries.setQueryData(key, await read(only ? { refresh: true, only } : { refresh: true })),
  };
}

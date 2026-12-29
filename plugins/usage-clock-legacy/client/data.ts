import { usePaseo, useRpc } from "@getpaseo/plugin";
import {
  focusManager,
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { agentStatusRpc, limitsRpc, usageReportRpc } from "../contracts.shared";
import { listAgents, openSessions, SETTLE_MS, StatusTracker } from "./status-tracker";

/** Rows on the usage screen. */
export const MAX_AGENTS = 12;

/** Budget, limits and report. */
export const SLOW_MS = 60_000;
/** While the daemon is still working something out. */
export const REFRESHING_MS = 5_000;
const SCANNING_MS = 2_000;
/** Opening a view or coming back to the window does not ask again for what is this new. */
const FRESH_MS = SLOW_MS - 5_000;

/**
 * Statuses of all open agents, or of one. React Query stops the polling while the window is hidden
 * and looks again when it is back.
 */
export function useStatuses(agentId?: string) {
  const paseo = usePaseo();
  const rpc = useRpc(agentStatusRpc);
  const read = useRef(rpc);
  read.current = rpc;
  const { tracker, visible } = useMemo(() => {
    const tracker = new StatusTracker({
      only: agentId,
      load: async () => {
        if (!agentId) return listAgents(paseo);
        // Not from the list: an older agent may not be on its first page.
        const found = await paseo.agents.ref(agentId).refresh();
        return found ? [found.agent] : [];
      },
      read: (input) => read.current(input),
    });
    const visible = () =>
      new Set(
        agentId
          ? [agentId]
          : openSessions(tracker.last, Date.now() + tracker.last.offset)
              .slice(0, MAX_AGENTS)
              .map(({ agent }) => agent.id),
      );
    return { tracker, visible };
  }, [paseo, agentId]);
  const query = useQuery({
    queryKey: ["statuses", agentId ?? "all"],
    queryFn: () => tracker.sync(visible()),
    refetchInterval: () => tracker.wakeIn(visible()),
    // The tracker returns the same object when nothing changed.
    structuralSharing: false,
    placeholderData: keepPreviousData,
  });
  const { data, error, refetch } = query;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = paseo.agents.subscribe((update) => {
      if (!tracker.apply(update) || timer || !focusManager.isFocused()) return;
      timer = setTimeout(() => {
        timer = null;
        if (!focusManager.isFocused()) return;
        void refetch({ cancelRefetch: false });
      }, SETTLE_MS);
    });
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, [paseo, tracker, refetch]);
  return { data, error };
}

export function useReport() {
  const read = useRpc(usageReportRpc);
  const { data, error } = useQuery({
    queryKey: ["report"],
    queryFn: () => read({}),
    refetchInterval: ({ state }) => (state.data?.scanning ? SCANNING_MS : SLOW_MS),
    staleTime: FRESH_MS,
  });
  return { data, error };
}

export function useLimits(only?: "claude" | "codex") {
  const read = useRpc(limitsRpc);
  const queries = useQueryClient();
  const key = ["limits", only ?? "all"] as const;
  // Only what is used: passing the whole query on would draw again for every request.
  const { data, error } = useQuery({
    queryKey: key,
    queryFn: () => read(only ? { only } : {}),
    refetchInterval: ({ state }) =>
      state.data?.claude.refreshing || state.data?.codex.refreshing ? REFRESHING_MS : SLOW_MS,
    staleTime: FRESH_MS,
  });
  return {
    data,
    error,
    refresh: async () =>
      queries.setQueryData(key, await read(only ? { refresh: true, only } : { refresh: true })),
  };
}

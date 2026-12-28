import type { PluginClientContext, PluginComposerPillContribution } from "@getpaseo/plugin";
import {
  agentStatusRpc,
  limitsRpc,
  type AgentStatus,
  type ProviderLimits,
} from "../contracts.shared";
import { listAgents, readStatuses, type Statuses } from "./data";
import { cacheChipText, limitsChipText, sessionChipText } from "./format";

const SYNC_MS = 30_000;
/** A running turn sends many updates; one look a few seconds after the first is enough. */
const SETTLE_MS = 2_000;
/** While the daemon is still working the limits out. */
const REFRESHING_MS = 5_000;

type Source = NonNullable<AgentStatus["source"]>;

export interface PillState {
  status: AgentStatus;
  offset: number;
  limits: ProviderLimits | null;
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

/** The chips of one agent, in the order they stand on the composer. */
const CHIPS = [
  {
    chip: "cache",
    title: "Cache clock & context window",
    text: ({ status }: PillState, now: number) => cacheChipText(status, now),
  },
  {
    chip: "session",
    title: "Session cache hit rate & cost",
    text: ({ status }: PillState) => sessionChipText(status),
  },
  {
    chip: "limits",
    title: "Plan limits & balance",
    text: ({ limits }: PillState, now: number) => limitsChipText(limits, now),
  },
] as const;

type Chip = (typeof CHIPS)[number]["chip"];

/**
 * Keeps up to three chips on the composer of every agent that has something to show. Returns the
 * cleanup.
 */
export function syncPills(
  client: Pick<
    PluginClientContext,
    "paseo" | "rpc" | "addComposerPill" | "openPanel" | "openSurface"
  >,
  components: Record<Chip, PluginComposerPillContribution["Component"]>,
): () => void {
  const pills = new Map<
    string,
    { workspaceId: string; chips: string; removers: (() => unknown)[] }
  >();
  const limits = new Map<Source, ProviderLimits>();
  let limitsAskedAt = 0;
  let stopped = false;
  let running = false;
  let again = false;
  let pending: ReturnType<typeof setTimeout> | null = null;

  function removeChips(agentId: string): void {
    for (const remove of pills.get(agentId)?.removers ?? []) void remove();
    pills.delete(agentId);
  }

  function drop(agentId: string): void {
    removeChips(agentId);
    states.delete(agentId);
  }

  function show({ agents, byAgent, offset }: Statuses): Set<Source> {
    const sources = new Set<Source>();
    const wanted = new Set<string>();
    for (const { id: agentId, workspaceId } of agents) {
      const status = byAgent.get(agentId);
      if (!workspaceId || !status?.source) continue;
      const state = { status, offset, limits: limits.get(status.source) ?? null };
      const now = Date.now() + offset;
      // The plan's limits alone do not make a session worth showing.
      if (!cacheChipText(status, now) && !sessionChipText(status)) continue;
      sources.add(status.source);
      wanted.add(agentId);
      states.set(agentId, state);
      const shown = CHIPS.filter(({ text }) => text(state, now) !== null);
      const chips = shown.map(({ chip }) => chip).join();
      const known = pills.get(agentId);
      if (known?.workspaceId === workspaceId && known.chips === chips) continue;
      // The composer keeps the order of adding, so a change adds all of them again.
      removeChips(agentId);
      const removers = shown.map(({ chip, title }) =>
        client.addComposerPill({
          // Ids are unique per plugin, not per agent.
          id: `usage-${chip}-${agentId.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`,
          title,
          workspaceId,
          agentId,
          Component: components[chip],
          onPress: () =>
            chip === "limits"
              ? client.openSurface("usage")
              : client.openPanel("session", { workspaceId, agentId }),
        }),
      );
      pills.set(agentId, { workspaceId, chips, removers });
    }
    for (const agentId of new Set([...pills.keys(), ...states.keys()])) {
      if (!wanted.has(agentId)) drop(agentId);
    }
    for (const listener of listeners) listener();
    return sources;
  }

  /**
   * Whether new limits came in. Asks without `refresh`, so the daemon alone decides when to run
   * `claude -p /usage`, and only for agents in use.
   */
  async function readLimits(sources: Set<Source>): Promise<boolean> {
    const wanted = [...sources];
    if (wanted.length === 0) return false;
    const refreshing = wanted.some((source) => limits.get(source)?.refreshing);
    const age = Date.now() - limitsAskedAt;
    const isKnown = wanted.every((source) => limits.has(source));
    // Agent updates come every few seconds during a turn; limits do not change that fast.
    if (isKnown && age < (refreshing ? REFRESHING_MS : SYNC_MS) - 500) return false;
    if (!isKnown && age < SETTLE_MS) return false;
    limitsAskedAt = Date.now();
    const answer = await client.rpc(limitsRpc, wanted.length === 1 ? { only: wanted[0] } : {});
    for (const source of wanted) limits.set(source, answer[source]);
    return true;
  }

  async function sync(): Promise<void> {
    const statuses = await readStatuses(await listAgents(client.paseo), (input) =>
      client.rpc(agentStatusRpc, input),
    );
    if (stopped) return;
    // The first two chips do not wait for the limits.
    const sources = show(statuses);
    const isNew = await readLimits(sources);
    if (stopped) return;
    if (isNew) show(statuses);
    if ([...sources].some((source) => limits.get(source)?.refreshing)) soon(REFRESHING_MS);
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

  function soon(delay = SETTLE_MS): void {
    if (stopped) return;
    pending ??= setTimeout(() => {
      pending = null;
      void run();
    }, delay);
  }

  const unsubscribe = client.paseo.agents.subscribe(() => soon());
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

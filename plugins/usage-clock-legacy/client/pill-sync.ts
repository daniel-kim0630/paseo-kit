import type { PluginClientContext, PluginComposerPillContribution } from "@getpaseo/plugin";
import { focusManager } from "@tanstack/react-query";
import {
  agentStatusRpc,
  limitsRpc,
  type AgentStatus,
  type ProviderLimits,
} from "../contracts.shared";
import { cacheChipText, limitsChipText, sessionChipText } from "./format";
import {
  ACTIVE_MS,
  isRunning,
  listAgents,
  SETTLE_MS,
  StatusTracker,
  type Statuses,
} from "./status-tracker";

/** Limits and the monthly budget. */
const LIMITS_MS = 60_000;
/** While the daemon is still working the limits out. */
const REFRESHING_MS = 5_000;
/** The three chips of an agent appear one after the other. */
const APPEAR_MS = 100;

type Source = NonNullable<AgentStatus["source"]>;

export interface PillState {
  status: AgentStatus;
  offset: number;
  limits: ProviderLimits | null;
}

const states = new Map<string, PillState>();
const listeners = new Set<() => void>();
/** Agents whose chips are on screen, with the number of chips. */
const watched = new Map<string, number>();
const watchListeners = new Set<() => void>();

export const pillStore = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  get: (agentId: string) => states.get(agentId),
  /** Called by a chip while it is on screen, which makes its agent an active one. */
  watch(agentId: string) {
    const count = watched.get(agentId) ?? 0;
    watched.set(agentId, count + 1);
    if (count === 0) for (const listener of watchListeners) listener();
    return () => {
      const left = (watched.get(agentId) ?? 1) - 1;
      if (left > 0) watched.set(agentId, left);
      else watched.delete(agentId);
    };
  },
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
  const tracker = new StatusTracker({
    load: () => listAgents(client.paseo),
    read: (input) => client.rpc(agentStatusRpc, input),
  });
  const limits = new Map<Source, { value: ProviderLimits | null; askedAt: number }>();
  /** The agents with chips. */
  const shownAgents = new Map<string, { source: Source; running: boolean }>();
  let stopped = false;
  let running = false;
  /** Whether the last round got as far as the limits. */
  let synced = false;
  let complained = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerAt = 0;

  function removeChips(agentId: string): void {
    for (const remove of pills.get(agentId)?.removers ?? []) void remove();
    pills.delete(agentId);
  }

  function drop(agentId: string): void {
    removeChips(agentId);
    shownAgents.delete(agentId);
    states.delete(agentId);
  }

  function show({ agents, byAgent, offset }: Statuses): void {
    const wanted = new Set<string>();
    let changed = false;
    for (const agent of agents) {
      const { id: agentId, workspaceId } = agent;
      const status = byAgent.get(agentId);
      if (!workspaceId || !status?.source) continue;
      const state = { status, offset, limits: limits.get(status.source)?.value ?? null };
      const now = Date.now() + offset;
      // The plan's limits alone do not make a session worth showing.
      if (!cacheChipText(status, now) && !sessionChipText(status)) continue;
      wanted.add(agentId);
      shownAgents.set(agentId, { source: status.source, running: isRunning(agent) });
      const before = states.get(agentId);
      if (
        before?.status !== status ||
        before.offset !== offset ||
        before.limits !== state.limits
      ) {
        states.set(agentId, state);
        changed = true;
      }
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
      if (wanted.has(agentId)) continue;
      drop(agentId);
      changed = true;
    }
    if (changed) for (const listener of listeners) listener();
  }

  /** When to ask for the limits of each source again. Those of idle sessions can wait. */
  function limitsDue(): Map<Source, number> {
    const due = new Map<Source, number>();
    for (const [agentId, { source, running: isBusy }] of shownAgents) {
      const known = limits.get(source);
      if (!known) due.set(source, 0);
      else if (!known.value) due.set(source, known.askedAt + ACTIVE_MS);
      else if (known.value.refreshing) due.set(source, known.askedAt + REFRESHING_MS);
      else if (isBusy || watched.has(agentId)) due.set(source, known.askedAt + LIMITS_MS);
    }
    return due;
  }

  /**
   * Whether new limits came in. Asks without `refresh`, so the daemon alone decides when to run
   * `claude -p /usage`.
   */
  async function readLimits(): Promise<boolean> {
    const askedAt = Date.now();
    const wanted = [...limitsDue()].filter(([, at]) => at <= askedAt).map(([source]) => source);
    if (wanted.length === 0) return false;
    for (const source of wanted) {
      limits.set(source, { value: limits.get(source)?.value ?? null, askedAt });
    }
    const answer = await client.rpc(limitsRpc, wanted.length === 1 ? { only: wanted[0] } : {});
    let isNew = false;
    for (const source of wanted) {
      const before = limits.get(source)?.value ?? null;
      if (JSON.stringify(before) === JSON.stringify(answer[source])) continue;
      limits.set(source, { value: answer[source], askedAt });
      isNew = true;
    }
    return isNew;
  }

  async function sync(): Promise<void> {
    synced = false;
    const statuses = await tracker.sync(watched);
    synced = true;
    if (stopped) return;
    // The first two chips do not wait for the limits.
    show(statuses);
    if ((await readLimits()) && !stopped) show(statuses);
  }

  async function run(): Promise<void> {
    // Nobody sees the chips of a hidden window; `onFocus` runs this again.
    if (stopped || running || !focusManager.isFocused()) return;
    running = true;
    try {
      await sync();
      complained = false;
    } catch (error) {
      // Offline or reloading: the pills keep counting down, and the next round tries again.
      if (!stopped && !complained) {
        console.warn("[usage-clock] Could not update the composer pills", error);
      }
      complained = true;
    } finally {
      running = false;
    }
    const limitsIn = Math.min(...limitsDue().values()) - Date.now();
    const statusesIn = tracker.wakeIn(watched);
    // The statuses come first in every round, so after a failure the limits wait for them.
    soon(synced ? Math.min(limitsIn, statusesIn) : statusesIn);
  }

  /** Runs after `delay`, or earlier when that was planned already. */
  function soon(delay: number): void {
    if (stopped || !focusManager.isFocused()) return;
    const at = Date.now() + delay;
    if (timer) {
      if (timerAt <= at) return;
      clearTimeout(timer);
    }
    timerAt = at;
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, delay);
  }

  function pause(): void {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  const onWatch = () => soon(APPEAR_MS);
  watchListeners.add(onWatch);
  const unsubscribe = client.paseo.agents.subscribe((update) => {
    // Also while hidden, to know what to read later.
    if (tracker.apply(update)) soon(SETTLE_MS);
  });
  const unsubscribeFocus = focusManager.subscribe((isFocused) => {
    if (isFocused) void run();
    else pause();
  });
  void run();
  return () => {
    stopped = true;
    watchListeners.delete(onWatch);
    unsubscribe();
    unsubscribeFocus();
    pause();
    for (const agentId of [...pills.keys()]) drop(agentId);
  };
}

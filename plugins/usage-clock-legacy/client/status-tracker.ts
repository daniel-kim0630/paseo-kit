import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { AgentStatus, AgentStatusInput } from "../contracts.shared";
import { liveState, pillText } from "./format";

/** Running sessions and those on screen. */
export const ACTIVE_MS = 10_000;
/** The rest, whose logs hardly change; a turn that starts or ends is noticed by itself. */
export const IDLE_MS = 5 * 60_000;
/** The list of agents, which updates keep current in between. */
export const DIRECTORY_MS = 60_000;
/** One look a few seconds after an agent changed is enough: changes come in bursts. */
export const SETTLE_MS = 2_000;
/** Timers may fire a little early. */
const SLACK_MS = 250;
const MIN_WAKE_MS = 1_000;
/** The daemon side accepts up to 200. */
const MAX_PER_REQUEST = 100;

export type AgentUpdate = Parameters<Parameters<PaseoApi["agents"]["subscribe"]>[0]>[0];
type ReadStatus = (input: AgentStatusInput) => Promise<{ now: number; agents: AgentStatus[] }>;

export interface Statuses {
  /** The last active ones first. */
  agents: PaseoAgent[];
  byAgent: Map<string, AgentStatus>;
  /** Daemon clock minus this device's. */
  offset: number;
}

export const isRunning = ({ status }: PaseoAgent): boolean =>
  status === "running" || status === "initializing";

/**
 * What the daemon needs to find an agent's log. The app looks agents up because Paseo 0.5 and 0.6
 * hide agents of custom providers from a plugin's daemon side.
 */
function statusInput(agent: PaseoAgent): AgentStatusInput["agents"][number] {
  const session = agent.persistence;
  return {
    agentId: agent.id,
    sessionId: session?.nativeHandle || session?.sessionId || agent.runtimeInfo?.sessionId || null,
    model: agent.model ?? agent.runtimeInfo?.model ?? null,
  };
}

/** Changes when an agent is worth another look before its time. A running turn alone is not. */
function keyOf(agent: PaseoAgent): string {
  const { sessionId, model } = statusInput(agent);
  const activity = isRunning(agent) ? null : agent.updatedAt;
  return JSON.stringify([sessionId, model, agent.workspaceId, agent.status, activity]);
}

/** Open agents, the last active ones first. */
export async function listAgents(paseo: PaseoApi, limit = 100): Promise<PaseoAgent[]> {
  const { entries } = await paseo.agents.list({
    page: { limit },
    sort: [{ key: "updated_at", direction: "desc" }],
  });
  return entries.map(({ agent }) => agent).filter((agent) => !agent.archivedAt);
}

/** Sessions with usage: warm caches first, the next to expire on top, then by last activity. */
export function openSessions(
  { agents, byAgent }: Statuses,
  now: number,
): { agent: PaseoAgent; status: AgentStatus }[] {
  const urgency = ({ clock }: AgentStatus) =>
    clock && liveState(clock, now) === "warm" ? clock.expiresAt : Infinity;
  return agents
    .flatMap((agent) => {
      const status = byAgent.get(agent.id);
      return status && pillText(status, now) ? [{ agent, status }] : [];
    })
    .sort((a, b) => {
      const [first, second] = [urgency(a.status), urgency(b.status)];
      return first === second ? 0 : first - second;
    });
}

/** A `Set` of agent ids, or anything else that knows whether one is in it. */
export interface AgentSet {
  has(agentId: string): boolean;
}

interface Entry {
  /** `keyOf` the agent when it was read. */
  key: string;
  readAt: number;
  status: AgentStatus | null;
}

/**
 * Knows the status of the open agents and asks the daemon only about those that are due. It has no
 * timer: its owner calls `sync` after `wakeIn`, or sooner when `apply` says so.
 */
export class StatusTracker {
  last: Statuses = { agents: [], byAgent: new Map(), offset: 0 };
  private agents = new Map<string, PaseoAgent>();
  private entries = new Map<string, Entry>();
  private loadedAt = -Infinity;
  private failedAt = -Infinity;
  private offset = 0;
  /** What is on show in `last`, to tell whether it changed. */
  private shown = "";
  /** Updates that came in while the list was on its way, which may not have them yet. */
  private missed: AgentUpdate[] | null = null;
  private syncing: Promise<Statuses> | null = null;

  private readonly source: { load(): Promise<PaseoAgent[]>; read: ReadStatus; only?: string };

  constructor(source: { load(): Promise<PaseoAgent[]>; read: ReadStatus; only?: string }) {
    this.source = source;
  }

  /** Takes over an update of an agent; whether it is worth a `sync` soon. */
  apply(update: AgentUpdate): boolean {
    this.missed?.push(update);
    if (update?.kind === "remove") return this.remove(update.agentId);
    if (update?.kind !== "upsert") {
      // Not a form known here; the list will tell.
      this.loadedAt = -Infinity;
      return true;
    }
    const { agent } = update;
    if (this.source.only !== undefined && agent.id !== this.source.only) return false;
    if (agent.archivedAt) return this.remove(agent.id);
    this.agents.set(agent.id, agent);
    return this.entries.get(agent.id)?.key !== keyOf(agent);
  }

  private remove(agentId: string): boolean {
    this.entries.delete(agentId);
    return this.agents.delete(agentId);
  }

  private intervalOf(agent: PaseoAgent, visible: AgentSet): number {
    return isRunning(agent) || visible.has(agent.id) ? ACTIVE_MS : IDLE_MS;
  }

  /** Milliseconds until something is due. */
  wakeIn(visible: AgentSet): number {
    const now = Date.now();
    let at = this.loadedAt + DIRECTORY_MS;
    for (const agent of this.agents.values()) {
      const entry = this.entries.get(agent.id);
      const isCurrent = entry?.key === keyOf(agent);
      at = Math.min(at, isCurrent ? entry.readAt + this.intervalOf(agent, visible) : now);
    }
    // Offline or reloading: no hurry.
    at = Math.max(at, this.failedAt + ACTIVE_MS);
    return Math.max(MIN_WAKE_MS, at - now);
  }

  /** Reads what is due. Returns the same object as before when nothing changed. */
  sync(visible: AgentSet): Promise<Statuses> {
    this.syncing ??= this.readDue(visible)
      .then(() => {
        this.failedAt = -Infinity;
        return this.publish();
      })
      .catch((error) => {
        this.failedAt = Date.now();
        throw error;
      })
      .finally(() => {
        this.syncing = null;
      });
    return this.syncing;
  }

  private async load(): Promise<void> {
    const startedAt = Date.now();
    this.missed = [];
    try {
      const agents = await this.source.load();
      const missed = this.missed;
      this.missed = null;
      this.agents = new Map(agents.map((agent) => [agent.id, agent]));
      this.loadedAt = startedAt;
      for (const update of missed) this.apply(update);
      for (const agentId of this.entries.keys()) {
        if (!this.agents.has(agentId)) this.entries.delete(agentId);
      }
    } finally {
      this.missed = null;
    }
  }

  private async readDue(visible: AgentSet): Promise<void> {
    if (Date.now() - this.loadedAt >= DIRECTORY_MS - SLACK_MS) await this.load();
    const now = Date.now();
    const candidates = [...this.agents.values()].map((agent) => {
      const key = keyOf(agent);
      const entry = this.entries.get(agent.id);
      const age = entry?.key === key ? now - entry.readAt : Infinity;
      return { agent, key, age, interval: this.intervalOf(agent, visible) };
    });
    if (!candidates.some(({ age, interval }) => age >= interval - SLACK_MS)) return;
    // Active agents that are due soon come along, so all of them end up sharing one request.
    const due = candidates.filter(
      ({ age, interval }) => age >= (interval === ACTIVE_MS ? ACTIVE_MS / 2 : interval - SLACK_MS),
    );
    for (let from = 0; from < due.length; from += MAX_PER_REQUEST) {
      await this.read(due.slice(from, from + MAX_PER_REQUEST));
    }
  }

  private async read(due: { agent: PaseoAgent; key: string }[]): Promise<void> {
    const sentAt = Date.now();
    const answer = await this.source.read({ agents: due.map(({ agent }) => statusInput(agent)) });
    const receivedAt = Date.now();
    const measured = answer.now - receivedAt;
    // Within the round trip the clocks cannot be told apart, so they count as equal.
    const offset = Math.abs(measured) <= receivedAt - sentAt + 1000 ? 0 : measured;
    // Every measurement differs a little, which is no reason to draw everything again.
    if (offset === 0 || Math.abs(offset - this.offset) >= 1000) this.offset = offset;
    const answered = new Map(answer.agents.map((status) => [status.agentId, status]));
    for (const { agent, key } of due) {
      const current = this.agents.get(agent.id);
      // Archived or switched session/model while the answer was on its way.
      if (!current || keyOf(current) !== key) continue;
      const known = this.entries.get(agent.id)?.status ?? null;
      const status = answered.get(agent.id) ?? null;
      const isSame = JSON.stringify(status) === JSON.stringify(known);
      this.entries.set(agent.id, { key, readAt: sentAt, status: isSame ? known : status });
    }
  }

  private publish(): Statuses {
    const agents = [...this.agents.values()].sort((a, b) =>
      (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
    );
    const byAgent = new Map<string, AgentStatus>();
    for (const agent of agents) {
      const entry = this.entries.get(agent.id);
      if (entry && entry.key === keyOf(agent) && entry.status) {
        byAgent.set(agent.id, entry.status);
      }
    }
    const shown = JSON.stringify(
      agents.map((agent) => [agent.id, agent.workspaceId, agent.title, agent.cwd, agent.status]),
    );
    const isSame =
      shown === this.shown &&
      this.offset === this.last.offset &&
      byAgent.size === this.last.byAgent.size &&
      [...byAgent].every(([id, status]) => this.last.byAgent.get(id) === status);
    if (!isSame) this.last = { agents, byAgent, offset: this.offset };
    this.shown = shown;
    return this.last;
  }
}

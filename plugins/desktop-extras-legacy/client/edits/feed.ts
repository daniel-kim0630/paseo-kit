import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import { MAX_TURNS, type EditsInput, type EditsReport, type EditsResult } from "../../edits.shared";

/** While the agent works. Without new edits, the daemon only looks at the size of its log. */
export const RUNNING_MS = 5_000;
/** After a turn started or ended; its last rows are written about then. */
export const SETTLE_MS = 1_000;

export interface FeedState {
  report: EditsReport | null;
  error: string | null;
  isRunning: boolean;
}

interface Source {
  agentId: string;
  agents: Pick<PaseoApi["agents"], "ref" | "subscribe">;
  read(input: EditsInput): Promise<EditsResult>;
  onChange(state: FeedState): void;
}

const isRunning = (agent: PaseoAgent | null) =>
  agent?.status === "running" || agent?.status === "initializing";

const sessionOf = (agent: PaseoAgent): string | null =>
  agent.persistence?.nativeHandle ||
  agent.persistence?.sessionId ||
  agent.runtimeInfo?.sessionId ||
  null;

/**
 * Keeps an open panel current. It asks when it comes into view, when a turn starts or ends, and
 * every few seconds in between; out of view it has no timer and asks nothing.
 */
export class EditsFeed {
  private state: FeedState = { report: null, error: null, isRunning: false };
  private agent: PaseoAgent | null = null;
  private isVisible = false;
  private isStopped = false;
  private isAsking = false;
  private askAgain = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private turns: number;
  private readonly source: Source;
  private readonly unsubscribe: () => void;

  constructor(source: Source, turns: number) {
    this.source = source;
    this.turns = Math.min(MAX_TURNS, Math.max(1, turns));
    this.unsubscribe = source.agents.subscribe((update) => {
      if (update?.kind !== "upsert" || update.agent.id !== source.agentId) return;
      const before = this.agent;
      this.agent = update.agent;
      if (before?.status === update.agent.status) {
        if (before && sessionOf(before) === sessionOf(update.agent)) return;
      }
      if (this.isVisible) {
        this.change({ isRunning: isRunning(this.agent) });
        this.askIn(SETTLE_MS);
      }
    });
  }

  setVisible(isVisible: boolean): void {
    if (this.isVisible === isVisible) return;
    this.isVisible = isVisible;
    if (isVisible) this.refresh();
    else this.clearTimer();
  }

  showTurns(turns: number): void {
    const clamped = Math.min(MAX_TURNS, Math.max(1, turns));
    if (this.turns === clamped) return;
    this.turns = clamped;
    this.refresh();
  }

  refresh(): void {
    void this.ask();
  }

  stop(): void {
    this.isStopped = true;
    this.clearTimer();
    this.unsubscribe();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private askIn(delay: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => this.refresh(), delay);
  }

  private change(part: Partial<FeedState>): void {
    const next = { ...this.state, ...part };
    const isSame = (Object.keys(next) as (keyof FeedState)[]).every(
      (key) => next[key] === this.state[key],
    );
    if (isSame || this.isStopped) return;
    this.state = next;
    this.source.onChange(next);
  }

  private async ask(): Promise<void> {
    if (this.isStopped || !this.isVisible) return;
    if (this.isAsking) {
      this.askAgain = true;
      return;
    }
    this.clearTimer();
    this.isAsking = true;
    try {
      const { agentId, agents, read } = this.source;
      // Not on the daemon: 0.5 and 0.6 hide agents of custom providers from a plugin's daemon side.
      this.agent ??= (await agents.ref(agentId).refresh())?.agent ?? null;
      if (this.isStopped || !this.isVisible) return;
      const { agent } = this;
      if (!agent) throw new Error("Paseo does not know this agent.");
      const result = await read({
        agentId,
        provider: agent.provider,
        sessionId: sessionOf(agent),
        cwd: agent.cwd,
        turns: this.turns,
        known: this.state.report?.version,
      });
      if (this.isStopped) return;
      this.change({
        error: null,
        isRunning: isRunning(this.agent),
        ...(result.status === "ok" ? { report: result } : {}),
      });
    } catch (error) {
      this.change({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.isAsking = false;
    }
    const again = this.askAgain;
    this.askAgain = false;
    if (this.isStopped || !this.isVisible) return;
    if (again) this.refresh();
    else if (isRunning(this.agent)) this.askIn(RUNNING_MS);
  }
}

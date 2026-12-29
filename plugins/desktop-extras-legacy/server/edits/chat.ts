// For agents without a log known here, such as Gemini and others over ACP: the chat as Paseo keeps
// it. It shows one file per tool call and cuts long diffs, so for Claude Code and Codex the logs are
// better.
import type { PaseoApi } from "@getpaseo/client";
import { compareTexts, countLines, exactly, readPatch } from "./count";
import { titleOf, type Edit, type Journal, type Turn } from "./journal";

type Timeline = ReturnType<PaseoApi["agents"]["ref"]>["timeline"];
export type FetchChat = (
  options: NonNullable<Parameters<Timeline["refetch"]>[0]>,
) => Promise<Pick<Page, "epoch" | "reset" | "endCursor" | "hasNewer" | "entries">>;
type Page = Awaited<ReturnType<Timeline["refetch"]>>;
type Entry = Page["entries"][number];
type ToolCall = Extract<Entry["item"], { type: "tool_call" }>;

const PAGE = 500;

function readEdits({ callId, detail }: ToolCall): Omit<Edit, "at" | "turnId">[] {
  if (detail.type === "write") {
    // Whether there was a file before is not known.
    const counts = { ...exactly(countLines(detail.content ?? ""), 0), approximate: true };
    return [{ ...counts, id: callId, path: detail.filePath, movedFrom: null, kind: "edited" }];
  }
  if (detail.type !== "edit") return [];
  const { filePath, oldString, newString, unifiedDiff } = detail;
  if (oldString !== undefined || newString !== undefined) {
    const counts = compareTexts(oldString ?? "", newString ?? "");
    if (counts.added + counts.removed === 0) return [];
    return [{ ...counts, id: callId, path: filePath, movedFrom: null, kind: "edited" }];
  }
  const files = readPatch(unifiedDiff ?? "");
  return files.map((file, index) => ({
    ...file,
    id: `${callId}:${index}`,
    // A single file is named best by the tool call; in a diff, its path can be shortened.
    path: files.length === 1 ? (file.movedFrom ? (file.path ?? filePath) : filePath) : (file.path ?? filePath),
  }));
}

export class Chat {
  version = 0;
  private epoch: string | null = null;
  private cursor: Page["endCursor"] = null;
  /** By their place in the chat. */
  private turns = new Map<number, Turn>();
  private calls = new Map<string, { seq: number; edits: Omit<Edit, "turnId">[] }>();
  private known: { version: number; journal: Journal } | null = null;

  private clear(): void {
    this.epoch = null;
    this.cursor = null;
    this.turns.clear();
    this.calls.clear();
    this.version += 1;
  }

  /** Fetches what is new since the last time. */
  async update(fetch: FetchChat): Promise<void> {
    let restarted = false;
    for (;;) {
      const page = await fetch({
        direction: "after",
        projection: "projected",
        limit: PAGE,
        ...(this.cursor ? { cursor: this.cursor } : {}),
      });
      if (this.cursor && (page.reset || page.epoch !== this.epoch)) {
        // The daemon has read the chat anew, for example after a restart.
        this.clear();
        if (restarted) return;
        restarted = true;
        continue;
      }
      this.epoch = page.epoch;
      for (const entry of page.entries) this.add(entry);
      const before = this.cursor?.seq ?? -1;
      if (page.endCursor) this.cursor = page.endCursor;
      if (!page.hasNewer || (this.cursor?.seq ?? -1) <= before) return;
    }
  }

  private add({ item, timestamp, seqStart }: Entry): void {
    const time = Date.parse(timestamp);
    const at = Number.isNaN(time) ? null : time;
    if (item.type === "user_message") {
      if (this.turns.has(seqStart)) return;
      this.turns.set(seqStart, { id: `message-${seqStart}`, at, title: titleOf(item.text) });
      this.version += 1;
    } else if (item.type === "tool_call" && item.status === "completed") {
      const edits = readEdits(item);
      if (edits.length === 0) return;
      this.calls.set(item.callId, { seq: seqStart, edits: edits.map((edit) => ({ ...edit, at })) });
      this.version += 1;
    }
  }

  get journal(): Journal {
    if (this.known?.version === this.version) return this.known.journal;
    const turns = [...this.turns].sort(([a], [b]) => a - b);
    const calls = [...this.calls.values()].sort((a, b) => a.seq - b.seq);
    let next = 0;
    const edits = calls.flatMap(({ seq, edits }) => {
      while (next < turns.length && turns[next]![0] < seq) next += 1;
      const turnId = turns[next - 1]?.[1].id ?? null;
      return edits.map((edit) => ({ ...edit, turnId }));
    });
    const journal = { turns: turns.map(([, turn]) => turn), edits };
    this.known = { version: this.version, journal };
    return journal;
  }
}

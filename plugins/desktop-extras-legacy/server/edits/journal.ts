// What an agent edited, turn by turn, whichever log it was read from. Only numbers and names are
// kept, so even a very long session takes little memory.
import {
  MAX_FILES,
  type Changes,
  type EditsReport,
  type FileChange,
  type TurnChanges,
} from "../../edits.shared";
import type { Counts } from "./count";

export interface Turn {
  id: string;
  at: number | null;
  title: string;
}

export interface Edit extends Counts {
  /** Of the tool call and file. Resumed and forked sessions repeat earlier edits. */
  id: string;
  at: number | null;
  /** Null when the log does not tell; then the time does. */
  turnId: string | null;
  path: string;
  movedFrom: string | null;
  kind: FileChange["kind"];
}

export interface Journal {
  turns: Turn[];
  edits: Edit[];
}

const MAX_TITLE = 160;

/** The first line of a message, without what Claude Code wraps around some of them. */
export function titleOf(message: string): string {
  const command = /<command-name>\s*(.*?)\s*<\/command-name>/s.exec(message)?.[1];
  if (command) {
    const args = /<command-args>\s*(.*?)\s*<\/command-args>/s.exec(message)?.[1] ?? "";
    return `${command} ${args}`.trim().split("\n")[0]!.slice(0, MAX_TITLE);
  }
  if (message.trimStart().startsWith("<task-notification>")) return "Background task finished";
  const text = message.replace(/<system-reminder>.*?<\/system-reminder>/gs, "");
  const line = text.split("\n").find((one) => one.trim() !== "") ?? "";
  return line.trim().slice(0, MAX_TITLE);
}

const isWindowsPath = (path: string) => /^(?:[a-z]:[\\/]|\\\\)/i.test(path);
const isAbsolute = (path: string) => path.startsWith("/") || isWindowsPath(path);

/** As the system writes it, without `.` and `..`, preserving drive and UNC roots. */
export function resolvePath(path: string, cwd: string): string {
  const full = isAbsolute(path) || !cwd ? path : `${cwd}/${path}`;
  const windows = isWindowsPath(full);
  const separator = windows ? "\\" : "/";
  let root = "";
  let rest = full;
  if (windows) {
    const drive = /^([a-z]:)[\\/]*(.*)$/is.exec(full);
    const unc = /^\\\\([^\\/]+)[\\/]+([^\\/]+)[\\/]*(.*)$/is.exec(full);
    if (drive) {
      root = `${drive[1]}\\`;
      rest = drive[2] ?? "";
    } else if (unc) {
      root = `\\\\${unc[1]}\\${unc[2]}\\`;
      rest = unc[3] ?? "";
    } else if (full.startsWith("\\\\")) {
      root = "\\\\";
      rest = full.slice(2);
    }
  } else if (full.startsWith("/")) {
    root = "/";
    rest = full.slice(1);
  }
  const hasRoot = root !== "";
  const parts: string[] = [];
  for (const part of rest.split(windows ? /[\\/]+/ : /\/+/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts.at(-1) !== "..") parts.pop();
      else if (!hasRoot) parts.push("..");
    } else {
      parts.push(part);
    }
  }
  if (parts.length === 0) {
    // Trim trailing slash on bare UNC share root (`\\server\share`) while keeping `C:\` and `/`.
    return root.startsWith("\\\\") && root.length > 2 ? root.replace(/\\+$/, "") : root;
  }
  return root + parts.join(separator);
}

/** Windows ignores case. */
const keyOf = (path: string) => (isWindowsPath(path) ? path.toLowerCase() : path);

function labelOf(path: string, folder: string): string {
  const separator = isWindowsPath(path) ? "\\" : "/";
  const inside = folder.endsWith(separator) ? folder : folder + separator;
  return folder && keyOf(path).startsWith(keyOf(inside)) ? path.slice(inside.length) : path;
}

/** Adds up edits by file, in the order they were made. */
class Sum {
  private readonly files = new Map<string, FileChange>();
  private readonly folder: string;
  private readonly cwd: string;

  constructor(cwd: string) {
    this.cwd = cwd;
    this.folder = cwd ? resolvePath(cwd, "") : "";
  }

  add(edit: Edit): void {
    const path = resolvePath(edit.path, this.cwd);
    const key = keyOf(path);
    let known = this.files.get(key);
    if (edit.movedFrom) {
      const from = keyOf(resolvePath(edit.movedFrom, this.cwd));
      const moved = from === key ? undefined : this.files.get(from);
      if (moved) {
        this.files.delete(from);
        known ??= moved;
      }
    }
    const { kind } = edit;
    this.files.set(key, {
      path,
      label: labelOf(path, this.folder),
      kind: kind === "edited" && known?.kind === "new" ? "new" : known && kind === "new" ? "edited" : kind,
      added: (known?.added ?? 0) + edit.added,
      removed: (known?.removed ?? 0) + edit.removed,
      approximate: edit.approximate || (known?.approximate ?? false),
    });
  }

  get changes(): Changes {
    const all = [...this.files.values()];
    all.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
    let added = 0;
    let removed = 0;
    let approximate = false;
    for (const file of all) {
      added += file.added;
      removed += file.removed;
      approximate ||= file.approximate;
    }
    return { added, removed, approximate, files: all.slice(0, MAX_FILES), fileCount: all.length };
  }
}

const EARLIER: Turn = { id: "earlier", at: null, title: "Before the first message" };

/** The turn that was running at a time; `turns` are in order. */
function turnAt(turns: Turn[], at: number | null): Turn | undefined {
  if (at === null) return turns.at(-1);
  let found = turns[0];
  for (const turn of turns) {
    if (turn.at !== null && turn.at > at) break;
    found = turn;
  }
  return found;
}

/**
 * `main` are the logs of the conversation in order, `others` those of its subagents, whose edits
 * belong to the turn they were made in.
 */
export function report(
  main: Journal[],
  others: Journal[],
  { cwd, turns: limit }: { cwd: string; turns: number },
): Pick<EditsReport, "session" | "turns" | "olderTurns"> {
  const turns = new Map<string, Turn>();
  for (const journal of main) {
    for (const turn of journal.turns) if (!turns.has(turn.id)) turns.set(turn.id, turn);
  }
  const inOrder = [...turns.values()];
  const seen = new Set<string>();
  const edits: Edit[] = [];
  const byTurn = new Map<Turn, Edit[]>();
  const collect = (journal: Journal, isMain: boolean) => {
    for (const edit of journal.edits) {
      if (seen.has(edit.id)) continue;
      seen.add(edit.id);
      edits.push(edit);
      const turn =
        isMain && edit.turnId !== null
          ? turns.get(edit.turnId)
          : isMain
            ? undefined
            : turnAt(inOrder, edit.at);
      const list = byTurn.get(turn ?? EARLIER);
      if (list) list.push(edit);
      else byTurn.set(turn ?? EARLIER, [edit]);
    }
  };
  for (const journal of main) collect(journal, true);
  for (const journal of others) collect(journal, false);
  const byTime = (a: Edit, b: Edit) => (a.at ?? 0) - (b.at ?? 0);
  const sum = (list: Edit[]) => {
    const total = new Sum(cwd);
    // Stable, so edits without a time keep the order of the log.
    for (const edit of others.length > 0 ? [...list].sort(byTime) : list) total.add(edit);
    return total.changes;
  };

  const last = inOrder.at(-1);
  const shown = [EARLIER, ...inOrder].filter((turn) => byTurn.has(turn) || turn === last).reverse();
  return {
    session: sum(edits),
    turns: shown
      .slice(0, limit)
      .map((turn): TurnChanges => ({ ...turn, ...sum(byTurn.get(turn) ?? []) })),
    olderTurns: Math.max(0, shown.length - limit),
  };
}

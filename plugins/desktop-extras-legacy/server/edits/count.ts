// How many lines an edit added and removed.

export interface Counts {
  added: number;
  removed: number;
  approximate: boolean;
}

export const exactly = (added: number, removed: number): Counts => ({
  added,
  removed,
  approximate: false,
});

/** A final line break ends the last line; it does not start another. */
function linesOf(text: string): string[] {
  if (text === "") return [];
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function countLines(text: string): number {
  if (text === "") return 0;
  let count = text.endsWith("\n") ? 0 : 1;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count += 1;
  return count;
}

/** Beyond this many changed lines, moved lines are no longer told apart from unchanged ones. */
const MAX_DISTANCE = 1000;

/** Compares two texts line by line, as a diff would. */
export function compareTexts(before: string, after: string): Counts {
  const a = linesOf(before);
  const b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const n = endA - start;
  const m = endB - start;
  if (n === 0 || m === 0) return exactly(m, n);

  // Myers' algorithm. Only the length of the shortest edit is needed, not the edit itself.
  const limit = Math.min(n + m, MAX_DISTANCE);
  const furthest = new Int32Array(2 * limit + 3);
  const middle = limit + 1;
  for (let distance = 0; distance <= limit; distance += 1) {
    for (let k = -distance; k <= distance; k += 2) {
      const left = furthest[middle + k - 1] ?? 0;
      const right = furthest[middle + k + 1] ?? 0;
      let x = k === -distance || (k !== distance && left < right) ? right : left + 1;
      while (x < n && x - k < m && a[start + x] === b[start + x - k]) x += 1;
      furthest[middle + k] = x;
      if (x >= n && x - k >= m) return exactly((distance + m - n) / 2, (distance + n - m) / 2);
    }
  }

  const left = new Map<string, number>();
  for (let at = start; at < endA; at += 1) left.set(a[at]!, (left.get(a[at]!) ?? 0) + 1);
  let common = 0;
  for (let at = start; at < endB; at += 1) {
    const count = left.get(b[at]!) ?? 0;
    if (count === 0) continue;
    left.set(b[at]!, count - 1);
    common += 1;
  }
  return { added: m - common, removed: n - common, approximate: true };
}

export interface PatchedFile extends Counts {
  /** Null when the patch does not name the file. */
  path: string | null;
  movedFrom: string | null;
  kind: "edited" | "new" | "deleted";
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const DIRECTIVE = /^\*\*\* (Add|Update|Delete) File: (.+)$/;
const MOVE = /^\*\*\* Move to: (.+)$/;
/** Paseo cuts diffs of more than 12,000 characters. */
const CUT = /\n\.\.\.\[truncated \d+ chars\]$/;

function headerPath(line: string): string | null {
  const path = line.slice(4).split("\t")[0]!.trim().replace(/^"(.*)"$/, "$1");
  return path === "/dev/null" ? null : path.replace(/^[ab]\//, "");
}

/** Reads a unified diff, or a patch in the format of Codex's `apply_patch`. */
export function readPatch(patch: string): PatchedFile[] {
  const approximate = CUT.test(patch);
  const lines = patch.replace(CUT, "").split(/\r?\n/);
  const files: PatchedFile[] = [];
  let file: PatchedFile | null = null;
  const open = (path: string | null, kind: PatchedFile["kind"] = "edited"): PatchedFile => {
    file = { path, movedFrom: null, kind, added: 0, removed: 0, approximate };
    files.push(file);
    return file;
  };
  // Lines still to come in a hunk whose header tells its size; in there, nothing is a header.
  let oldLeft = 0;
  let newLeft = 0;
  /** In a part without sizes, where every line with a sign counts. */
  let unsized = false;
  let isDirective = false;
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]!;
    const sign = line[0];
    if (oldLeft > 0 || newLeft > 0) {
      const target: PatchedFile = file ?? open(null);
      if (sign === "+") {
        target.added += 1;
        newLeft -= 1;
      } else if (sign === "-") {
        target.removed += 1;
        oldLeft -= 1;
      } else if (sign !== "\\") {
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    const directive = DIRECTIVE.exec(line);
    if (directive) {
      const kind = directive[1] === "Add" ? "new" : directive[1] === "Delete" ? "deleted" : "edited";
      const opened = open(directive[2]!.trim(), kind);
      // The patch does not say how long a deleted file was.
      if (kind === "deleted") opened.approximate = true;
      unsized = true;
      isDirective = true;
      continue;
    }
    const move = isDirective ? MOVE.exec(line) : null;
    if (move && file) {
      const moved: PatchedFile = file;
      moved.movedFrom = moved.path;
      moved.path = move[1]!.trim();
      continue;
    }
    if (!isDirective && line.startsWith("--- ") && lines[at + 1]?.startsWith("+++ ")) {
      const before = headerPath(line);
      const after = headerPath(lines[at + 1]!);
      const opened = open(after ?? before, !before ? "new" : !after ? "deleted" : "edited");
      if (before && after && before !== after) opened.movedFrom = before;
      unsized = true;
      at += 1;
      continue;
    }
    if (line.startsWith("diff --git ")) {
      unsized = false;
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      newLeft = Number(hunk[2] ?? 1);
      unsized = false;
      if (!file) open(null);
      continue;
    }
    if (line.startsWith("@@")) {
      unsized = true;
      if (!file) open(null);
      continue;
    }
    if (!unsized || !file) continue;
    const target: PatchedFile = file;
    if (sign === "+") target.added += 1;
    else if (sign === "-") target.removed += 1;
  }
  return files;
}

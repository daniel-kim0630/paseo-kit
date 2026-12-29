import assert from "node:assert/strict";
import { test } from "node:test";
import { compareTexts, countLines, readPatch } from "../server/edits/count";
import { report, resolvePath, titleOf, type Edit } from "../server/edits/journal";

test("lines are counted as a diff counts them", () => {
  assert.deepEqual(["", "a", "a\n", "a\nb", "a\n\n", "\n"].map(countLines), [0, 1, 1, 2, 2, 1]);
});

test("texts are compared line by line", () => {
  const compare = (before: string, after: string) => {
    const { added, removed, approximate } = compareTexts(before, after);
    assert.equal(approximate, false);
    return [added, removed];
  };
  assert.deepEqual(compare("a\nb\nc", "a\nb\nc\n"), [0, 0]);
  assert.deepEqual(compare("a\r\nb\r\n", "a\nb\n"), [0, 0], "other line ends are no change");
  assert.deepEqual(compare("", "a\nb"), [2, 0]);
  assert.deepEqual(compare("a\nb", ""), [0, 2]);
  assert.deepEqual(compare("a\nb\nc\nd\ne", "a\nx\nc\nd\ny\nz\ne"), [3, 1]);
  assert.deepEqual(compare("a\nb\nc\na\nb\nb\na", "c\nb\na\nb\na\nc"), [2, 3], "Myers' own example");
});

test("comparing agrees with the longest common subsequence", () => {
  let seed = 7;
  const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
  for (let round = 0; round < 300; round += 1) {
    const text = () => Array.from({ length: random(12) }, () => "abc"[random(3)]);
    const [a, b] = [text(), text()];
    const row = new Array<number>(b.length + 1).fill(0);
    for (const line of a) {
      let diagonal = 0;
      for (let at = 1; at <= b.length; at += 1) {
        const above = row[at]!;
        row[at] = line === b[at - 1] ? diagonal + 1 : Math.max(above, row[at - 1]!);
        diagonal = above;
      }
    }
    const common = row[b.length]!;
    const { added, removed } = compareTexts(a.join("\n"), b.join("\n"));
    assert.deepEqual([added, removed], [b.length - common, a.length - common], `${a} / ${b}`);
  }
});

test("a complete rewrite of a large file stays quick", () => {
  const text = (name: string) => Array.from({ length: 50_000 }, (_, at) => `${name}${at}`).join("\n");
  const start = performance.now();
  assert.deepEqual(compareTexts(`${text("a")}\nx\nq`, `${text("b")}\nx\nr`), {
    added: 50_001,
    removed: 50_001,
    approximate: true,
  });
  assert.ok(performance.now() - start < 2000);
});

const counts = (patch: string) =>
  readPatch(patch).map(({ path, kind, added, removed }) => [path, kind, added, removed]);

test("unified diffs", () => {
  assert.deepEqual(counts("@@ -1,3 +1,4 @@\n a\n-b\n+c\n+d\n e\n\\ No newline at end of file"), [
    [null, "edited", 2, 1],
  ]);
  // Lines that look like headers: "-- x" removed and "++ y" added.
  assert.deepEqual(counts("--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,2 @@\n--- x\n+++ y\n z"), [
    ["q.sql", "edited", 1, 1],
  ]);
  assert.deepEqual(
    counts(
      "diff --git a/a b/a\n--- /dev/null\n+++ b/a\n@@ -0,0 +1 @@\n+x\ndiff --git a/b b/b\n--- a/b\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-x\n-y",
    ),
    [
      ["a", "new", 1, 0],
      ["b", "deleted", 0, 2],
    ],
  );
  // As Paseo rewrites a Codex patch: no sizes, and a new file without any hunk.
  assert.deepEqual(
    counts(
      "diff --git a/a b/a\n--- /dev/null\n+++ b/a\n+x\n+y\n\ndiff --git a/b b/b\n--- a/b\n+++ b/b\n@@ def f\n-x\n+y\n+z",
    ),
    [
      ["a", "new", 2, 0],
      ["b", "edited", 2, 1],
    ],
  );
  assert.deepEqual(readPatch("no diff at all"), []);
  const [cut] = readPatch("@@ -1,9 +1,9 @@\n+a\n+b\n...[truncated 400 chars]");
  assert.deepEqual([cut?.added, cut?.approximate], [2, true]);
});

test("patches of Codex's apply_patch", () => {
  const patch = `*** Begin Patch
*** Add File: new.md
+one
+two
*** Update File: old.ts
*** Move to: moved.ts
@@
 keep
--- was a comment
+now code
*** Delete File: gone.ts
*** End Patch`;
  const files = readPatch(patch);
  assert.deepEqual(
    files.map(({ path, movedFrom, kind, added, removed }) => [path, movedFrom, kind, added, removed]),
    [
      ["new.md", null, "new", 2, 0],
      ["moved.ts", "old.ts", "edited", 1, 1],
      ["gone.ts", null, "deleted", 0, 0],
    ],
  );
  assert.equal(files[2]?.approximate, true, "the patch does not tell how long it was");
});

test("the title of a turn is the first line of its message", () => {
  assert.equal(titleOf("\n\n  Fix it \nplease"), "Fix it");
  assert.equal(titleOf("<system-reminder>\nx\n</system-reminder>\nFix it"), "Fix it");
  assert.equal(
    titleOf("<command-name>/review</command-name>\n<command-args>src</command-args>"),
    "/review src",
  );
  assert.equal(titleOf("<task-notification>\n<id>1</id>"), "Background task finished");
  assert.equal(titleOf("x".repeat(999)).length, 160);
});

test("paths of both systems", () => {
  assert.equal(resolvePath("src/../a.ts", "/work"), "/work/a.ts");
  assert.equal(resolvePath("./src/a.ts", "C:\\work"), "C:\\work\\src\\a.ts");
  assert.equal(resolvePath("c:/work/a.ts", "D:\\x"), "c:\\work\\a.ts");
  assert.equal(resolvePath("\\\\server\\share\\a.ts", "D:\\x"), "\\\\server\\share\\a.ts");
  // Parent segments cannot pop a Windows drive root or UNC share root.
  assert.equal(resolvePath("../../x", "C:/work"), "C:\\x");
  assert.equal(resolvePath("../../..", "C:\\work"), "C:\\");
  assert.equal(resolvePath("../../x", "\\\\server\\share\\work"), "\\\\server\\share\\x");
  assert.equal(resolvePath("../../..", "\\\\server\\share\\work"), "\\\\server\\share");
  assert.equal(resolvePath("../../x", "/work"), "/x");
});

let next = 0;
const edit = (path: string, rest: Partial<Edit> = {}): Edit => ({
  id: `${(next += 1)}`,
  at: next,
  turnId: "t1",
  path,
  movedFrom: null,
  kind: "edited",
  added: 1,
  removed: 0,
  approximate: false,
  ...rest,
});
const turn = (id: string, at: number) => ({ id, at, title: id });

test("files are added up, on Windows whatever the case and slashes", () => {
  const edits = [
    edit("C:\\Work\\src\\a.ts", { kind: "new", added: 10 }),
    edit("c:/work/src/A.ts", { added: 2, removed: 3 }),
    edit("src/b.ts", { kind: "deleted", added: 0, removed: 5 }),
    edit("D:\\other.txt"),
  ];
  const { session } = report([{ turns: [turn("t1", 0)], edits }], [], { cwd: "C:\\Work", turns: 9 });
  assert.deepEqual(
    session.files.map(({ label, kind, added, removed }) => [label, kind, added, removed]),
    [
      ["D:\\other.txt", "edited", 1, 0],
      ["src\\A.ts", "new", 12, 3],
      ["src\\b.ts", "deleted", 0, 5],
    ],
  );
  assert.deepEqual([session.added, session.removed, session.fileCount], [13, 8, 3]);
});

test("a moved file keeps its lines, and a file made again was only edited", () => {
  const edits = [
    edit("a", { kind: "new", added: 5 }),
    edit("b", { movedFrom: "a", added: 1 }),
    edit("c", { kind: "deleted", added: 0, removed: 2 }),
    edit("c", { kind: "new", added: 3 }),
  ];
  const { session } = report([{ turns: [turn("t1", 0)], edits }], [], { cwd: "/w", turns: 9 });
  assert.deepEqual(
    session.files.map(({ label, kind, added, removed }) => [label, kind, added, removed]),
    [
      ["b", "new", 6, 0],
      ["c", "edited", 3, 2],
    ],
  );
});

test("turns without edits are left out, except the latest", () => {
  const turns = [turn("t1", 0), turn("t2", 10), turn("t3", 20), turn("t4", 30)];
  const main = { turns, edits: [edit("a", { id: "x" }), edit("b", { turnId: "t3" })] };
  // A subagent repeats an edit of its parent and adds one while t3 was running.
  const child = { turns: [turn("other", 0)], edits: [edit("a", { id: "x" }), edit("c", { at: 25 })] };
  const all = report([main], [child], { cwd: "/w", turns: 9 });
  assert.deepEqual(
    all.turns.map(({ id, files }) => [id, ...files.map(({ label }) => label)]),
    [["t4"], ["t3", "b", "c"], ["t1", "a"]],
  );
  assert.equal(all.session.fileCount, 3);
  const some = report([main], [child], { cwd: "/w", turns: 2 });
  assert.deepEqual([some.turns.length, some.olderTurns, some.session.fileCount], [2, 1, 3]);
});

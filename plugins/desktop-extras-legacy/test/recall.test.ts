import assert from "node:assert/strict";
import { test } from "node:test";
import { Recall } from "../client/composer/recall";

function composer(sent: readonly string[] = ["add tests", "fix the auth bug"]) {
  const recall = new Recall();
  const state = {
    recall,
    text: "",
    reads: 0,
    press(key: string, options: { caret?: number; end?: number; hasModifier?: boolean } = {}) {
      const selectionStart = options.caret ?? state.text.length;
      const next = recall.press(
        {
          key,
          hasModifier: options.hasModifier ?? false,
          text: state.text,
          selectionStart,
          selectionEnd: options.end ?? selectionStart,
        },
        () => {
          state.reads += 1;
          return sent;
        },
      );
      if (next !== null) state.text = next;
      return next;
    },
  };
  return state;
}

test("walks back, stops at the oldest message, and forward to an empty composer", () => {
  const input = composer();
  assert.equal(input.press("ArrowUp"), "add tests");
  assert.equal(input.press("ArrowUp"), "fix the auth bug");
  assert.equal(input.press("ArrowUp"), null);
  assert.equal(input.press("ArrowDown"), "add tests");
  assert.equal(input.press("ArrowDown"), "");
  assert.equal(input.press("ArrowDown"), null);
  assert.ok(!input.recall.isShowing(""));
});

test("starts only from an empty composer with history", () => {
  assert.equal(composer([]).press("ArrowUp"), null);
  const input = composer();
  input.text = "half written";
  assert.equal(input.press("ArrowUp"), null);
  assert.equal(input.press("ArrowDown"), null);
  assert.equal(input.reads, 0);
});

test("an edit ends the recall", () => {
  const input = composer();
  input.press("ArrowUp");
  input.text += " for login";
  assert.equal(input.press("ArrowUp"), null);
  assert.equal(input.press("ArrowDown"), null);
  assert.equal(input.text, "add tests for login");
});

test("moves within a message of several lines first", () => {
  const input = composer(["first line\nsecond line", "older"]);
  input.press("ArrowUp");
  assert.equal(input.press("ArrowUp"), null);
  assert.equal(input.press("ArrowUp", { caret: 3 }), "older");
  assert.equal(input.press("ArrowDown"), "first line\nsecond line");
  assert.equal(input.press("ArrowDown", { caret: 3 }), null);
  assert.equal(input.press("ArrowDown"), "");
});

test("ignores other keys, modifiers and a selection", () => {
  const input = composer();
  assert.equal(input.press("ArrowUp", { hasModifier: true }), null);
  assert.equal(input.press("Enter"), null);
  input.press("ArrowUp");
  assert.equal(input.press("ArrowUp", { caret: 0, end: 3 }), null);
});

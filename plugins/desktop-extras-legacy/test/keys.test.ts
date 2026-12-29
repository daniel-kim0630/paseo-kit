import assert from "node:assert/strict";
import { test } from "node:test";
import { enterAction, isComposing, isCtrlEnter, isHangul, type KeyPress } from "../client/composer/keys";

const press = (init: Partial<KeyPress> = {}): KeyPress => ({
  key: "Enter",
  code: "Enter",
  keyCode: 13,
  isComposing: false,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...init,
});

test("Ctrl+Enter sends and Enter adds a line", () => {
  const action = (init?: Partial<KeyPress>) => enterAction(press(init), "ctrl-enter");
  assert.equal(action({ ctrlKey: true }), "send");
  assert.equal(action({ metaKey: true }), "send");
  assert.equal(action({ ctrlKey: true, code: "NumpadEnter" }), "send");
  assert.equal(action(), "new-line");
  assert.equal(action({ altKey: true }), "new-line");
  assert.equal(action({ ctrlKey: true, altKey: true }), "new-line", "AltGr+Enter");
  assert.equal(action({ shiftKey: true }), null);
  assert.equal(action({ shiftKey: true, ctrlKey: true }), null);
  assert.equal(action({ key: "a", code: "KeyA", ctrlKey: true }), null);
});

test("in Enter mode, everything but Enter itself is Paseo's", () => {
  const action = (init?: Partial<KeyPress>) => enterAction(press(init), "enter");
  assert.equal(action(), "send");
  for (const name of ["ctrlKey", "metaKey", "altKey", "shiftKey"]) {
    assert.equal(action({ [name]: true }), null, name);
  }
});

test("keys of an input method are recognized on Windows and macOS", () => {
  const windows = press({ key: "Process", keyCode: 229, ctrlKey: true });
  assert.ok(isComposing(windows) && isCtrlEnter(windows));
  assert.ok(isComposing(press({ isComposing: true })));
  assert.ok(!isComposing(press()));
});

test("only Hangul is sent without a second key press", () => {
  for (const text of ["한", "ㅎ", "하늘"]) assert.ok(isHangul(text), text);
  for (const text of ["", "ni", "漢", "かん", "한a"]) assert.ok(!isHangul(text), text);
});

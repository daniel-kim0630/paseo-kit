import assert from "node:assert/strict";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { Fiber } from "../client/composer/tree";
import { APP_MODULES, compile, PLUGIN_DIR, start, type Release } from "./legacy-host";

type Handler = (event: Key) => void;
interface Command {
  id: string;
  context: string;
  onSelect(): void;
}

class Key extends Event {
  key = "";
  code = "";
  keyCode = 0;
  isComposing = false;
  repeat = false;
  shiftKey = false;
  ctrlKey = false;
  metaKey = false;
  altKey = false;
  data = "";
  stopped = false;
  from: unknown;
  constructor(type: string, init: Partial<Key> = {}) {
    super(type, { cancelable: true });
    const { bubbles: _, cancelable: __, composed: ___, ...rest } = init;
    Object.assign(this, rest);
  }
  override get target() {
    return this.from as EventTarget;
  }
  override stopImmediatePropagation() {
    this.stopped = true;
  }
}

const node = (props: object, children: Fiber[] = [], stateNode: unknown = null): Fiber => {
  const fibers = children.map((child) => ({ ...child }));
  fibers.forEach((fiber, index) => Object.assign(fiber, { sibling: fibers[index + 1] ?? null }));
  return { memoizedProps: props, stateNode, child: fibers[0] ?? null, sibling: null, return: null };
};
const user = (id: string, text: string) => ({ kind: "user_message", id, text });

/** The app side of a release, on a page with one agent. */
async function app(t: TestContext, release: Release) {
  const listeners = new Set<[string, Handler]>();
  const storage = new Map<string, string>();
  const state = {
    /** What reached Paseo's own composer. */
    paseo: [] as string[],
    sent: [] as string[],
    listOpen: false,
    sendDisabled: false,
    hideSendAction: false,
    omitServerId: false,
    blockStorageWrites: false,
    commands: [] as Command[],
    listeners,
  };
  const input = {
    value: "",
    selectionStart: 0,
    selectionEnd: 0,
    readOnly: false,
    disabled: false,
    isComposer: true,
    matches: (selector: string) =>
      input.isComposer && selector === "textarea[data-composer-input]",
    closest: () => composerRoot,
    select() {},
    dispatchEvent(event: Key) {
      event.from = input;
      for (const [type, listener] of [...listeners]) {
        if (type === event.type && !event.stopped) listener(event);
      }
      if (event.stopped || event.type !== "keydown" || event.isComposing) return true;
      const names = ["ctrlKey", "metaKey", "altKey", "shiftKey"] as const;
      state.paseo.push([...names.filter((name) => event[name]), event.key].join("+"));
      if (event.key === "Enter" && (state.listOpen || !event.shiftKey)) {
        event.preventDefault();
        if (!state.listOpen) send();
      }
      return !event.defaultPrevented;
    },
  };
  const send = () => {
    if (input.value.trim()) state.sent.push(input.value);
    input.value = "";
  };
  const composerRoot = {};
  const chat = (agentId: string, tail: object[], liveHead: object[], serverId?: string) =>
    node({ agentId, ...(serverId ? { serverId } : {}), streamItems: tail }, [
      node({ segments: { liveHead } }, [node({ segments: { liveHead } })]),
    ]);
  const makeCurrent = () => {
    const serverId = state.omitServerId ? undefined : "host";
    return node({}, [
      chat("other", [user("x", "someone else's")], [], serverId),
      chat(
        "agent",
        [
          user("1", "one"),
          { kind: "assistant_message", id: "2", text: "reply" },
          user("3", "two\r\nlines"),
          user("4", "two\r\nlines"),
          user("5", "  "),
        ],
        [user("6", "/run")],
        serverId,
      ),
      node({ agentId: "agent", ...(serverId ? { serverId } : {}) }, [
        node(
          {},
          [
            node({}, [], input),
            node({
              ...(state.hideSendAction ? {} : { onDefaultSendAction: send }),
              isSendButtonDisabled: state.sendDisabled,
            }),
          ],
          composerRoot,
        ),
      ]),
    ]);
  };
  const root = { stateNode: { get current() { return makeCurrent(); } }, return: null };
  Object.assign(input, { __reactFiber$abc: { return: root } });

  Object.assign(globalThis, {
    KeyboardEvent: Key,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem(key: string, value: string) {
        if (state.blockStorageWrites) throw new Error("Storage disabled by policy");
        storage.set(key, value);
      },
    },
    document: {
      addEventListener: (type: string, listener: Handler) => listeners.add([type, listener]),
      removeEventListener(type: string, listener: Handler) {
        for (const entry of listeners) {
          if (entry[0] === type && entry[1] === listener) listeners.delete(entry);
        }
      },
      execCommand(_command: string, _ui: boolean, text: string) {
        input.value = text;
        input.selectionStart = input.selectionEnd = text.length;
        return true;
      },
    },
  });
  const context = {
    addTheme() {},
    addWorkspacePanel() {},
    addCommandCenterItem: (item: Command) => state.commands.push(item),
  };
  const load = async (directory = PLUGIN_DIR) =>
    start(await compile("client", release, directory), APP_MODULES, context);
  const cleanup = await load();
  t.after(() => {
    cleanup();
    Reflect.deleteProperty(globalThis, Symbol.for("composer-keys-legacy.send-key"));
    for (const name of ["document", "localStorage", "KeyboardEvent"]) {
      Reflect.deleteProperty(globalThis, name);
    }
  });

  const fire = (type: string, init: Partial<Key>) => {
    const event = new Key(type, init);
    input.dispatchEvent(event);
    return event;
  };
  /** True if the browser does what the key does in any text area. */
  const press = (key: string, init: Partial<Key> = {}) =>
    !fire("keydown", { key, code: key, ...init }).defaultPrevented;
  const type = (text: string) => {
    input.value = text;
    input.selectionStart = input.selectionEnd = text.length;
  };
  return { state, storage, input, fire, press, type, load, cleanup };
}

for (const release of ["0.5", "0.7"] as const) {
  test(`${release}: Enter adds a line, Ctrl+Enter sends`, async (t) => {
    const { state, press, type } = await app(t, release);
    type("hello");
    assert.equal(press("Enter"), true);
    assert.equal(press("Enter", { shiftKey: true }), true);
    assert.deepEqual(state.sent, []);
    assert.equal(press("Enter", { ctrlKey: true, repeat: true }), false);
    assert.deepEqual(state.sent, []);
    assert.equal(press("Enter", { ctrlKey: true }), false);
    assert.deepEqual(state.sent, ["hello"]);
    assert.equal(state.paseo.at(-1), "Enter", "Ctrl would queue it while the agent runs");
  });

  test(`${release}: Up and Down walk through this agent's messages`, async (t) => {
    const { input, press } = await app(t, release);
    const seen = ["ArrowUp", "ArrowUp"].map((key) => (press(key), input.value));
    assert.deepEqual(seen, ["/run", "two\nlines"]);
    assert.equal(press("ArrowUp"), true, "the caret moves up a line");
    input.selectionStart = input.selectionEnd = 0;
    press("ArrowUp");
    assert.equal(input.value, "one");
    for (let count = 0; count < 3; count += 1) press("ArrowDown");
    assert.equal(input.value, "");
  });
}

test("an open list of commands or files takes Enter, unless the text was recalled", async (t) => {
  const { state, input, press, type } = await app(t, "0.5");
  state.listOpen = true;
  type("/r");
  assert.equal(press("Enter"), false);
  assert.equal(press("Enter", { ctrlKey: true }), false);
  assert.deepEqual(state.sent, []);
  type("");
  press("ArrowUp");
  assert.equal(input.value, "/run");
  assert.equal(press("Enter", { ctrlKey: true }), false);
  assert.deepEqual(state.sent, ["/run"]);
});

test("a Hangul syllable still being composed is sent once", async (t) => {
  const { state, fire, press, type } = await app(t, "0.5");
  const composing = { code: "Enter", keyCode: 229, isComposing: true, ctrlKey: true };
  const compose = (text: string) => {
    fire("compositionupdate", { data: text });
    type(text);
    assert.equal(press("Process", composing), true);
    assert.deepEqual(state.sent, []);
  };
  compose("한");
  fire("keyup", { key: "Enter", code: "Enter" });
  assert.deepEqual(state.sent.splice(0), ["한"]);

  compose("글");
  press("Enter", { ctrlKey: true });
  type("next");
  fire("keyup", { key: "Enter", code: "Enter" });
  assert.deepEqual(state.sent.splice(0), ["글"]);

  compose("かん");
  fire("keyup", { key: "Enter", code: "Enter" });
  assert.deepEqual(state.sent, [], "the key may have chosen a candidate");
});

test("the Command Center switches back to Enter", async (t) => {
  const { state, press, type } = await app(t, "0.7");
  const choose = (id: string) => state.commands.find((item) => item.id === id)?.onSelect();
  choose("send-with-enter");
  type("hello");
  press("Enter", { ctrlKey: true });
  assert.equal(state.paseo.at(-1), "ctrlKey+Enter", "Paseo's own Ctrl+Enter");
  type("again");
  press("Enter");
  assert.deepEqual(state.sent, ["hello", "again"]);
  choose("send-with-ctrl-enter");
  type("line");
  assert.equal(press("Enter"), true);
  assert.equal(state.sent.length, 2);
});

test("other text areas and a locked composer are left alone", async (t) => {
  const { state, input, press, type } = await app(t, "0.5");
  type("hello");
  input.isComposer = false;
  press("Enter");
  assert.deepEqual(state.sent.splice(0), ["hello"]);
  input.isComposer = true;
  input.readOnly = true;
  press("ArrowUp");
  assert.equal(input.value, "");
});

test("copies from several hosts act once, and removing them gives the keys back", async (t) => {
  const { state, press, type, load, cleanup } = await app(t, "0.5");
  const second = await load();
  type("hello");
  press("Enter", { ctrlKey: true });
  assert.deepEqual(state.sent, ["hello"]);
  assert.deepEqual(state.paseo, ["Enter"]);
  second();
  // Calling an already-disposed cleanup a second time must not remove the remaining active copy.
  second();
  type("still");
  assert.equal(press("Enter"), true);
  cleanup();
  assert.equal(state.listeners.size, 0);
  press("Enter");
  assert.deepEqual(state.sent, ["hello", "still"]);
});

for (const order of ["before", "after"] as const) {
  test(`the separate composer-keys-legacy loaded ${order} this plugin does not act twice`, async (t) => {
    const { state, input, press, type, load, cleanup } = await app(t, "0.5");
    const separate = await load(path.join(path.dirname(PLUGIN_DIR), "composer-keys-legacy"));
    let stop = cleanup;
    if (order === "before") {
      cleanup();
      stop = await load();
    }
    type("hello");
    assert.equal(press("Enter"), true);
    press("Enter", { ctrlKey: true });
    assert.deepEqual(state.sent, ["hello"]);
    press("ArrowUp");
    assert.equal(input.value, "/run");
    separate();
    type("again");
    press("Enter", { ctrlKey: true });
    assert.deepEqual(state.sent, ["hello", "again"]);
    stop();
    assert.equal(state.listeners.size, 0);
  });
}

test("the send key chosen in the separate plugin carries over", async (t) => {
  const { state, storage, press, type } = await app(t, "0.7");
  storage.set("composer-keys-legacy.send-key", "enter");
  type("hello");
  press("Enter");
  assert.deepEqual(state.sent, ["hello"]);
});

test("recall refuses ambiguous chats when serverId is missing", async (t) => {
  const { state, input, press } = await app(t, "0.5");
  state.omitServerId = true;
  assert.equal(press("ArrowUp"), true);
  assert.equal(input.value, "");
});

test("recalled slash commands never fall back to plain Enter when Send is disabled or missing", async (t) => {
  const { state, input, press } = await app(t, "0.5");
  state.listOpen = true;
  press("ArrowUp");
  assert.equal(input.value, "/run");
  state.sendDisabled = true;
  assert.equal(press("Enter", { ctrlKey: true }), false);
  assert.deepEqual(state.sent, []);
  assert.deepEqual(state.paseo, []);

  state.sendDisabled = false;
  state.hideSendAction = true;
  assert.equal(press("Enter", { ctrlKey: true }), false);
  assert.deepEqual(state.sent, []);
  assert.deepEqual(state.paseo, []);

  // Also detects disabled Send even when onDefaultSendAction is absent on that fiber (normal recalled message).
  state.sendDisabled = true;
  press("ArrowUp");
  assert.equal(input.value, "two\nlines");
  assert.equal(press("Enter", { ctrlKey: true }), false);
  assert.deepEqual(state.sent, []);
  assert.deepEqual(state.paseo, []);
});

test("IME composition state is scoped per composer and cleared on compositionend and blur", async (t) => {
  const { state, fire, press, type } = await app(t, "0.5");
  const composing = { code: "Enter", keyCode: 229, isComposing: true, ctrlKey: true };
  // Composition ended cleanly -> subsequent non-Hangul composition must not reuse stale Hangul.
  fire("compositionupdate", { data: "한" });
  fire("compositionend", { data: "한" });
  type("x");
  press("Process", composing);
  fire("keyup", { key: "Enter", code: "Enter" });
  assert.deepEqual(state.sent, []);

  // Blur clears pending sendAfterSyllable and composition state.
  fire("compositionupdate", { data: "글" });
  type("글");
  press("Process", composing);
  fire("blur", {});
  fire("keyup", { key: "Enter", code: "Enter" });
  assert.deepEqual(state.sent, []);
});

test("Command Center send-key toggles still work when localStorage writes are blocked", async (t) => {
  const { state, press, type } = await app(t, "0.7");
  const choose = (id: string) => state.commands.find((item) => item.id === id)?.onSelect();
  // Seed an existing stored value, then block writes to simulate read-only corporate storage.
  choose("send-with-ctrl-enter");
  state.blockStorageWrites = true;
  assert.doesNotThrow(() => choose("send-with-enter"));
  type("hello");
  press("Enter");
  assert.deepEqual(state.sent, ["hello"]);
  assert.doesNotThrow(() => choose("send-with-ctrl-enter"));
  type("line");
  assert.equal(press("Enter"), true);
  assert.deepEqual(state.sent, ["hello"]);
});

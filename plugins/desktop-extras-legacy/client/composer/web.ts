// The only module that touches the page. It runs in the desktop app and the browser, never on mobile.
import { enterAction, isComposing, isCtrlEnter, isEnter, isHangul, type SendKey } from "./keys";
import { Recall } from "./recall";
import { readComposer } from "./tree";

// The name of the separate plugin, on purpose: its choice of send key carries over, and if another
// host still has it, only one of the two acts on a key.
const PLUGIN_ID = "composer-keys-legacy";
const STORAGE_KEY = `${PLUGIN_ID}.send-key`;
const COPIES = Symbol.for(`${PLUGIN_ID}.copies`);
const SEND_KEY = Symbol.for(`${PLUGIN_ID}.send-key`);
const page = globalThis as { [COPIES]?: object[]; [SEND_KEY]?: SendKey };

function readSendKey(): SendKey {
  // Prefer an explicit in-session choice over localStorage so read-only storage never masks toggles.
  if (page[SEND_KEY]) return page[SEND_KEY];
  try {
    return localStorage.getItem(STORAGE_KEY) === "enter" ? "enter" : "ctrl-enter";
  } catch {
    return "ctrl-enter";
  }
}

function writeSendKey(mode: SendKey): void {
  page[SEND_KEY] = mode;
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Keep the in-memory toggle working even when localStorage writes are blocked.
  }
}

export const sendWithCtrlEnter = () => writeSendKey("ctrl-enter");
export const sendWithEnter = () => writeSendKey("enter");

/** The composer's text area, if the event is in one that can be typed in. */
function composerOf(event: Event): HTMLTextAreaElement | null {
  const target = event.target as HTMLTextAreaElement | null;
  if (typeof target?.matches !== "function") return null;
  if (!target.matches("textarea[data-composer-input]")) return null;
  return target.readOnly || target.disabled ? null : target;
}

const read = (input: HTMLTextAreaElement) =>
  readComposer(input, input.closest('[data-testid="message-input-root"]'));

/** Replaces the text as typing would: Paseo hears of it, and Ctrl+Z brings the old text back. */
function replaceText(input: HTMLTextAreaElement, text: string): void {
  input.select();
  document.execCommand(text ? "insertText" : "delete", false, text);
  if (input.value === text) return;
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function take(event: Event): void {
  event.preventDefault();
  event.stopImmediatePropagation();
}

// Every host with this plugin loads its own copy into the same page; only the newest one acts.
export function startComposerKeys(): () => void {
  const copies = (page[COPIES] ??= []);
  const self = {};
  copies.push(self);
  const isActive = () => copies.at(-1) === self;

  const recalls = new WeakMap<HTMLTextAreaElement, Recall>();
  const compositions = new WeakMap<HTMLTextAreaElement, string>();
  let replaying = false;
  /** Ctrl+Enter was pressed while this composer's last syllable was still being composed. */
  let sendAfterSyllable: HTMLTextAreaElement | null = null;

  /** Lets Paseo handle Enter as if it was pressed like this; true if it did something with it. */
  function pressEnter(input: HTMLTextAreaElement, shiftKey: boolean): boolean {
    const init = { key: "Enter", code: "Enter", bubbles: true, cancelable: true, composed: true };
    replaying = true;
    try {
      return !input.dispatchEvent(new KeyboardEvent("keydown", { ...init, shiftKey }));
    } finally {
      replaying = false;
    }
  }

  const isRecalled = (input: HTMLTextAreaElement) =>
    recalls.get(input)?.isShowing(input.value) ?? false;

  /** The same as Paseo's own Enter: with a list of commands or files open, it picks from the list. */
  function send(input: HTMLTextAreaElement): void {
    if (isRecalled(input)) {
      // A recalled `/command` opens that list too, so send via React's callback instead of Enter.
      const { send: press, sendDisabled } = read(input);
      if (press) {
        press();
        return;
      }
      // Never fall back to plain Enter when Send is disabled or a recalled slash command could pick
      // a different autocomplete candidate.
      if (sendDisabled || /^\s*\//.test(input.value)) return;
    }
    pressEnter(input, false);
  }

  function handleEnter(event: KeyboardEvent, input: HTMLTextAreaElement): void {
    const sendKey = readSendKey();
    const action = enterAction(event, sendKey);
    if (action === "send") {
      // Paseo's own Enter only needs help with a recalled message.
      if (sendKey === "enter" && !isRecalled(input)) return;
      take(event);
      if (!event.repeat) send(input);
    } else if (action === "new-line") {
      // Shift+Enter never sends, but an open list of commands or files does take it.
      if (!isRecalled(input) && pressEnter(input, true)) event.preventDefault();
      event.stopImmediatePropagation();
    }
  }

  function handleArrow(event: KeyboardEvent, input: HTMLTextAreaElement): void {
    let recall = recalls.get(input);
    if (!recall) recalls.set(input, (recall = new Recall()));
    const text = recall.press(
      {
        key: event.key,
        hasModifier: event.shiftKey || event.ctrlKey || event.metaKey || event.altKey,
        text: input.value,
        selectionStart: input.selectionStart,
        selectionEnd: input.selectionEnd,
      },
      () => read(input).sentMessages,
    );
    if (text === null) return;
    take(event);
    replaceText(input, text);
  }

  function handleKeyDown(event: KeyboardEvent): void {
    if (replaying || !isActive() || event.defaultPrevented) return;
    const input = composerOf(event);
    if (!input) return;
    if (isComposing(event)) {
      if (event.repeat) return;
      const composition = compositions.get(input) ?? "";
      const wanted = isCtrlEnter(event) && readSendKey() === "ctrl-enter" && isHangul(composition);
      sendAfterSyllable = wanted ? input : null;
      return;
    }
    sendAfterSyllable = null;
    if (isEnter(event)) handleEnter(event, input);
    else if (event.key === "ArrowUp" || event.key === "ArrowDown") handleArrow(event, input);
  }

  // Browsers differ in whether a second keydown follows once the syllable is complete. If one did,
  // it has sent the message and cleared this; if not, releasing the key sends it.
  function handleKeyUp(event: KeyboardEvent): void {
    if (!sendAfterSyllable || !isEnter(event)) return;
    const input = sendAfterSyllable;
    sendAfterSyllable = null;
    if (isActive() && !isComposing(event) && composerOf(event) === input) send(input);
  }

  function handleComposition(event: CompositionEvent): void {
    const input = composerOf(event);
    if (input) compositions.set(input, event.data ?? "");
  }

  function handleCompositionEnd(event: CompositionEvent): void {
    const input = composerOf(event);
    if (input) compositions.delete(input);
  }

  function handleBlur(event: Event): void {
    const input = composerOf(event);
    if (!input) return;
    compositions.delete(input);
    if (sendAfterSyllable === input) sendAfterSyllable = null;
  }

  // Paseo's shortcuts listen on `window` and so come first; its composer, inside React, comes last.
  document.addEventListener("keydown", handleKeyDown, true);
  document.addEventListener("keyup", handleKeyUp, true);
  document.addEventListener("compositionstart", handleComposition, true);
  document.addEventListener("compositionupdate", handleComposition, true);
  document.addEventListener("compositionend", handleCompositionEnd, true);
  document.addEventListener("blur", handleBlur, true);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    const index = copies.indexOf(self);
    if (index >= 0) copies.splice(index, 1);
    document.removeEventListener("keydown", handleKeyDown, true);
    document.removeEventListener("keyup", handleKeyUp, true);
    document.removeEventListener("compositionstart", handleComposition, true);
    document.removeEventListener("compositionupdate", handleComposition, true);
    document.removeEventListener("compositionend", handleCompositionEnd, true);
    document.removeEventListener("blur", handleBlur, true);
  };
}

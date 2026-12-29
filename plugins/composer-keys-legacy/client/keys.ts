export type SendKey = "ctrl-enter" | "enter";

export interface KeyPress {
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  readonly isComposing: boolean;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}

/** The key belongs to an input method, such as one that is still building a Hangul syllable. */
export const isComposing = (event: KeyPress) => event.isComposing || event.keyCode === 229;

/** While composing, Windows calls every key "Process"; only `code` tells them apart. */
export const isEnter = (event: KeyPress) =>
  event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter";

/** Without Alt, because AltGr is Ctrl+Alt on Windows. */
export const isCtrlEnter = (event: KeyPress) =>
  isEnter(event) && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey;

/** What Enter should do, or null to leave it to Paseo. */
export function enterAction(event: KeyPress, sendKey: SendKey): "send" | "new-line" | null {
  if (!isEnter(event) || event.shiftKey) return null;
  if (sendKey === "ctrl-enter") return isCtrlEnter(event) ? "send" : "new-line";
  return event.ctrlKey || event.metaKey || event.altKey ? null : "send";
}

/** Hangul has no list of candidates to choose from, so ending a syllable never changes the text. */
export const isHangul = (text: string) => /^[\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\uac00-\ud7ff]+$/.test(text);

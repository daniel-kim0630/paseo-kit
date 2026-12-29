// Ported from Paseo 0.14's composer/recall.ts (Apache-2.0), so that it feels the same after an
// upgrade.

export interface ArrowPress {
  key: string;
  hasModifier: boolean;
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

/**
 * Walks the messages already sent to an agent from an empty composer, like a shell's Up/Down
 * history. A message stays recalled only while the composer still holds its exact text; the first
 * edit hands the arrows back to the caret.
 */
export class Recall {
  private recalled: { index: number; text: string } | null = null;

  /** True while the composer shows a recalled message that was not edited. */
  isShowing(text: string): boolean {
    return this.recalled !== null && this.recalled.text === text;
  }

  /**
   * The text the composer should show for this key, or null to leave the key to the composer.
   * `readSentMessages` is newest first and is only called for keys that recall acts on.
   */
  press(event: ArrowPress, readSentMessages: () => readonly string[]): string | null {
    const { key, text, selectionStart: caret } = event;
    if (key !== "ArrowUp" && key !== "ArrowDown") return null;
    if (event.hasModifier || caret !== event.selectionEnd) return null;

    const recalled = this.isShowing(text) ? this.recalled : null;
    if (!recalled) {
      this.recalled = null;
      if (key !== "ArrowUp" || text.length > 0) return null;
      return this.show(readSentMessages(), 0);
    }
    if (key === "ArrowUp") {
      if (text.slice(0, caret).includes("\n")) return null;
      return this.show(readSentMessages(), recalled.index + 1);
    }
    if (text.slice(caret).includes("\n")) return null;
    if (recalled.index === 0) {
      this.recalled = null;
      return "";
    }
    return this.show(readSentMessages(), recalled.index - 1);
  }

  private show(messages: readonly string[], index: number): string | null {
    const text = messages[index];
    if (text === undefined) return null;
    this.recalled = { index, text };
    return text;
  }
}

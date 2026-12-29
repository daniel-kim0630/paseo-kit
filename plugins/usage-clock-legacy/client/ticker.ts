import { focusManager } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

const SECOND = 1000;

const listeners = new Set<() => void>();
let current = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;
let unsubscribeFocus: (() => void) | null = null;

function tick(): void {
  current = Date.now();
  for (const listener of listeners) listener();
}

/** Runs only while someone can see a clock. */
function adjust(): void {
  const wanted = listeners.size > 0 && focusManager.isFocused();
  if (wanted && !timer) {
    timer = setInterval(tick, SECOND);
    tick();
  } else if (!wanted && timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** One second hand for all clocks, stopped while the window is hidden. */
export const ticker = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    unsubscribeFocus ??= focusManager.subscribe(adjust);
    adjust();
    return () => {
      listeners.delete(listener);
      adjust();
      if (listeners.size > 0) return;
      unsubscribeFocus?.();
      unsubscribeFocus = null;
    };
  },
  /** The time of the last tick, so everything drawn together agrees. */
  now(): number {
    if (!timer && Math.abs(Date.now() - current) >= SECOND) current = Date.now();
    return current;
  },
};

/**
 * Something worked out from the time. Draws the component again only when the result changes, so it
 * must be a plain value. `offset` turns this device's time into the daemon's.
 */
export function useLive<Value extends string | number | null>(
  offset: number,
  select: (now: number) => Value,
): Value {
  const read = () => select(ticker.now() + offset);
  return useSyncExternalStore(ticker.subscribe, read, read);
}

/** The current time, every second or in larger steps. */
export const useNow = (offset = 0, stepMs = 0): number =>
  useLive(offset, (now) => (stepMs > 0 ? Math.floor(now / stepMs) * stepMs : now));

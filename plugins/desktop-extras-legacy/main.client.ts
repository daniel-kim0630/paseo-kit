import { startComposerKeys } from "./client/composer/web";
import { startFileLinks } from "./client/links/web";

export { sendWithCtrlEnter, sendWithEnter } from "./client/composer/web";
export { connect, showWorkspace } from "./client/links/web";

/** Listens for clicks on file links and for the composer's keys. Never called on mobile. */
export function startPage(): () => void {
  const stopFileLinks = startFileLinks();
  const stopComposerKeys = startComposerKeys();
  return () => {
    stopComposerKeys();
    stopFileLinks();
  };
}

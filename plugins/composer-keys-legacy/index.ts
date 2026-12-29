import type { PluginContext } from "@getpaseo/plugin";
import { sendWithCtrlEnter, sendWithEnter, startComposerKeys } from "./main.client";

// Paseo 0.5 to 0.7 compiles this one file twice and cuts it by statement: the daemon bundle loses
// the *.client import and the `plugin.add…` statements. So every registration must be a plain
// `plugin.x(...)` statement, and nothing else here may touch an imported name in the daemon.
export default function contribute(plugin: PluginContext) {
  // These loaders have no plugin settings, so the choice is made in the Command Center.
  plugin.addCommandCenterItem({
    id: "send-with-ctrl-enter",
    title: "Composer: send with Ctrl+Enter (Enter adds a line)",
    icon: "Keyboard",
    keywords: ["send", "enter", "ctrl", "cmd", "shortcut", "composer", "전송", "단축키", "줄바꿈"],
    context: "global",
    onSelect: sendWithCtrlEnter,
  });
  plugin.addCommandCenterItem({
    id: "send-with-enter",
    title: "Composer: send with Enter (Paseo's default)",
    icon: "Keyboard",
    keywords: ["send", "enter", "shortcut", "composer", "전송", "단축키"],
    context: "global",
    onSelect: sendWithEnter,
  });
  // No registration of 0.5 or 0.6 runs when the app loads, but this function does. The daemon has
  // no `document` (nor the import), and neither do the mobile apps.
  return typeof document === "undefined" ? () => {} : startComposerKeys();
}

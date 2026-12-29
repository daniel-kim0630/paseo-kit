import type { PluginContext } from "@getpaseo/plugin";
import { openLinkRpc } from "./contracts.shared";
import { EditsPanel } from "./edits.client";
import { readEdits } from "./edits.server";
import { readEditsRpc } from "./edits.shared";
import { connect, sendWithCtrlEnter, sendWithEnter, showWorkspace, startPage } from "./main.client";
import { openLink } from "./main.server";

// elevated-dark, finder-links-legacy, composer-keys-legacy and a panel with the edited files as one
// plugin, because Paseo starts a Node process for each plugin.
//
// Paseo 0.5 to 0.7 compiles this one file twice and cuts it by statement: the daemon bundle loses
// the *.client import and the `plugin.add…` statements, the app bundle the *.server import and the
// `plugin.handle` statements. So every registration must be a plain `plugin.x(...)` statement in
// this file, and nothing else here may touch an imported name in the daemon.
export default function contribute(plugin: PluginContext) {
  // --- Themes ---
  // Paseo 0.5 to 0.7 builds its whole theme from these eight colors, so most of them do several jobs:
  //   background  sidebar, chat, terminal, and the text on accent buttons
  //   raised      cards, the composer and hovered rows
  //   control     menus, inputs, the selected row and tab
  //   border      every outline, but also your message bubbles, secondary buttons and badges
  //   ring        no focus ring: placeholders, faint text and quiet icons
  //   accent      primary buttons, switches, focus outlines and links
  // Status, diff and syntax colors are fixed by the app.
  plugin.addTheme({
    id: "emerald",
    name: "Elevated Emerald",
    appearance: "dark",
    colors: {
      background: "#0f1213",
      raised: "#22292c",
      control: "#2f393d",
      border: "#3f4b50",
      ring: "#9ba8ab",
      mutedForeground: "#bcc7c8",
      foreground: "#f4f7f6",
      accent: "#17c78d",
    },
  });
  plugin.addTheme({
    id: "azure",
    name: "Elevated Azure",
    appearance: "dark",
    colors: {
      background: "#0d1118",
      raised: "#1f2733",
      control: "#2d3746",
      border: "#3c495c",
      ring: "#9ba7bb",
      mutedForeground: "#bac4d4",
      foreground: "#f3f6fb",
      accent: "#5aa9ff",
    },
  });
  plugin.addTheme({
    id: "contrast",
    name: "Elevated Contrast",
    appearance: "dark",
    colors: {
      background: "#000000",
      raised: "#181d1f",
      control: "#293134",
      border: "#3f4b50",
      ring: "#a6b2b5",
      mutedForeground: "#d0d9da",
      foreground: "#ffffff",
      accent: "#2ee6a6",
    },
  });

  // --- File links ---
  plugin.handle(openLinkRpc, openLink);
  plugin.addCommandCenterItem({
    id: "show-workspace",
    title: "Show workspace folder in the file manager",
    icon: "FolderOpen",
    keywords: ["finder", "explorer", "folder", "reveal", "links"],
    context: "workspace",
    onSelect: showWorkspace,
  });
  // 0.7 hands the app side an RPC client when it loads. The braces matter: 0.7 cuts the inner
  // statement out of the daemon bundle, while 0.5 and 0.6 leave it in and rely on this check.
  if (typeof plugin.addClientSide === "function") {
    plugin.addClientSide(connect);
  }

  // --- Composer keys ---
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

  // --- Edited files ---
  // Without an open panel, neither side does anything: no timer, no subscription, no file access.
  plugin.handle(readEditsRpc, readEdits);
  plugin.addWorkspacePanel({
    id: "edits",
    title: "Edited files",
    icon: "FileDiff",
    context: "agent",
    locations: ["workspace", "explorer"],
    Component: EditsPanel,
  });
  plugin.addCommandCenterItem({
    id: "show-edits",
    title: "Show edited files (+/− lines)",
    icon: "FileDiff",
    keywords: ["edits", "changes", "diff", "files", "lines", "turn", "session", "수정", "변경", "파일"],
    context: "agent",
    onSelect({ openPanel }) {
      openPanel("edits", { location: "explorer" });
    },
  });

  // No registration of 0.5 or 0.6 runs when the app loads, but this function does. The daemon has
  // no `document` (nor the import), and neither do the mobile apps.
  return typeof document === "undefined" ? () => {} : startPage();
}

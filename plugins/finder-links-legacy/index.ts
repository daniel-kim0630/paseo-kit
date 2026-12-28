import type { PluginContext } from "@getpaseo/plugin";
import { openLinkRpc } from "./contracts.shared";
import { connect, showWorkspace, startFileLinks } from "./main.client";
import { openLink } from "./main.server";

// Paseo 0.5 to 0.7 compiles this one file twice and cuts it by statement: the daemon bundle loses
// the *.client import and the `plugin.add…` statements, the app bundle the *.server import and the
// `plugin.handle` statements. So every registration must be a plain `plugin.x(...)` statement.
export default function contribute(plugin: PluginContext) {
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
  // No registration of 0.5 or 0.6 runs when the app loads, but this function does. The daemon has
  // no `document` (nor the import), and neither do the mobile apps.
  return typeof document === "undefined" ? () => {} : startFileLinks();
}

declare const document: unknown;

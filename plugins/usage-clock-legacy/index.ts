import type { PluginContext } from "@getpaseo/plugin";
import { agentStatusRpc, limitsRpc, usageReportRpc } from "./contracts.shared";
import { contributePills, SessionPanel, UsageScreen } from "./main.client";
import { readAgentStatus, readLimits, readReport } from "./main.server";

// Paseo 0.5 to 0.7 compiles this one file twice and cuts it by statement: the daemon bundle loses
// the *.client import and the `plugin.add…` statements, the app bundle the *.server import and the
// `plugin.handle` statements. So every registration must be a plain `plugin.x(...)` statement, and
// nothing else here may touch an imported client or server name.
export default function contribute(plugin: PluginContext) {
  plugin.handle(usageReportRpc, readReport);
  plugin.handle(agentStatusRpc, readAgentStatus);
  plugin.handle(limitsRpc, readLimits);

  plugin.addSurface("usage", UsageScreen);
  plugin.addSidebarItem({
    id: "usage",
    title: "Usage & cache clock",
    icon: "Timer",
    surface: "usage",
  });
  plugin.addWorkspacePanel({
    id: "session",
    title: "Usage & cache clock",
    icon: "Timer",
    context: "agent",
    locations: ["workspace", "explorer"],
    Component: SessionPanel,
  });
  plugin.addCommandCenterItem({
    id: "open-session",
    title: "Open session usage & cache clock",
    icon: "Timer",
    keywords: ["cache", "ttl", "tokens", "cost", "session"],
    context: "agent",
    onSelect({ openPanel }) {
      openPanel("session");
    },
  });
  plugin.addCommandCenterItem({
    id: "open-usage",
    title: "Open usage & cache clock",
    icon: "Timer",
    keywords: ["cache", "ttl", "tokens", "cost", "limits"],
    context: "global",
    onSelect({ openSurface }) {
      openSurface("usage");
    },
  });
  // Composer pills arrived in 0.7. The braces matter: 0.7 cuts the inner statement out of the
  // daemon bundle, while 0.5 and 0.6 leave it in and rely on this check.
  if (typeof plugin.addClientSide === "function") {
    plugin.addClientSide(contributePills);
  }
  return () => {};
}

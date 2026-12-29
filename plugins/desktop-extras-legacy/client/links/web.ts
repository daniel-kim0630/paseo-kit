// The only module that touches the page. It runs in the desktop app and the browser, never on mobile.
import type { PluginClientContext, PluginWorkspaceCommandContext } from "@getpaseo/plugin";
import { openLinkRpc, type OpenLinkInput, type OpenLinkResult } from "../../contracts.shared";
import { decode, isLocalHref, searchableName } from "../../shared/href";

const PLUGIN_ID = "desktop-extras-legacy";

interface Element {
  readonly isConnected: boolean;
  closest(selector: string): Element | null;
  getAttribute(name: string): string | null;
  click(): void;
}
interface ClickEvent {
  readonly target: unknown;
  readonly button: number;
  readonly detail: number;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  preventDefault(): void;
  stopImmediatePropagation(): void;
}
type Listen = (type: "click", listener: (event: ClickEvent) => void, capture: true) => void;
declare const document: { addEventListener: Listen; removeEventListener: Listen };
declare const location: { readonly pathname: string };

type Rpc = PluginClientContext["rpc"];
interface OfficialConnection {
  rpc: Rpc;
  hostId: string;
}
let officialConnection: OfficialConnection | null = null;

/** Extracts the active host segment from `/h/<hostId>/...`, or null outside a host route. */
export function routeHost(pathname: string): string | null {
  const [, segment] = /^\/h\/([^/]+)(?:\/|$)/.exec(pathname) ?? [];
  return segment ? decode(segment) : null;
}

/**
 * 0.7 calls this when the app loads. Only bind the fallback RPC when the host id is known, so
 * multi-host pages never route a click to another computer's daemon.
 */
export function connect(context: { rpc: Rpc; host?: { id?: string } }): () => void {
  const hostId = context.host?.id;
  if (!hostId) return () => {};
  const entry: OfficialConnection = { rpc: context.rpc, hostId };
  officialConnection = entry;
  return () => {
    if (officialConnection === entry) officialConnection = null;
  };
}

/** Command Center item. In 0.5 and 0.6, it is also the one official way to bind this host's RPC. */
export async function showWorkspace(
  context: PluginWorkspaceCommandContext & { host?: { id?: string } },
): Promise<void> {
  const hostId =
    context.host?.id ?? (typeof location !== "undefined" ? routeHost(location.pathname) : null);
  if (hostId) connect({ rpc: context.rpc, host: { id: hostId } });
  const href = encodeURIComponent(context.workspace.directory);
  const { status, message } = await context.rpc(openLinkRpc, { href, action: "reveal" });
  // Paseo shows the message of an error thrown here.
  if (status === "missing") throw new Error(`Not found: ${context.workspace.directory}`);
  if (status !== "done") throw new Error(message ?? "The daemon must run on Windows or macOS.");
}

interface HostClient {
  invokePluginRpc(plugin: string, method: string, input: unknown): Promise<unknown>;
  getDirectorySuggestions?(input: object): Promise<{ entries: { path: string; kind: string }[] }>;
}
interface Surroundings {
  client?: HostClient;
  workspaceRoot?: string;
  toast?: { show(message: string, options?: { variant?: "error"; durationMs?: number }): void };
}
interface Fiber {
  readonly memoizedProps?: Partial<Surroundings> | string | null;
  readonly return: Fiber | null;
}

/**
 * What Paseo gives the message around a link: the connection of its host, the agent's folder and
 * the toasts. 0.5 and 0.6 have no API for this outside a plugin's own views, so it is read from
 * React's tree. All of 0.5 to 0.7 have a component with these three props around each message.
 */
export function surroundings(element: object): Surroundings {
  const key = Object.keys(element).find((name) => name.startsWith("__reactFiber$"));
  const found: Surroundings = {};
  let fiber = key ? (element as Record<string, Fiber | undefined>)[key] : undefined;
  while (fiber && !(found.client && found.toast)) {
    const props = fiber.memoizedProps;
    if (props && typeof props === "object") {
      if (typeof props.client?.invokePluginRpc === "function") {
        found.client ??= props.client;
        if (typeof props.workspaceRoot === "string") found.workspaceRoot ??= props.workspaceRoot;
      }
      if (typeof props.toast?.show === "function") found.toast ??= props.toast;
    }
    fiber = fiber.return ?? undefined;
  }
  return found;
}

/** Only used when the tree does not tell the folder. */
export function routeContext(pathname: string): Pick<OpenLinkInput, "agentId" | "workspaceId"> {
  const [, kind, segment] = /^\/h\/[^/]+\/(agent|workspace)\/([^/]+)/.exec(pathname) ?? [];
  if (!segment) return {};
  const id = decodeURIComponent(segment);
  if (kind === "agent") return { agentId: id };
  if (!id.startsWith("b64_")) return { workspaceId: id };
  const bytes = atob(id.slice(4).replaceAll("-", "+").replaceAll("_", "/"));
  const decoded = new TextDecoder().decode(Uint8Array.from(bytes, (byte) => byte.charCodeAt(0)));
  return { workspaceId: decoded };
}

/** Bare names are common in replies; like Paseo, look for them in the whole workspace. */
async function search(href: string, { client, workspaceRoot }: Surroundings) {
  const query = searchableName(href);
  if (!query || !workspaceRoot || !client?.getDirectorySuggestions) return null;
  const { entries } = await client.getDirectorySuggestions({
    query,
    cwd: workspaceRoot,
    includeFiles: true,
    includeDirectories: false,
    matchMode: "suffix",
    limit: 1,
  });
  const file = entries.find(({ kind }) => kind === "file");
  return file ? encodeURIComponent(`${workspaceRoot}/${file.path}`) : null;
}

async function follow(
  href: string,
  action: OpenLinkInput["action"],
  around: Surroundings,
  send: (input: OpenLinkInput) => Promise<OpenLinkResult>,
): Promise<"handled" | "leave-to-paseo"> {
  const place = around.workspaceRoot
    ? { cwd: around.workspaceRoot }
    : routeContext(location.pathname);
  let result = await send({ href, action, ...place });
  if (result.status === "missing") {
    const found = await search(href, around).catch(() => null);
    if (found) result = await send({ href: found, action, ...place });
  }
  if (result.status === "unsupported") return "leave-to-paseo";
  if (result.status === "done") return "handled";

  const say = (message: string, variant?: "error") => {
    if (around.toast) around.toast.show(message, { variant, durationMs: 5000 });
    else console.warn(`[${PLUGIN_ID}] ${message}`);
  };
  if (result.status === "revealed-instead") {
    say("Shown in its folder: this type is not opened from a link because it could run code.");
  } else if (result.status === "missing") {
    say(`File not found: ${decode(href)}`, "error");
  } else {
    say(result.message ?? "Could not open the link.", "error");
  }
  return "handled";
}

// Shared by the copies of this plugin that several hosts load, and with the separate
// finder-links-legacy, so that they do not take each other's clicks.
const REPLAYING = Symbol.for("finder-links-legacy.replaying");
const page = globalThis as { [REPLAYING]?: boolean };

function clickAgain(element: Element): void {
  if (!element.isConnected) return;
  page[REPLAYING] = true;
  try {
    element.click();
  } finally {
    page[REPLAYING] = false;
  }
}

function handleClick(event: ClickEvent): void {
  if (page[REPLAYING] || event.button !== 0) return;
  if (event.ctrlKey || event.metaKey || event.shiftKey) return;
  const element = event.target as Element | null;
  if (typeof element?.closest !== "function") return;
  const anchor = element.closest("a[href]");
  const href = anchor?.getAttribute("href") ?? "";
  // Require the assistant-message container (present in Paseo 0.5 through 0.12) so links outside
  // replies are never intercepted even if they share a style.
  if (!anchor?.closest('[data-testid="assistant-message"]')) return;
  if (!isLocalHref(href)) return;

  const around = surroundings(element);
  const { client } = around;
  const pageHost = routeHost(location.pathname);
  const fallback =
    officialConnection && pageHost && officialConnection.hostId === pageHost
      ? officialConnection.rpc
      : null;
  let send: (input: OpenLinkInput) => Promise<OpenLinkResult>;
  if (client) {
    send = async (input) =>
      openLinkRpc.output.parse(await client.invokePluginRpc(PLUGIN_ID, openLinkRpc.name, input));
  } else if (fallback) {
    send = (input) => fallback(openLinkRpc, input);
  } else {
    return;
  }

  event.preventDefault();
  event.stopImmediatePropagation();
  // The second click of a double-click would open a second window.
  if (event.detail > 1) return;
  follow(href, event.altKey ? "open" : "reveal", around, send).then(
    (outcome) => {
      if (outcome === "leave-to-paseo") clickAgain(element);
    },
    (error: unknown) => {
      // For example, the link belongs to a host without this plugin.
      console.warn(`[${PLUGIN_ID}] Left the link to Paseo`, error);
      clickAgain(element);
    },
  );
}

export function startFileLinks(): () => void {
  document.addEventListener("click", handleClick, true);
  return () => document.removeEventListener("click", handleClick, true);
}

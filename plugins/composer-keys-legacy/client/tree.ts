// What Paseo knows about a composer. 0.5 to 0.7 have no API to read an agent's messages or to send
// the composer from the app, so both are read from React's tree. All of 0.5 to 0.7 (and 0.12) name
// these props alike.

export interface Fiber {
  readonly stateNode: unknown;
  readonly memoizedProps: unknown;
  readonly return: Fiber | null;
  readonly child: Fiber | null;
  readonly sibling: Fiber | null;
}

interface StreamItem {
  kind: string;
  id: string;
  text?: unknown;
}
interface KnownProps {
  agentId?: unknown;
  serverId?: unknown;
  /** The chat: finished items, and in `segments.liveHead` those of the running turn. */
  streamItems?: unknown;
  segments?: { liveHead?: unknown };
  /** The Send button. */
  onDefaultSendAction?: unknown;
  isSendButtonDisabled?: unknown;
}
interface Place {
  agentId?: string;
  serverId?: string;
  /** Inside the composer that is looked for. */
  inComposer: boolean;
  chat?: Chat;
}
interface Chat {
  agentId?: string;
  serverId?: string;
  items: StreamItem[];
}

export interface ComposerView {
  /** Newest first, without back-to-back repeats, as in Paseo 0.14. */
  sentMessages: string[];
  /** Presses Send; missing while Send is disabled or unavailable. */
  send?: () => void;
  /** True when the Send button is explicitly disabled in React's tree. */
  sendDisabled?: boolean;
}

/** An element's own fiber can be the outdated one of React's two trees, so start from the root. */
function currentRoot(element: object): Fiber | null {
  const key = Object.keys(element).find((name) => name.startsWith("__reactFiber$"));
  let fiber = key ? (element as Record<string, Fiber | undefined>)[key] : undefined;
  while (fiber?.return) fiber = fiber.return;
  return (fiber?.stateNode as { current?: Fiber } | null | undefined)?.current ?? null;
}

const asItems = (value: unknown): StreamItem[] => (Array.isArray(value) ? value : []);
const asString = (value: unknown, otherwise?: string) =>
  typeof value === "string" ? value : otherwise;

/** `root` is the element around the composer's `input` and buttons. */
export function readComposer(input: object, root: object | null): ComposerView {
  const chats: Chat[] = [];
  let owner: Place | undefined;
  let send: (() => void) | undefined;
  let sendDisabled = false;

  const visit = (first: Fiber | null, parent: Place): void => {
    for (let fiber = first; fiber; fiber = fiber.sibling) {
      let place = parent;
      const props = fiber.memoizedProps as KnownProps | string | null;
      if (props && typeof props === "object") {
        if (typeof props.agentId === "string" || typeof props.serverId === "string") {
          place = {
            ...place,
            agentId: asString(props.agentId, place.agentId),
            serverId: asString(props.serverId, place.serverId),
          };
        }
        if (Array.isArray(props.streamItems)) {
          const { agentId, serverId } = place;
          const chat = { agentId, serverId, items: [...asItems(props.streamItems)] };
          chats.push(chat);
          place = { ...place, chat };
        } else if (place.chat && Array.isArray(props.segments?.liveHead)) {
          place.chat.items.push(...asItems(props.segments.liveHead));
          place = { ...place, chat: undefined };
        }
        if (place.inComposer && props.isSendButtonDisabled === true) sendDisabled = true;
        if (
          place.inComposer &&
          typeof props.onDefaultSendAction === "function" &&
          props.isSendButtonDisabled !== true
        ) {
          send ??= props.onDefaultSendAction as () => void;
        }
      }
      if (fiber.stateNode === input) owner = place;
      if (root && fiber.stateNode === root) place = { ...place, inComposer: true };
      visit(fiber.child, place);
    }
  };
  visit(currentRoot(input), { inComposer: false });

  // Require both agentId and serverId so multi-host pages never pull another server's chat.
  const chat = chats.find(
    ({ agentId, serverId }) =>
      agentId !== undefined &&
      serverId !== undefined &&
      agentId === owner?.agentId &&
      serverId === owner.serverId,
  );
  return {
    sentMessages: sentMessages(chat?.items ?? []),
    send: sendDisabled ? undefined : send,
    sendDisabled,
  };
}

function sentMessages(items: readonly StreamItem[]): string[] {
  const seen = new Set<string>();
  const messages: string[] = [];
  for (const { kind, id, text } of [...items].reverse()) {
    if (kind !== "user_message" || typeof text !== "string" || !text.trim() || seen.has(id)) continue;
    seen.add(id);
    // As the text area will hold it.
    const message = text.replace(/\r\n?/g, "\n");
    if (messages.at(-1) !== message) messages.push(message);
  }
  return messages;
}

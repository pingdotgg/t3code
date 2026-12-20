import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { htmlRenderFromToolItem, mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import { createStore, useStore } from "zustand";
import { shallow } from "zustand/vanilla/shallow";
import {
  memo,
  use,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { ComposerHandleContext, useComposerHandleContext } from "../composerHandleContext";
import { flushSync } from "react-dom";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { setResizePaused } from "../lib/observeResize";
import { keepRecentChats, preparedChats } from "../threadSwitch";
import { ThreadShowContext } from "../state/useVisibleAtom";
import { pausableRegistry } from "../state/pausedRegistry";
import { useComposerDraftStore, type DraftSessionState } from "../composerDraftStore";
import { useRightPanelSheetLayout } from "../hooks/useRightPanelSheetLayout";
import {
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../previewMiniPlayerStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import {
  readThreadShell,
  useQuietThreadVisibleTurnItems,
  useQuietThreadShellSelector,
} from "../state/entities";
import { environmentUnreachableAtom } from "../state/presentation";
import { environmentThreadShells } from "../state/threads";
import { useThreadPopout } from "../threadPopoutStore";
import ChatView from "./ChatView";
import { PortalContainerContext } from "./ui/portal-container";
import { BackgroundThreadContext, HiddenThreadContext } from "./chat/backgroundThread";
import { TerminalDrawerHost } from "./chat/ChatTerminalDrawers";
import { useThreadIntent } from "./sidebar/useThreadIntentPrefetch";

// scopedThreadKey treats a ref with a projectId field as a project, even if it has a threadId.
type DraftLocation = Pick<DraftSessionState, "environmentId" | "threadId" | "worktreePath"> & {
  draftProjectId: DraftSessionState["projectId"];
};
type Chat = ComponentProps<typeof ChatView> &
  ({ routeKind: "server" } | ({ routeKind: "draft" } & DraftLocation));

function ownsDraft(chat: DraftLocation, draft: DraftSessionState | null) {
  return (
    draft?.environmentId === chat.environmentId &&
    draft.threadId === chat.threadId &&
    draft.projectId === chat.draftProjectId &&
    draft.worktreePath === chat.worktreePath
  );
}

type Slot = { id: number; chat: Chat };

const CAPACITY = 6;

function place(slots: readonly Slot[], chat: Chat, position: number, limit: number) {
  const match = slots.find((slot) => scopedThreadKey(slot.chat) === scopedThreadKey(chat));
  if (match && slots[position] === match && shallow(match.chat, chat)) return slots;
  const previous =
    match ?? (position === 0 ? slots[0] : slots.length >= limit ? slots.at(-1) : undefined);
  const next = slots.filter((slot) => slot !== previous);
  const id = previous?.id ?? next.reduce((max, slot) => Math.max(max, slot.id + 1), 0);
  next.splice(position, 0, { id, chat });
  return next;
}

type ThreadDeckProps = Chat & { background: boolean };

export const ThreadDeck = keepRecentChats ? RecentChats : SingleChat;

function SingleChat({ background, ...chat }: ThreadDeckProps) {
  return (
    <BackgroundThreadContext value={background}>
      <HiddenThreadContext value={background}>
        <ChatView {...chat} />
      </HiddenThreadContext>
    </BackgroundThreadContext>
  );
}

function RecentChats({ background, ...chat }: ThreadDeckProps) {
  const [deck] = useState(() =>
    createStore(() => ({
      recent: [] as readonly Slot[],
      slowCount: 0,
      resumeAt: 0,
    })),
  );
  const { recent, slowCount, resumeAt } = useStore(deck);
  const lastShown = useRef(new WeakMap<Chat, number>());
  const { hover: intent } = useThreadIntent();
  const current = scopedThreadKey(chat);
  const watchingRun = useQuietThreadShellSelector(
    chat,
    (shell) => !!shell && isThreadWorking(shell),
  );
  const shown = place(recent, chat, 0, CAPACITY);
  const prepare =
    !background &&
    intent &&
    intent.startedAt >= resumeAt &&
    scopedThreadKey(intent.ref) !== current &&
    shown === recent
      ? intent.ref
      : null;
  const slots = prepare ? place(shown, { ...prepare, routeKind: "server" }, 1, CAPACITY) : shown;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only committed routes may evict a slot, including history navigations
  useLayoutEffect(() => {
    if (slots === recent) {
      if (slots.length < 2 || !watchingRun) return;
      // While watching a run, old timelines still cost a size check every frame.
      // Release settled chats once switching stops, keeping drafts and other runs.
      const timer = window.setTimeout(() => {
        const keep = slots.filter(({ chat }, index) => {
          if (index === 0 || chat.routeKind === "draft" || (index === 1 && prepare !== null))
            return true;
          const shell = readThreadShell(chat);
          return shell && isThreadWorking(shell);
        });
        if (keep.length < slots.length) deck.setState({ recent: keep });
      }, 5_000);
      return () => window.clearTimeout(timer);
    }
    const previous = recent[0];
    const missed =
      previous && shown[0]?.id === previous.id && scopedThreadKey(previous.chat) !== current;
    const measured =
      prepare &&
      intent &&
      slots !== shown &&
      !recent.some(({ chat }) => scopedThreadKey(chat) === scopedThreadKey(prepare));
    const now = performance.now();
    if (previous && shown !== recent) lastShown.current.set(previous.chat, now);
    const count = measured ? (now - intent.startedAt > 250 ? slowCount + 1 : 0) : slowCount;
    deck.setState({
      recent: slots,
      slowCount: count >= 2 ? 0 : count,
      resumeAt: count >= 2 ? now + 30_000 : resumeAt,
    });
    // Reuse the current view on a miss and restore the previous chat after paint.
    // Delay eviction during rapid navigation only while all slots are in use.
    if (missed && now >= resumeAt && !prepare) {
      const oldest = slots[CAPACITY - 1];
      const lastUse = oldest && lastShown.current.get(oldest.chat);
      requestAnimationFrame(() =>
        setTimeout(
          () => {
            if (deck.getState().recent !== slots) return;
            const old = previous.chat;
            if (
              old.routeKind === "draft" &&
              !ownsDraft(old, useComposerDraftStore.getState().getDraftSession(old.draftId))
            )
              return;
            deck.setState({ recent: place(slots, previous.chat, 1, CAPACITY) });
          },
          lastUse !== undefined && now - lastUse < 10_000 ? 1000 : 0,
        ),
      );
    }
  }, [slots, shown, recent, deck, prepare, intent, slowCount, resumeAt, current, watchingRun]);

  return (
    <TerminalDrawerHost>
      <div className="relative isolate min-h-0 flex-1">
        {slots
          .toSorted((a, b) => a.id - b.id)
          .map(({ id, chat }) => (
            <ThreadSlot
              key={id}
              chat={chat}
              active={scopedThreadKey(chat) === current}
              preparing={prepare !== null && scopedThreadKey(chat) === scopedThreadKey(prepare)}
              background={background}
            />
          ))}
      </div>
    </TerminalDrawerHost>
  );
}

const ThreadSlot = memo(function ThreadSlot({
  chat,
  active,
  preparing,
  background,
}: {
  chat: Chat;
  active: boolean;
  preparing: boolean;
  background: boolean;
}) {
  const parent = use(RegistryContext);
  const [atoms] = useState(() => pausableRegistry(parent, !active || background));
  const missing = useQuietThreadShellSelector(
    !active && chat.routeKind === "server" ? chat : null,
    (shell) => !shell || !!shell.archivedAt || !!shell.deletedAt,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- apply the live rows that hover already fetched before the click
  useLayoutEffect(() => {
    const hovered = preparing ? readThreadShell(chat) : null;
    atoms.setPaused(background || (!active && !(hovered && isThreadWorking(hovered))));
  }, [active, background, preparing, chat, atoms]);
  const hidden = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const unreachable = useAtomValue(environmentUnreachableAtom(chat.environmentId));
  const poppedOut = useThreadPopout(chat);
  const draft = useComposerDraftStore(
    (s) => chat.routeKind === "draft" && ownsDraft(chat, s.getDraftSession(chat.draftId)),
  );
  const sheet = useRightPanelSheetLayout();
  const player = usePreviewMiniPlayerStore((s) =>
    selectThreadPreviewMiniPlayer(s.byThreadKey, chat),
  );
  const panel = useRightPanelStore((s) => selectThreadRightPanelState(s.byThreadKey, chat));
  const unavailable =
    !active &&
    (unreachable ||
      !!poppedOut ||
      hidden.has(threadKey(chat)) ||
      (chat.routeKind === "draft" ? !draft : missing) ||
      !!player ||
      (panel.isOpen &&
        (sheet ||
          (panel.activeSurfaceId !== null &&
            panel.activeSurfaceId !== "diff" &&
            panel.activeSurfaceId !== "files"))));
  if (unavailable) return null;
  return (
    <RegistryContext value={atoms.registry}>
      <SlotContent
        chat={chat}
        active={active}
        background={background}
        preparing={preparing}
        resume={() => atoms.setPaused(false)}
      />
    </RegistryContext>
  );
});

const SlotChat = memo(ChatView);

function SlotContent({
  chat,
  active,
  background,
  preparing,
  resume,
}: {
  chat: Chat;
  active: boolean;
  background: boolean;
  preparing: boolean;
  resume: () => void;
}) {
  const composer = useComposerHandleContext();
  const [portals] = useState(() => document.createElement("div"));
  const [onShow] = useState(() => new Set<() => void>());
  // Embedded documents must stop on exit. A placeholder would change the list height.
  const retained = !active && chat.routeKind === "server" ? chat : null;
  const rows = useQuietThreadVisibleTurnItems(retained);
  // Read the paused snapshot. A hover can render this slot after the live run has finished.
  const updated = useQuietThreadShellSelector(retained, (shell) => shell?.updatedAt);
  const drop = rows.some(
    ({ item }) =>
      item.type === "dynamic_tool" && (htmlRenderFromToolItem(item) || mcpAppFromToolItem(item)),
  );
  const inactive = !active || background;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- body portals must leave the document with their chat, including portals opened by a side chat
  useInsertionEffect(() => {
    if (inactive || drop) return;
    document.body.append(portals);
    return () => portals.remove();
  }, [inactive, drop, portals]);
  if (drop) return null;
  return (
    <div
      ref={(element) => {
        if (!element) return;
        if (active || preparing) setResizePaused(element, false);
        preparedChats.set(element, {
          portals,
          show: () => {
            setResizePaused(element, false);
            // Legend applies its end pin on the next frame. Preserve it while
            // applying local changes without moving someone reading older rows.
            const shell = readThreadShell(chat);
            const list =
              shell && (shell.updatedAt !== updated || isThreadWorking(shell))
                ? element.querySelector<HTMLElement>(".messages-timeline-scroll")
                : null;
            const pinned = list && list.scrollHeight - list.scrollTop - list.clientHeight <= 1;
            flushSync(resume);
            if (list && pinned) list.scrollTop = list.scrollHeight;
            return onShow;
          },
        });
        if (active) return;
        for (const media of element.querySelectorAll<HTMLMediaElement>("audio,video"))
          media.pause();
        if (preparing) return;
        // Let the list finish measuring before pausing its observers.
        const timer = window.setTimeout(() => {
          if (element.inert) setResizePaused(element, true);
        }, 500);
        return () => window.clearTimeout(timer);
      }}
      data-thread-slot={scopedThreadKey(chat)}
      data-thread-environment={chat.environmentId}
      data-thread-route={
        chat.routeKind === "draft" ? `draft:${chat.draftId}` : scopedThreadKey(chat)
      }
      inert={!active}
      aria-hidden={!active}
      className="absolute inset-0 z-10 flex flex-col bg-background data-resize-paused:[content-visibility:hidden] [&[inert]]:z-0"
    >
      <BackgroundThreadContext value={inactive}>
        <HiddenThreadContext value={inactive}>
          <ComposerHandleContext value={active ? composer : null}>
            <ThreadShowContext value={inactive ? onShow : null}>
              <PortalContainerContext value={portals}>
                <SlotChat {...chat} />
              </PortalContainerContext>
            </ThreadShowContext>
          </ComposerHandleContext>
        </HiddenThreadContext>
      </BackgroundThreadContext>
    </div>
  );
}

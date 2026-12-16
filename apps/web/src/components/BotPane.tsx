import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BotIcon, ChevronDownIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  closeBotPane,
  createBotThread,
  type BotThreadCreationFailure,
  useBotPaneStore,
} from "../botPane";
import { ComposerHandleContext } from "../composerHandleContext";
import { isElectron } from "../env";
import { updateClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import type { SideChatParentPanel } from "../lib/sideChatPane";
import { cn } from "../lib/utils";
import { requestWorkspaceFocus } from "../lib/workspaceFocus";
import { botEnvironmentIdsAtom, botTargetAtom } from "../state/bot";
import { useQuietThreadShell } from "../state/entities";
import { useEnvironmentIdentities, useEnvironmentMachines } from "../state/environments";
import { useThreadPopout } from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";
import ChatView from "./ChatView";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { PoppedOutThreadState } from "./ThreadPopoutHost";
import { WorkspacePageHeader } from "./WorkspacePageHeader";
import { BackgroundThreadContext } from "./chat/backgroundThread";
import { useBotPaneJoined } from "./sidebar/SidebarBotBand";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "./ui/menu";
import { Spinner } from "./ui/spinner";

/**
 * The bot's conversation as a sheet over the main pane, below the title bar. The page waits
 * behind it as it was, its top showing above the sheet. The sidebar stays live beside it: its bot
 * button closes the pane, and choosing a thread or a page there leaves it. Mounted in the main
 * column.
 */
export function BotPane() {
  const target = useAtomValue(botTargetAtom);
  return target === null ? null : <BotPaneView target={target} />;
}

export function BotPaneView({ target }: { readonly target: BotTarget }) {
  const open = useBotPaneStore((state) => state.open);
  const joined = useBotPaneJoined();
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  return (
    <>
      <div
        ref={setContainer}
        className="absolute inset-0 z-(--z-sheet) overflow-clip bg-black/5 empty:hidden dark:bg-black/40"
      />
      {container === null ? null : (
        <DialogPrimitive.Root
          open={open}
          // Not modal: the sidebar beside the pane stays usable, and presses there never close it.
          modal={false}
          disablePointerDismissal
          onOpenChange={(nextOpen, eventDetails) => {
            if (nextOpen) return;
            // Base UI's dismiss handler fires on held Esc repeats, on an Esc a control already
            // used, and on an Esc pressed outside the pane, in the sidebar or a popup. ProseMirror
            // cancels every Esc in the editor, so there the composer stops the propagation of an
            // Esc it used, and a cancelled one is still the pane's.
            if (eventDetails.reason === "escape-key") {
              const { event } = eventDetails;
              const { target } = event;
              const outside =
                target instanceof Node &&
                target !== document.body &&
                !popupRef.current?.contains(target);
              const inEditor = target instanceof Element && target.closest(".ProseMirror");
              if (event.repeat || outside || (event.defaultPrevented && !inEditor)) {
                return eventDetails.cancel();
              }
            }
            closeBotPane();
          }}
        >
          <DialogPrimitive.Portal container={container}>
            <DialogPrimitive.Popup
              ref={popupRef}
              initialFocus={popupRef}
              // Composer shortcuts and type-to-focus treat a sheet as a layer the chat may live in.
              data-slot="sheet-popup"
              className={cn(
                "absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-clip bg-background surface-grain text-foreground outline-none md:inset-x-4 md:top-(--workspace-topbar-height) md:bottom-4 md:rounded-xl md:shadow-sm md:ring-1 md:ring-border",
                joined && "md:rounded-tl-none",
              )}
            >
              <BotPaneHeader environmentId={target.environmentId} joined={joined} />
              <BotPaneBody target={target} />
            </DialogPrimitive.Popup>
            {/* The sidebar's bot tab, carried across the gap to the sheet. */}
            {joined ? (
              <div
                aria-hidden
                className="pointer-events-none absolute top-(--workspace-topbar-height) left-0 h-(--bot-tab-height) w-4 bg-background surface-grain shadow-bot-pane-bridge after:absolute after:top-full after:right-0 after:size-(--radius-xl) after:bg-bot-pane-corner"
              />
            ) : null}
          </DialogPrimitive.Portal>
        </DialogPrimitive.Root>
      )}
    </>
  );
}

function BotPaneBody({ target }: { readonly target: BotTarget }) {
  const routeTarget = useThreadRouteTarget();
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  // The page now shows the bot itself; the pane is closing and must not be a second chat.
  const routeShowsBot =
    routeTarget?.kind === "server" &&
    routeTarget.threadRef.environmentId === target.environmentId &&
    routeTarget.threadRef.threadId === target.threadId;
  if (routeShowsBot) return null;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <BotPaneThread key={scopedThreadKey(threadRef)} target={target} threadRef={threadRef} />
    </div>
  );
}

function BotPaneHeader({
  environmentId,
  joined,
}: {
  readonly environmentId: EnvironmentId;
  readonly joined: boolean;
}) {
  const gt = useGT();
  const identities = useEnvironmentIdentities();
  const machines = useEnvironmentMachines();
  const botEnvironmentIds = useAtomValue(botEnvironmentIdsAtom);
  const labelOf = (id: EnvironmentId) =>
    identities.find((identity) => identity.environmentId === id)?.label ?? id;
  const machine = labelOf(environmentId);
  const title = gt`Bot · ${{ machine }}`;
  const identity = (
    <>
      {joined ? (
        <EnvironmentMachineIcon
          aria-hidden
          kind={machines.get(environmentId) ?? "server"}
          className="size-4 shrink-0 text-muted-foreground"
        />
      ) : (
        <BotIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      )}
      <span className="min-w-0 truncate text-sm font-medium">{joined ? machine : title}</span>
    </>
  );
  return (
    <WorkspacePageHeader
      electron={isElectron}
      // Wider than a phone the sheet starts below the title bar and its window buttons, and its
      // header has the height of the sidebar's bot tab.
      className="gap-2 md:pl-(--workspace-gutter-start)! md:[--workspace-topbar-height:var(--bot-tab-height)]"
    >
      <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
      {botEnvironmentIds.length > 1 ? (
        <Menu>
          <MenuTrigger
            render={<Button size="sm" variant="ghost" className="-ml-2 min-w-0 shrink" />}
            aria-label={title}
          >
            {identity}
            <ChevronDownIcon />
          </MenuTrigger>
          <MenuPopup align="start">
            <MenuRadioGroup
              value={environmentId}
              onValueChange={(next: EnvironmentId) =>
                void updateClientSettings({ botEnvironmentId: next })
              }
            >
              {botEnvironmentIds.map((id) => (
                <MenuRadioItem key={id} value={id} closeOnClick>
                  <span>{labelOf(id)}</span>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
      ) : (
        identity
      )}
    </WorkspacePageHeader>
  );
}

// The page behind is inert while the pane is open, so the only composer to focus is the pane's.
const focusComposerOnMount = (node: HTMLDivElement | null) => {
  if (node !== null) requestWorkspaceFocus({ area: "composer" });
};

function BotPaneThread({
  target,
  threadRef,
}: {
  readonly target: BotTarget;
  readonly threadRef: ScopedThreadRef;
}) {
  const navigate = useNavigate();
  const shell = useQuietThreadShell(threadRef);
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  const threadKey = scopedThreadKey(threadRef);
  const failure = useBotPaneStore((state) =>
    state.creation?.threadKey === threadKey ? state.creation.failure : null,
  );
  const missing = shell === null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates the bot thread on its machine when the pane shows a bot that has none yet
  useEffect(() => {
    if (missing) createBotThread(target);
  }, [missing, target]);
  // The diff panel and the terminal drawer belong to the full thread view, so both lead there.
  const openFull = () =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: openFull,
    runShellCommand: openFull,
  };
  if (poppedOut) return <PoppedOutThreadState threadRef={threadRef} />;
  if (shell === null) {
    return failure === null ? (
      <Empty className="flex-1">
        <Spinner size="md" tone="muted" />
      </Empty>
    ) : (
      <BotThreadCreationFailed failure={failure} onRetry={() => createBotThread(target)} />
    );
  }
  return (
    // The attribute is how the embedded chat knows the keyboard is meant for it.
    <div
      data-side-chat-pane={threadRef.threadId}
      className="flex min-h-0 flex-1 flex-col"
      ref={focusComposerOnMount}
    >
      <BackgroundThreadContext value>
        <ComposerHandleContext value={null}>
          <ChatView
            environmentId={threadRef.environmentId}
            threadId={threadRef.threadId}
            routeKind="server"
            embedded={panel}
          />
        </ComposerHandleContext>
      </BackgroundThreadContext>
    </div>
  );
}

function BotThreadCreationFailed({
  failure,
  onRetry,
}: {
  readonly failure: BotThreadCreationFailure;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyTitle>
          <T>Could not start the bot</T>
        </EmptyTitle>
        <EmptyDescription>
          {failure.kind === "no-model" ? (
            <T>This machine has no model to run it. Set up a provider in Settings.</T>
          ) : (
            (thrownErrorMessage(failure.error, messages) ?? gt`An error occurred.`)
          )}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center">
        <Button size="sm" onClick={onRetry}>
          <T>Try again</T>
        </Button>
      </EmptyContent>
    </Empty>
  );
}

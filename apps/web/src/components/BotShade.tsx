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
  closeBotShade,
  createBotThread,
  type BotThreadCreationFailure,
  useBotShadeStore,
} from "../botShade";
import { ComposerHandleContext } from "../composerHandleContext";
import { updateClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import type { SideChatParentPanel } from "../lib/sideChatPane";
import { requestWorkspaceFocus } from "../lib/workspaceFocus";
import { botEnvironmentIdsAtom, botTargetAtom } from "../state/bot";
import { useQuietThreadShell } from "../state/entities";
import { useEnvironmentIdentities } from "../state/environments";
import { useThreadPopout } from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";
import ChatView from "./ChatView";
import { PoppedOutThreadState } from "./ThreadPopoutHost";
import { BackgroundThreadContext } from "./chat/backgroundThread";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "./ui/menu";
import { PortalContainerContext } from "./ui/portal-container";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "./ui/sheet";
import { Spinner } from "./ui/spinner";

/**
 * The bot's conversation, pulled down over the main pane like a shade. The sidebar stays in view
 * beside it, so a press on the band (outside the shade) closes it again. Mounted inside the
 * sidebar provider, whose state and width place the container beside the sidebar.
 */
export function BotShade() {
  const target = useAtomValue(botTargetAtom);
  return target === null ? null : <BotShadeSheet target={target} />;
}

export function BotShadeSheet({ target }: { readonly target: BotTarget }) {
  const open = useBotShadeStore((state) => state.open);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  return (
    <>
      <div
        ref={setContainer}
        className="fixed inset-y-0 end-0 start-0 z-(--z-sheet) empty:hidden md:group-data-[sidebar-state=expanded]/sidebar-wrapper:start-(--sidebar-width)"
      />
      {container === null ? null : (
        <PortalContainerContext value={container}>
          <Sheet
            open={open}
            onOpenChange={(nextOpen, eventDetails) => {
              if (nextOpen) return;
              // Base UI's dismiss handler fires on held Esc repeats, and on an Esc a control
              // already used. ProseMirror cancels every Esc in the editor, so there the composer
              // stops the propagation of an Esc it used, and a cancelled one is still the shade's.
              if (eventDetails.reason === "escape-key") {
                const { event } = eventDetails;
                const inEditor =
                  event.target instanceof Element && event.target.closest(".ProseMirror");
                if (event.repeat || (event.defaultPrevented && !inEditor)) {
                  return eventDetails.cancel();
                }
              }
              closeBotShade();
            }}
          >
            <SheetPopup
              ref={popupRef}
              contained
              side="top"
              showCloseButton={false}
              initialFocus={popupRef}
              className="row-span-2 mt-(--workspace-topbar-height)"
            >
              <PortalContainerContext value={undefined}>
                <BotShadeBody target={target} />
              </PortalContainerContext>
            </SheetPopup>
          </Sheet>
        </PortalContainerContext>
      )}
    </>
  );
}

function BotShadeBody({ target }: { readonly target: BotTarget }) {
  const gt = useGT();
  const routeTarget = useThreadRouteTarget();
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  // The page now shows the bot itself; the shade is on its way up and must not be a second chat.
  const routeShowsBot =
    routeTarget?.kind === "server" &&
    routeTarget.threadRef.environmentId === target.environmentId &&
    routeTarget.threadRef.threadId === target.threadId;
  return (
    <>
      <BotShadeHeader environmentId={target.environmentId} />
      <div className="flex min-h-0 flex-1 flex-col">
        {routeShowsBot ? null : (
          <BotShadeThread key={scopedThreadKey(threadRef)} target={target} threadRef={threadRef} />
        )}
      </div>
      <button
        type="button"
        aria-label={gt`Close bot`}
        className="flex h-4 w-full shrink-0 cursor-pointer items-center justify-center hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={closeBotShade}
      >
        <span aria-hidden className="h-1 w-10 rounded-full bg-border" />
      </button>
    </>
  );
}

function BotShadeHeader({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const identities = useEnvironmentIdentities();
  const botEnvironmentIds = useAtomValue(botEnvironmentIdsAtom);
  const labelOf = (id: EnvironmentId) =>
    identities.find((identity) => identity.environmentId === id)?.label ?? id;
  const title = gt`Bot · ${{ machine: labelOf(environmentId) }}`;
  return (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b px-3">
      <SheetHeader className="sr-only">
        <SheetTitle>{title}</SheetTitle>
      </SheetHeader>
      <BotIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      {botEnvironmentIds.length > 1 ? (
        <Menu>
          <MenuTrigger render={<Button size="xs" variant="ghost" />}>
            <span className="truncate">{title}</span>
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
        <span className="min-w-0 truncate text-sm font-medium">{title}</span>
      )}
    </div>
  );
}

// The page behind is inert while the shade is open, so the only composer to focus is the shade's.
const focusComposerOnMount = (node: HTMLDivElement | null) => {
  if (node !== null) requestWorkspaceFocus({ area: "composer" });
};

function BotShadeThread({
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
  const failure = useBotShadeStore((state) =>
    state.creation?.threadKey === threadKey ? state.creation.failure : null,
  );
  const missing = shell === null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates the bot thread on its machine when the shade shows a bot that has none yet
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

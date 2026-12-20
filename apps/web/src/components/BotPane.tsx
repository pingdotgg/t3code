import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EditorId, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  FolderCogIcon,
  MessagesSquareIcon,
  PictureInPicture2Icon,
  SettingsIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  closeBotPane,
  createBotThread,
  type BotThreadCreationFailure,
  useBotPaneStore,
} from "../botPane";
import { ComposerHandleContext } from "../composerHandleContext";
import { isElectron } from "../env";
import { openFloatingBot } from "../floatingBotStore";
import { updateClientSettings, useClientSettings } from "../hooks/useSettings";
import { SideThreadPanelContext } from "../hooks/useSideThreadTrigger";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { shortcutLabelForCommand } from "../keybindings";
import type { SideChatParentPanel } from "../lib/sideChatPane";
import { cn } from "../lib/utils";
import { requestWorkspaceFocus } from "../lib/workspaceFocus";
import { useRemoteOpenState } from "../remoteOpen";
import { botEnvironmentIdsAtom, botTargetAtom, botWorkspaceRootAtom } from "../state/bot";
import { botSync } from "../state/botSync";
import { useQuietThreadShell } from "../state/entities";
import {
  useEnvironmentIdentities,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { hostEnvironmentIdAtom } from "../state/primaryEnvironment";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../state/server";
import { useThreadPopout } from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";
import { BotWorkSidebar, BotWorkSidebarRail } from "./BotWorkSidebar";
import { BotSyncControl } from "./botWork/BotSyncControl";
import { BotTokenStrip } from "./botWork/BotTokenStrip";
import ChatView from "./ChatView";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { PoppedOutThreadState } from "./ThreadPopoutHost";
import { WorkspacePageHeader } from "./WorkspacePageHeader";
import { OpenInPicker } from "./chat/OpenInPicker";
import { shouldShowOpenInPicker } from "./chat/OpenInPicker.logic";
import { BackgroundThreadContext, HiddenThreadContext } from "./chat/backgroundThread";
import { ESCAPE_LAYER_SELECTOR } from "./chat/composerFocusRedirect";
import { ComposerFooterActionsContext } from "./chat/composerFooterActions";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "./ui/menu";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { useSidebar } from "./ui/sidebar";
import { Spinner } from "./ui/spinner";
import { Toggle } from "./ui/toggle";

// Open layers that take Escape before the bot pane, even when focus is outside them
// (for instance a popover with `initialFocus={false}` opened after the pane).
const OPEN_ESCAPE_LAYER_SELECTOR = [
  '[role="dialog"][aria-modal="true"]',
  "dialog[open]",
  '[data-slot="alert-dialog-popup"][data-open]',
  '[data-slot="command-dialog-popup"][data-open]',
  '[data-slot="dialog-popup"][data-open]',
  '[data-slot="sheet-popup"][data-open]',
  '[data-slot="sidebar"][data-mobile="true"][data-open]',
  '[data-slot="menu-popup"][data-open]',
  '[data-slot="select-popup"][data-open]',
  '[data-slot="popover-popup"][data-open]',
  '[data-slot="combobox-popup"][data-open]',
  '[data-slot="autocomplete-popup"][data-open]',
  '[data-context-menu="true"]',
  '[data-composer-stash-drawer="true"]',
  "[data-mcp-app-fullscreen]",
].join(",");

function shouldCancelBotPaneEscape(event: KeyboardEvent, popup: HTMLDivElement | null): boolean {
  if (event.repeat || event.isComposing || event.keyCode === 229) return true;
  if (popup !== null && popup.closest("[inert]") !== null) return true;
  const { target } = event;
  const targetElement = target instanceof Element ? target : null;
  const inEditor =
    targetElement !== null &&
    Boolean(popup?.contains(targetElement)) &&
    targetElement.closest(".ProseMirror") !== null;
  if (event.defaultPrevented && !inEditor) return true;
  if (targetElement !== null) {
    if (targetElement.closest("[data-keybinding-capture]") !== null) return true;
    const dialog = targetElement.closest('[role="dialog"], [role="alertdialog"], dialog[open]');
    if (dialog !== null && dialog !== popup) return true;
  }
  const doc = popup?.ownerDocument ?? document;
  return Array.from(doc.querySelectorAll(OPEN_ESCAPE_LAYER_SELECTOR)).some(
    (layer) => layer !== popup && layer.closest("[inert], [hidden]") === null,
  );
}

/**
 * Whether a pane that has just folded away keeps its chat for the next open. Not with a popup open
 * in the chat: kept, it would stay open out of sight and hold the keys of the page behind.
 */
function keepsChat(container: HTMLElement, popup: HTMLElement | null): boolean {
  const layers = container.querySelectorAll(ESCAPE_LAYER_SELECTOR);
  return !Array.from(layers).some((layer) => layer !== popup);
}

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
  const { isMobile, state: sidebarState } = useSidebar();
  // Not tied to `open`, so a closing pane keeps its place beside the sidebar while it folds away.
  const besideSidebar = !isMobile && sidebarState === "expanded";
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  // After its first open the pane keeps its chat, so opening it again shows the conversation
  // instead of building the whole chat in the press's frame. Closed, the chat is a hidden thread;
  // the rest of the pane, cheap to build and with menus and polls of its own, leaves.
  const [presence, setPresence] = useState<"never" | "shown" | "hidden">("never");
  if (open && presence !== "shown") setPresence("shown");
  const shown = presence === "shown";
  return (
    <>
      <div
        ref={setContainer}
        hidden={!shown}
        inert={!shown}
        className="absolute inset-0 z-(--z-sheet) overflow-clip"
      />
      {container === null ? null : (
        <DialogPrimitive.Root
          open={open}
          // Not modal: the sidebar beside the pane stays usable, and clicks there never close it.
          modal={false}
          disablePointerDismissal
          onOpenChangeComplete={(nextOpen) => {
            if (!nextOpen) setPresence(keepsChat(container, popupRef.current) ? "hidden" : "never");
          }}
          onOpenChange={(nextOpen, eventDetails) => {
            if (nextOpen) return;
            // Base UI's dismiss fires on held Esc repeats, bare IME keyCode 229, already-handled
            // Esc, and before popups opened after the pane. ProseMirror cancels every Esc, so in
            // the pane's editor the composer stops propagation when it uses Esc and a cancelled
            // one is still ours.
            if (
              eventDetails.reason === "escape-key" &&
              shouldCancelBotPaneEscape(eventDetails.event, popupRef.current)
            ) {
              eventDetails.cancel();
              eventDetails.allowPropagation();
              return;
            }
            closeBotPane();
          }}
        >
          <DialogPrimitive.Portal container={container} keepMounted={presence !== "never"}>
            <DialogPrimitive.Backdrop
              forceRender
              data-bot-pane-scrim={besideSidebar || undefined}
              className="absolute inset-0 bg-black/5 [-webkit-app-region:no-drag] dark:bg-black/40"
              onClick={closeBotPane}
            />
            <DialogPrimitive.Popup
              ref={popupRef}
              initialFocus={popupRef}
              // Composer shortcuts and type-to-focus treat a sheet as a layer the chat may live in.
              data-slot="sheet-popup"
              data-bot-pane-bridge={besideSidebar || undefined}
              className={cn(
                "absolute inset-0 flex min-h-0 min-w-0 overflow-clip bg-background surface-grain text-foreground outline-none md:inset-x-4 md:top-(--workspace-topbar-height) md:bottom-4 md:rounded-xl md:shadow-bot-pane md:ring-1 md:ring-border",
                besideSidebar && "md:left-0 md:ring-(--bot-bridge-line)",
              )}
            >
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                {shown ? <BotPaneHeader environmentId={target.environmentId} /> : null}
                <div className="relative flex min-h-0 flex-1">
                  {/* Not in an Activity: hidden, TipTap destroys the composer's editor, and the
                      composer's effects read the destroyed editor when it shows again. */}
                  <HiddenThreadContext value={!open}>
                    <BotPaneBody target={target} />
                  </HiddenThreadContext>
                  {shown ? <BotWorkSidebarRail target={target} /> : null}
                </div>
                {shown ? <BotTokenStrip target={target} /> : null}
              </div>
              {shown ? <BotWorkSidebar target={target} /> : null}
            </DialogPrimitive.Popup>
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
    <div className="isolate flex min-h-0 min-w-0 flex-1 flex-col">
      <BotPaneThread key={scopedThreadKey(threadRef)} target={target} threadRef={threadRef} />
    </div>
  );
}

const EMPTY_EDITORS: ReadonlyArray<EditorId> = [];

function BotPaneHeader({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const navigate = useNavigate();
  const identities = useEnvironmentIdentities();
  const machines = useEnvironmentMachines();
  const botEnvironmentIds = useAtomValue(botEnvironmentIdsAtom);
  const workspaceRoot = useAtomValue(botWorkspaceRootAtom(environmentId));
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const availableEditors =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.availableEditors ??
    EMPTY_EDITORS;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const remoteOpenState = useRemoteOpenState(environmentId);
  // A machine no editor can reach keeps the plain button, which always opens the settings.
  const showOpenInPicker =
    remoteOpenState.mode !== "remote-unavailable" &&
    shouldShowOpenInPicker({
      activeProjectName: workspaceRoot ?? undefined,
      activeThreadEnvironmentId: environmentId,
      primaryEnvironmentId,
      hostEnvironmentId,
      remoteOpenMode: remoteOpenState.mode,
    });
  const labelOf = (id: EnvironmentId) =>
    identities.find((identity) => identity.environmentId === id)?.label ?? id;
  const machine = labelOf(environmentId);
  const title = gt`Bot · ${{ machine }}`;
  const openBotFolderSettings = () =>
    void navigate({
      to: "/settings/worktrees",
      search: { machine: environmentId },
      hash: "storage-bot-location",
    });
  return (
    <WorkspacePageHeader
      electron={isElectron}
      // Wider than a phone the sheet starts below the title bar and its window buttons, and its
      // header has the height of the sidebar's bot tab.
      className="@container gap-1 sm:gap-2 md:pl-(--workspace-gutter-start)! md:pr-(--workspace-gutter-end)! md:[--workspace-topbar-height:var(--bot-tab-height)]"
    >
      <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
      <Menu>
        <MenuTrigger render={<Button size="sm" variant="outline" className="min-w-0 shrink" />}>
          <EnvironmentMachineIcon
            aria-hidden
            kind={machines.get(environmentId) ?? "server"}
            className="@max-xs:hidden"
          />
          <span className="text-sm text-muted-foreground @max-md:sr-only">{gt`Choose a machine`}</span>
          <span className="truncate text-sm">{machine}</span>
          <ChevronDownIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup
            value={environmentId}
            onValueChange={(next: EnvironmentId) =>
              void updateClientSettings({ botEnvironmentId: next })
            }
          >
            {botEnvironmentIds.map((id) => (
              <BotMachinePickerItem
                key={id}
                environmentId={id}
                label={labelOf(id)}
                kind={machines.get(id) ?? "server"}
              />
            ))}
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuItem
            onClick={() =>
              void navigate({ to: "/settings/connections", hash: "remote-environments" })
            }
          >
            <SettingsIcon aria-hidden />
            {gt`Manage environments`}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <BotSyncControl environmentId={environmentId} />
      {showOpenInPicker ? (
        <OpenInPicker
          environmentId={environmentId}
          openFavoriteEditorShortcutLabel={shortcutLabelForCommand(
            keybindings,
            "editor.openFavorite",
          )}
          availableEditors={availableEditors}
          openInCwd={workspaceRoot}
          displayMode="header"
          primaryText={gt`Bot folder`}
          menuFooter={
            <>
              <MenuSeparator />
              <MenuItem onClick={openBotFolderSettings}>
                <FolderCogIcon aria-hidden />
                {gt`Bot folder settings…`}
              </MenuItem>
            </>
          }
        />
      ) : (
        <SharedTooltipTrigger
          label={workspaceRoot}
          disabled={workspaceRoot === null}
          side="bottom"
          variant="path"
          render={<Button size="sm" variant="ghost" onClick={openBotFolderSettings} />}
        >
          <FolderCogIcon aria-hidden className="@max-xs:hidden" />
          <span className="text-sm">{gt`Bot folder`}</span>
        </SharedTooltipTrigger>
      )}
      <DialogPrimitive.Close
        aria-label={gt`Close bot`}
        render={<Button size="icon-sm" variant="ghost" className="ml-auto md:hidden" />}
      >
        <XIcon />
      </DialogPrimitive.Close>
    </WorkspacePageHeader>
  );
}

function BotMachinePickerItem({
  environmentId,
  label,
  kind,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly kind: Parameters<typeof EnvironmentMachineIcon>[0]["kind"];
}) {
  const gt = useGT();
  const syncStatus = useAtomValue(botSync.statusValueAtom(environmentId));
  const roleLabel =
    syncStatus?.enabled === true && syncStatus.role !== null
      ? syncStatus.role === "primary"
        ? syncStatus.preferredPrimaryId !== null &&
          syncStatus.preferredPrimaryId !== syncStatus.environmentId
          ? gt`Running as backup`
          : gt`Running bot`
        : gt`Backup`
      : null;
  const standbyWithConnectedPrimary =
    syncStatus?.enabled === true &&
    syncStatus.role === "standby" &&
    syncStatus.peerConnection === "connected";
  return (
    <MenuRadioItem value={environmentId} disabled={standbyWithConnectedPrimary} closeOnClick>
      <span className="flex items-center gap-2">
        <EnvironmentMachineIcon aria-hidden kind={kind} />
        <span className="flex-1 truncate">{label}</span>
        {roleLabel !== null ? (
          <span className="text-2xs text-muted-foreground">{roleLabel}</span>
        ) : null}
        <MenuRadioItemIndicator />
      </span>
    </MenuRadioItem>
  );
}

/** The pane's view controls, in its composer's footer before the microphone. */
function BotPaneComposerActions() {
  const gt = useGT();
  const cleanView = useClientSettings((settings) => settings.botCleanView);
  return (
    <>
      <SharedTooltipTrigger
        label={cleanView ? gt`Show every step` : gt`Show messages only`}
        render={
          <Toggle
            size="sm"
            variant="ghost"
            aria-label={gt`Messages only`}
            pressed={cleanView}
            onPressedChange={(pressed) => void updateClientSettings({ botCleanView: pressed })}
          />
        }
      >
        <MessagesSquareIcon className="text-(--contrast-muted-foreground) opacity-100" />
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        label={gt`Open floating bot`}
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Open floating bot`}
            onClick={() => void openFloatingBot({ expanded: true })}
          />
        }
      >
        <PictureInPicture2Icon />
      </SharedTooltipTrigger>
    </>
  );
}

const BOT_PANE_COMPOSER_ACTIONS = <BotPaneComposerActions />;

// The page behind is inert while the pane is open, so the only composer to focus is the pane's.
const focusComposer = (node: HTMLDivElement | null) => {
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
  const open = useBotPaneStore((state) => state.open);
  const shell = useQuietThreadShell(threadRef);
  const cleanView = useClientSettings((settings) => settings.botCleanView);
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  const threadKey = scopedThreadKey(threadRef);
  const failure = useBotPaneStore((state) =>
    state.creation?.threadKey === threadKey ? state.creation.failure : null,
  );
  const missing = shell === null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates the bot thread on its machine when the pane shows a bot that has none yet
  useEffect(() => {
    if (missing && open) createBotThread(target);
  }, [missing, open, target]);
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
      // The kept chat does not mount again, so the ref attaches each time the pane opens.
      ref={open ? focusComposer : undefined}
    >
      <SideThreadPanelContext value={false}>
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <ComposerFooterActionsContext value={BOT_PANE_COMPOSER_ACTIONS}>
              <ChatView
                environmentId={threadRef.environmentId}
                threadId={threadRef.threadId}
                routeKind="server"
                embedded={panel}
                botCleanView={cleanView}
              />
            </ComposerFooterActionsContext>
          </ComposerHandleContext>
        </BackgroundThreadContext>
      </SideThreadPanelContext>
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

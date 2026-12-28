import { SubagentIcon } from "~/icons/lucideReplacement";
import { SubagentProviderIcon } from "./chat/SubagentProviderIcon";
import { useAtomValue } from "@effect/atom-react";
import { mSource, msg, T, useGT, useMessages } from "gt-react";
import { contextMenuSourceOf } from "../contextMenuSource";
import {
  preloadPullRequestDetailPanel,
  preloadRightPanelSurface,
  preloadThreadPullRequestsPanel,
} from "./chat/rightPanelSurfacePreload";
import type { MessageResolver } from "../i18n/messages";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import * as Atom from "effect/reactivity/Atom";
import { readThreadShell, useProjects, useServerConfigs } from "~/state/entities";
import { environmentThreadShells } from "~/state/threads";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import { getTerminalLabel } from "@t3tools/shared/terminalLabelsCopy";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { closestCenter, DndContext, type DragEndEvent, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import {
  horizontalListSortingStrategy,
  SortableContext,
  type SortingStrategy,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  CircleDotIcon,
  Smartphone,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileDiff,
  Files,
  Globe2,
  MessagesSquare,
  Plus,
  TerminalSquare,
  Volume2Icon,
  VolumeOffIcon,
  WorkflowIcon,
} from "lucide-react";
import {
  use,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { HiddenThreadContext } from "./chat/backgroundThread";

import { type DraggedReference, followPointerReferenceDrag } from "./chat/referenceDrag";
import { isElectron } from "~/env";
import type { DesktopPreviewOverlay } from "~/previewStateStore";
import { linkedThreadTitle } from "~/linkedThreadSurface";
import { isPreviewFileSurface, type RightPanelSurface } from "~/rightPanelStore";
import { cn } from "~/lib/utils";
import { issueStatePresentation } from "~/components/issue/issuePresentation";
import { issueEnvironment } from "~/state/issues";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  type ShortcutMatchContext,
} from "~/keybindings";
import { readLocalApi } from "~/localApi";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useSideThreadTabActions } from "~/components/chat/useSideThreadTabActions";
import { Button } from "~/components/ui/button";
import { AndroidIcon, AppleIcon } from "~/components/Icons";
import { KbdShortcut } from "~/components/ui/kbd";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuShortcut,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { useBrowserDefaults } from "~/browser/browserDefaults";
import { ScrollArea } from "~/components/ui/scroll-area";
import { PanelTabCloseButton } from "~/components/ui/panel-tab-close-button";
import { faviconUrlForOrigin } from "@t3tools/shared/favicon";
import { useTheme } from "~/hooks/useTheme";
import { useDeviceState } from "~/state/device";
import type { PreviewPanelInlineSize } from "~/hooks/usePreviewPanelInlineSize";
import {
  pullRequestEnvironment,
  pullRequestObservationReference,
  useHasSavedPullRequestSummary,
  useSharedPullRequestSummary,
} from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";

import { PreviewPanelShell, type PreviewPanelMode } from "./preview/PreviewPanelShell";
import { FaviconImage } from "./preview/PreviewFaviconIcon";
import { previewBridge } from "./preview/previewBridge";
import { dispatchPreviewAction } from "./preview/previewActionBus";
import { preventThumbButtonFocus, takeThumbButtonNavigation } from "./preview/thumbButtons";
import { PierreEntryIcon } from "./chat/PierreEntryIcon";
import { resolvePullRequestState } from "./pullRequest/pullRequestPresentation";
import { resolvePullRequestReferenceHost } from "./pullRequest/pullRequestDetail.logic";
import { SidebarPointerSensor } from "./Sidebar.pointer";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { observeResize } from "~/lib/observeResize";
import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { textDirection } from "~/textDirection";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

export interface RightPanelTabsHandle {
  closeSelectedTabs: () => boolean;
}

export interface RightPanelTabsProps {
  ref?: Ref<RightPanelTabsHandle>;
  mode: PreviewPanelMode;
  maximized?: boolean;
  open?: boolean;
  restoreFocusOnUnmount?: (origin: HTMLElement | null) => HTMLElement | null;
  keybindings: ResolvedKeybindingsConfig;
  getShortcutContext: () => ShortcutMatchContext;
  widthStorageKey?: string;
  defaultWidth?: number;
  inlineSize?: PreviewPanelInlineSize;
  layoutControls?: ReactNode;
  selectionScope?: string | null;
  surfaces: readonly RightPanelSurface[];
  environmentId: EnvironmentId | null;
  /** The thread the panel belongs to, which its side chat tabs can be added to. */
  panelThreadRef?: ScopedThreadRef | undefined;
  activeSurfaceId: string | null;
  pendingSurfaceIds: ReadonlySet<string>;
  previewSessions: Readonly<Record<string, PreviewSessionSnapshot>>;
  desktopByTabId: Readonly<Record<string, DesktopPreviewOverlay>>;
  /** Maps server-local session ids to desktop runtime ids; session ids cannot address desktop operations. */
  previewRuntimeTabId?: ((tabId: string) => string) | undefined;
  terminalLabelsById: ReadonlyMap<string, string>;
  onActivate: (surface: RightPanelSurface) => void;
  onKeepFile?: (relativePath: string) => void;
  onRenameDevice?: (surfaceId: string, title: string) => void;
  onCloseSurface: (surface: RightPanelSurface) => void;
  onCloseSelectedSurfaces: (surfaces: readonly RightPanelSurface[]) => void;
  /** Moves a subagent, side chat or linked thread tab to the main screen. */
  onOpenInMainView?: (
    surface: Extract<RightPanelSurface, { kind: "thread" | "linked-thread" }>,
  ) => void;
  onCloseOtherSurfaces: (surface: RightPanelSurface) => void;
  onCloseSurfacesToRight: (surface: RightPanelSurface) => void;
  onCloseAllSurfaces: () => void;
  onMoveSurfaces?: (surfaceIds: readonly string[], targetId: string) => void;
  onCopyFilePath: (relativePath: string) => void;
  onDuplicateBrowser?: (surface: RightPanelSurface) => void;
  onAddBrowser: () => void;
  /** Keep separate from the DOM click handler so a MouseEvent cannot become a profile id. */
  onAddBrowserInProfile: (profileId: string) => void;
  onAddTerminal: () => void;
  onAddDiff: () => void;
  onAddFiles: () => void;
  onAddPullRequest: () => void;
  onAddPullRequests: () => void;
  onAddDevice: () => void;
  /** Absent where subagents are not offered (e.g. non-thread pages). */
  onAddSubagents?: (() => void) | undefined;
  /** Absent where side chats are not offered. */
  onAddSideChat?: (() => void) | undefined;
  browserAvailable: boolean;
  terminalAvailable: boolean;
  diffAvailable: boolean;
  filesAvailable: boolean;
  pullRequestAvailable: boolean;
  pullRequestsAvailable: boolean;
  deviceAvailable: boolean;
  subagentsAvailable?: boolean;
  subagentsStatus?: "approval" | "user_input" | "running" | null | undefined;
  sideChatAvailable?: boolean;
  /** Overrides the default reason while side chats are available but cannot start. */
  sideChatDisabledReason?: string | null;
  pullRequestStatusSeeds?: Readonly<Record<string, PullRequestTabStatusSeed>>;
  children: ReactNode;
}

export interface PullRequestTabStatus {
  projectId: string;
  repository: string;
  number: number;
  state: PullRequestState;
  isDraft: boolean;
}

export type PullRequestTabStatusSeed = Pick<PullRequestTabStatus, "state" | "isDraft">;

function shouldOpenDefaultBrowserProfileFromMenuClick(pointerType: string | undefined): boolean {
  return pointerType !== "touch";
}

const SURFACE_DISABLED_REASONS = {
  browser: msg("Browser previews are only available in the T3 Code desktop app."),
  terminal: msg("Terminal surfaces are only available from a project thread."),
  files: msg("Files are only available when a project is open."),
  diff: msg("Diff is only available for server threads in Git repositories."),
  pullRequest: msg("This thread's branch has no pull request yet."),
  pullRequests: msg("This thread has no linked items."),
  device: msg("Devices are only available from a thread."),
  subagents: msg("This thread has no subagents yet."),
  sideChat: msg("Side chats start after the first message."),
} as const;

// Closed keepMounted popups must stop blocking shortcuts once their exit transition ends.
const LAUNCHER_SHORTCUT_BLOCKING_LAYERS = [
  "dialog-popup",
  "media-dialog-popup",
  "alert-dialog-popup",
  "command-dialog-popup",
  "menu-popup",
  "select-popup",
  "popover-popup",
  "combobox-popup",
  "autocomplete-popup",
]
  .map((slot) => `[data-slot="${slot}"]:is([data-open],[data-ending-style])`)
  .concat('[data-context-menu="true"]')
  .join(",");

const SURFACE_UNAVAILABLE_HINTS = {
  browser: msg("Only available in the desktop app."),
  terminal: msg("Available when a project is open."),
  files: msg("Available when a project is open."),
  diff: msg("Available for Git repositories."),
  pullRequest: msg("No pull request on this branch yet."),
  pullRequests: msg("No linked items available."),
  device: msg("Available from a thread."),
  subagents: msg("No subagents in this thread yet."),
  sideChat: msg("Available after the first message."),
} as const;

type TabContextMenuAction =
  | "add-to-chat"
  | "delete-side-chat"
  | "stop-subagent"
  | "all-subagents"
  | "open-in-main-view"
  | "keep-open"
  | "rename"
  | "copy-path"
  | "duplicate"
  | "toggle-mute"
  | "close"
  | "close-selected"
  | "close-others"
  | "close-to-right"
  | "close-all";

const TAB_SCROLL_EDGE_TOLERANCE = 1;
const TAB_DRAG_MODIFIERS = [restrictToHorizontalAxis, restrictToFirstScrollableAncestor];

function tabScrollViewport(root: HTMLDivElement | null): HTMLDivElement | null {
  return root?.querySelector<HTMLDivElement>('[data-slot="scroll-area-viewport"]') ?? null;
}

function previewTabIdOf(
  surface: RightPanelSurface,
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>,
): string | null {
  if (surface.kind !== "preview" || !surface.resourceId) return null;
  return sessions[surface.resourceId]?.tabId ?? null;
}

/**
 * Stays disabled until desktop overlay state arrives: a server session id can
 * resolve while the preview manager's createTab is still in flight, and muting
 * then fails with a PreviewTabNotFoundError nothing surfaces to the user.
 */
function tabMuteMenuItem(
  input: {
    overlay: DesktopPreviewOverlay | null;
    canResolveRuntimeTabId: boolean;
  },
  resolve: MessageResolver = mSource,
): { label: string; disabled: boolean } {
  const muted = input.overlay?.audioMuted ?? false;
  return {
    label: muted ? resolve(msg("Unmute tab")) : resolve(msg("Mute tab")),
    disabled: input.overlay === null || !input.canResolveRuntimeTabId,
  };
}

type TabAudioState = "none" | "audible" | "muted";

function tabAudioState(overlay: DesktopPreviewOverlay | null): TabAudioState {
  if (!overlay?.audible) return "none";
  return overlay.audioMuted ? "muted" : "audible";
}

type SurfaceShortcutEvent = Pick<
  KeyboardEvent,
  "altKey" | "ctrlKey" | "defaultPrevented" | "isComposing" | "key" | "metaKey"
> &
  Partial<Pick<KeyboardEvent, "code" | "getModifierState">>;

export function surfaceShortcutActionForKey<
  const Action extends { available: boolean; shortcut: string },
>(actions: readonly Action[], event: SurfaceShortcutEvent): Action | null {
  if (event.defaultPrevented || event.isComposing) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  const key = surfaceShortcutKey(event);
  return (
    actions.find((action) => action.available && action.shortcut.toLowerCase() === key) ?? null
  );
}

/** Skip contenteditable=false islands to find their editable host, matching the composer typing guard. */
function surfaceShortcutTargetsTypingContext(
  target: { closest(selectors: string): unknown } | null,
): boolean {
  return (
    target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !=
    null
  );
}

function DisabledReasonTooltip(props: { reason: string; trigger: ReactElement }) {
  return <SharedTooltipTrigger render={props.trigger} label={props.reason} disabled={false} />;
}

function SurfaceMenuItem(props: {
  available: boolean;
  disabledReason?: string;
  shortcut: string;
  onPreload?: () => void;
  onClick: () => void;
  children: ReactNode;
}) {
  const item = (
    <MenuItem
      className={!props.available ? "data-disabled:pointer-events-auto" : undefined}
      onPointerEnter={props.available ? props.onPreload : undefined}
      onFocus={props.available ? props.onPreload : undefined}
      onClick={props.onClick}
      disabled={!props.available}
      aria-keyshortcuts={props.shortcut}
    >
      {props.children}
      <MenuShortcut>{props.shortcut}</MenuShortcut>
    </MenuItem>
  );
  if (props.available || !props.disabledReason) return item;
  return <DisabledReasonTooltip reason={props.disabledReason} trigger={item} />;
}

function RightPanelEmptyState(props: {
  open: boolean;
  onAddBrowser: () => void;
  onAddBrowserInProfile: (profileId: string) => void;
  browserProfiles: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  onAddTerminal: () => void;
  onAddDiff: () => void;
  onAddFiles: () => void;
  onAddPullRequest: () => void;
  onAddPullRequests: () => void;
  onAddDevice: () => void;
  /** Absent where subagents are not offered. */
  onAddSubagents?: (() => void) | undefined;
  /** Absent where side chats are not offered. */
  onAddSideChat?: (() => void) | undefined;
  browserAvailable: boolean;
  terminalAvailable: boolean;
  diffAvailable: boolean;
  filesAvailable: boolean;
  pullRequestAvailable: boolean;
  pullRequestsAvailable: boolean;
  deviceAvailable: boolean;
  subagentsAvailable: boolean;
  sideChatAvailable: boolean;
  sideChatDisabledReason: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [highlight, setHighlight] = useState(-1);

  const actions = [
    {
      label: msg("Browser"),
      icon: Globe2,
      shortcut: "B",
      available: props.browserAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.browser),
      onClick: props.onAddBrowser,
    },
    {
      label: msg("Terminal"),
      icon: TerminalSquare,
      shortcut: "T",
      available: props.terminalAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.terminal),
      onClick: props.onAddTerminal,
    },
    {
      label: msg("Files"),
      icon: Files,
      shortcut: "F",
      available: props.filesAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.files),
      onClick: props.onAddFiles,
    },
    {
      label: msg("Diff"),
      icon: FileDiff,
      shortcut: "D",
      available: props.diffAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.diff),
      onClick: props.onAddDiff,
    },
    {
      label: msg("Pull request"),
      icon: PullRequestGlyph.pullRequest,
      shortcut: "P",
      available: props.pullRequestAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.pullRequest),
      onPreload: preloadPullRequestDetailPanel,
      onClick: props.onAddPullRequest,
    },
    {
      label: msg("Linked items"),
      icon: PullRequestGlyph.link,
      shortcut: "L",
      available: props.pullRequestsAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.pullRequests),
      onPreload: preloadThreadPullRequestsPanel,
      onClick: props.onAddPullRequests,
    },
    {
      label: msg("Device"),
      description: msg("Watch an iOS Simulator or Android Emulator."),
      icon: Smartphone,
      shortcut: "M",
      available: props.deviceAvailable,
      disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.device),
      onClick: props.onAddDevice,
    },
    ...(props.onAddSubagents
      ? [
          {
            label: msg("Subagents"),
            description: msg("Watch and open subagents running for this thread."),
            icon: SubagentIcon,
            shortcut: "A",
            available: props.subagentsAvailable,
            disabledReason: messages(SURFACE_UNAVAILABLE_HINTS.subagents),
            onClick: props.onAddSubagents,
          },
        ]
      : []),
    ...(props.onAddSideChat
      ? [
          {
            label: msg("Side chat"),
            description: msg("Ask a side question while this thread keeps working."),
            icon: MessagesSquare,
            shortcut: "S",
            available: props.sideChatAvailable && !props.sideChatDisabledReason,
            disabledReason:
              props.sideChatDisabledReason ?? messages(SURFACE_UNAVAILABLE_HINTS.sideChat),
            onClick: props.onAddSideChat,
          },
        ]
      : []),
  ] as const;

  type SurfaceAction = (typeof actions)[number];

  const availableActions = actions.filter((action) => action.available);
  const highlightIndex =
    availableActions.length === 0 ? -1 : Math.min(highlight, availableActions.length - 1);

  // The panel's own window: a thread pop-out's panel must not take the main window's keys.
  const view = useOwnerWindow();
  const hiddenThread = use(HiddenThreadContext);
  const handleShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (!props.open || hiddenThread) return;
    const action = surfaceShortcutActionForKey(availableActions, event);
    if (!action) return;
    if (view.document.querySelector(LAUNCHER_SHORTCUT_BLOCKING_LAYERS)) return;
    const target = event.composedPath()[0] ?? event.target;
    if (isElementOfAnyWindow(target) && surfaceShortcutTargetsTypingContext(target)) return;
    event.preventDefault();
    event.stopPropagation();
    action.onClick();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a capture-phase window keydown listener for surface shortcuts while the menu is mounted
  useEffect(() => {
    const handler = (event: KeyboardEvent) => handleShortcut(event);
    view.addEventListener("keydown", handler, true);
    return () => view.removeEventListener("keydown", handler, true);
  }, [view]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (availableActions.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      setHighlight((highlightIndex + 1) % availableActions.length);
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      setHighlight(
        highlightIndex === -1
          ? availableActions.length - 1
          : (highlightIndex - 1 + availableActions.length) % availableActions.length,
      );
      return;
    }
    if (event.key === "Enter") {
      if (event.target !== event.currentTarget) return;
      const action = availableActions[highlightIndex];
      if (!action) return;
      event.preventDefault();
      action.onClick();
    }
  };

  const isHighlighted = (action: SurfaceAction) =>
    highlightIndex !== -1 && availableActions[highlightIndex] === action;

  const actionIcon = (action: SurfaceAction, iconClassName = "size-4") => {
    const Icon = action.icon;
    return (
      <span className="relative inline-flex shrink-0">
        <Icon className={iconClassName} />
      </span>
    );
  };

  return (
    <div
      data-workspace-focus-default
      tabIndex={0}
      onKeyDown={handleKeyDown}
      role="group"
      aria-label={gt`Open a surface`}
      data-surface-launcher-keys={
        props.open ? availableActions.map((action) => action.shortcut).join("") : undefined
      }
      className={cn(
        "scrollbar-gutter-both flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-6 outline-none",
        "pb-(--workspace-topbar-height)",
      )}
    >
      <div className="w-full max-w-xs py-6">
        <div className="flex flex-col gap-0.5">
          {/* What this thread cannot open is left out, so the list is only what works now. */}
          {availableActions.map((action) => (
            <div
              key={action.label}
              className="group relative"
              onMouseEnter={() => setHighlight(availableActions.indexOf(action))}
              onMouseLeave={() =>
                setHighlight((current) =>
                  current === availableActions.indexOf(action) ? -1 : current,
                )
              }
            >
              <button
                type="button"
                onPointerEnter={"onPreload" in action ? action.onPreload : undefined}
                onFocus={"onPreload" in action ? action.onPreload : undefined}
                onClick={action.onClick}
                className={cn(
                  "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-2.5 text-left text-sm transition-colors group-hover:bg-accent/60",
                  isHighlighted(action) &&
                    "bg-accent/60 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
                )}
              >
                {actionIcon(action, "size-4")}
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate",
                    action.label === "Browser" && props.browserProfiles.length > 1 && "pr-7",
                  )}
                >
                  {messages(action.label)}
                </span>
                <KbdShortcut>{action.shortcut}</KbdShortcut>
              </button>
              {action.label === "Browser" && props.browserProfiles.length > 1 ? (
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        aria-label={gt`Open browser in a profile`}
                        className="absolute top-1/2 right-8 -translate-y-1/2"
                        size="icon-xs"
                        variant="ghost-muted"
                      />
                    }
                  >
                    <ChevronDown className="size-3.5" />
                  </MenuTrigger>
                  <MenuPopup align="end" side="bottom" sideOffset={6} className="max-w-56">
                    {props.browserProfiles.map((profile) => (
                      <MenuItem
                        key={profile.id}
                        onClick={() => props.onAddBrowserInProfile(profile.id)}
                      >
                        <span className="min-w-0 truncate" dir={textDirection(profile.name)}>
                          {profile.name}
                        </span>
                      </MenuItem>
                    ))}
                  </MenuPopup>
                </Menu>
              ) : null}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function surfaceTitle(
  surface: RightPanelSurface,
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>,
  terminalLabelsById: ReadonlyMap<string, string>,
  resolve: MessageResolver = mSource,
): string {
  switch (surface.kind) {
    case "diff":
      return resolve(msg("Diff"));
    case "files":
      return resolve(msg("Files"));
    case "file":
      return surface.relativePath.slice(
        Math.max(surface.relativePath.lastIndexOf("/"), surface.relativePath.lastIndexOf("\\")) + 1,
      );
    case "terminal":
      return (
        terminalLabelsById.get(surface.activeTerminalId) ??
        getTerminalLabel(surface.activeTerminalId, resolve)
      );
    case "pull-request":
      return `#${surface.number}`;
    case "pull-requests":
      return resolve(msg("Linked items"));
    case "subagents":
      return resolve(msg("Subagents"));
    case "issue":
      // A git host numbers its issues; a tracker with keys of its own, such as Linear, names them.
      return /^\d+$/.test(surface.key) ? `#${surface.key}` : surface.key;
    case "device":
      return surface.title ?? surface.target?.name ?? resolve(msg("Device"));
    case "thread":
      // Until the thread's own title loads.
      return resolve(msg("Thread"));
    case "workflow-run":
      return surface.title;
    case "linked-thread":
      return linkedThreadTitle(surface, resolve(msg`Thread on ${{ label: surface.label }}`));
    case "preview": {
      const snapshot = surface.resourceId ? sessions[surface.resourceId] : null;
      if (!snapshot || snapshot.navStatus._tag === "Idle") return resolve(msg("Browser"));
      if (snapshot.navStatus.title.trim().length > 0) return snapshot.navStatus.title;
      try {
        return new URL(snapshot.navStatus.url).host || resolve(msg("Browser"));
      } catch {
        return resolve(msg("Browser"));
      }
    }
  }
}

function PreviewFavicon({ capturedUrl, url }: { capturedUrl: string | null; url: string | null }) {
  const publicProviderUrl = faviconUrlForOrigin(url, 32);
  return (
    <FaviconImage
      sources={[capturedUrl, publicProviderUrl]}
      fallback={<Globe2 className="size-3 shrink-0" />}
      className="size-3 shrink-0 rounded-sm object-contain"
    />
  );
}

function sameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

function previewFaviconOf(
  surface: RightPanelSurface,
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>,
  desktopByTabId: Readonly<Record<string, DesktopPreviewOverlay>>,
): { url: string | null; capturedUrl: string | null } {
  const snapshot =
    surface.kind === "preview" && surface.resourceId ? sessions[surface.resourceId] : null;
  const url = !snapshot || snapshot.navStatus._tag === "Idle" ? null : snapshot.navStatus.url;
  const favicon = snapshot ? (desktopByTabId[snapshot.tabId]?.favicon ?? null) : null;
  const capturedUrl = favicon && url && sameOrigin(favicon.pageUrl, url) ? favicon.dataUrl : null;
  return { url, capturedUrl };
}

function SurfaceIcon({
  surface,
  previewUrl,
  previewCapturedUrl,
  theme,
  environmentId,
  pullRequestStatusSeed,
  subagentsStatus,
}: {
  surface: RightPanelSurface;
  previewUrl: string | null;
  previewCapturedUrl: string | null;
  theme: "light" | "dark";
  environmentId: EnvironmentId | null;
  pullRequestStatusSeed: PullRequestTabStatusSeed | undefined;
  subagentsStatus?: "approval" | "user_input" | "running" | null | undefined;
}) {
  switch (surface.kind) {
    case "preview":
      return <PreviewFavicon capturedUrl={previewCapturedUrl} url={previewUrl} />;
    case "diff":
      return <FileDiff className="size-3 shrink-0" />;
    case "files":
      return <Files className="size-3 shrink-0" />;
    case "file":
      return (
        <PierreEntryIcon
          pathValue={surface.relativePath}
          kind="file"
          theme={theme}
          className="size-3"
        />
      );
    case "terminal":
      return <TerminalSquare className="size-3 shrink-0" />;
    case "pull-request":
      return (
        <PullRequestSurfaceIcon
          surface={surface}
          environmentId={environmentId}
          seed={pullRequestStatusSeed}
        />
      );
    case "pull-requests":
      return <PullRequestGlyph.link className="size-3 shrink-0" />;
    case "subagents":
      return (
        <>
          <SubagentIcon className="size-3 shrink-0" />
          {subagentsStatus ? (
            <span
              className={cn(
                "absolute -top-0.5 -right-0.5 size-1.5 rounded-full",
                subagentsStatus === "running" ? "bg-muted-foreground" : "bg-info",
              )}
              aria-hidden
            />
          ) : null}
        </>
      );
    case "issue":
      return <IssueSurfaceIcon surface={surface} environmentId={environmentId} />;
    case "thread":
      return <SideChatTabIcon environmentId={environmentId} threadId={surface.threadId} />;
    case "linked-thread":
      return <MessagesSquare className="size-3 shrink-0" />;
    case "workflow-run":
      return <WorkflowIcon className="size-3 shrink-0" />;
    case "device":
      return surface.target?.platform === "ios" ? (
        <AppleIcon className="size-3 shrink-0" />
      ) : surface.target?.platform === "android" ? (
        <AndroidIcon className="size-3 shrink-0" />
      ) : (
        <Smartphone className="size-3 shrink-0" />
      );
  }
}

const SIDE_CHAT_STATE_LABELS = {
  "needs approval": msg("needs approval"),
  "needs input": msg("needs input"),
  running: msg({ context: "side chat status" })`running`,
} as const;

/** What a side chat tab's dot shows and its title's accessible name says. */
function sideChatTabState(shell: EnvironmentThreadShell | null) {
  if (shell === null) return null;
  if (shell.hasPendingApprovals || shell.pendingSubagentRequest === "approval") {
    return "needs approval";
  }
  if (shell.hasPendingUserInput || shell.pendingSubagentRequest === "user_input") {
    return "needs input";
  }
  return threadRuntimeIsActive(shell.runtime) ? "running" : null;
}

const NO_THREAD_SHELL = Atom.make<EnvironmentThreadShell | null>(null);
const selectIsSubagentTab = (shell: EnvironmentThreadShell | null) =>
  shell !== null && shell.lineage.sideChat !== true;
const selectTabProviderInstanceId = (shell: EnvironmentThreadShell | null) =>
  shell !== null && selectIsSubagentTab(shell) ? shell.modelSelection.instanceId : null;
const selectSideChatTabTitle = (shell: EnvironmentThreadShell | null) =>
  shell === null
    ? null
    : shell.lineage.sideChat === true
      ? shell.title
      : formatSubagentDisplayTitle(shell.title);

// Static dots: a side chat or subagent tab can stay open for a whole run.
function SideChatTabIcon(props: { environmentId: EnvironmentId | null; threadId: ThreadId }) {
  const shellAtom =
    props.environmentId === null
      ? NO_THREAD_SHELL
      : environmentThreadShells.quietThreadShellAtom(
          scopeThreadRef(props.environmentId, props.threadId),
        );
  const state = useAtomValue(shellAtom, sideChatTabState);
  const isSubagent = useAtomValue(shellAtom, selectIsSubagentTab);
  const providerInstanceId = useAtomValue(shellAtom, selectTabProviderInstanceId);
  return (
    <>
      {isSubagent && props.environmentId !== null ? (
        <SubagentProviderIcon
          environmentId={props.environmentId}
          providerInstanceId={providerInstanceId}
          className="size-3 shrink-0"
        />
      ) : (
        <MessagesSquare className="size-3 shrink-0" />
      )}
      {state === null ? null : (
        <span
          className={cn(
            "absolute -top-0.5 -right-0.5 size-1.5 rounded-full",
            state === "running" ? "bg-muted-foreground" : "bg-info",
          )}
          aria-hidden
        />
      )}
    </>
  );
}

/** The issue's own state mark, from the detail its panel already reads; a plain dot until then. */
function IssueSurfaceIcon({
  surface,
  environmentId,
}: {
  surface: Extract<RightPanelSurface, { kind: "issue" }>;
  environmentId: EnvironmentId | null;
}) {
  const resolvedEnvironmentId =
    (surface.environmentId as EnvironmentId | undefined) ?? environmentId;
  const detail = useEnvironmentQuery(
    resolvedEnvironmentId === null
      ? null
      : issueEnvironment.detail({
          environmentId: resolvedEnvironmentId,
          input: {
            projectId: surface.projectId as ProjectId,
            tracker: surface.tracker as IssueTrackerKind,
            ...(surface.host ? { host: surface.host } : {}),
            scope: surface.scope,
            key: surface.key,
          },
        }),
  ).data;
  if (detail === null) return <CircleDotIcon className="size-3 shrink-0" />;
  const presentation = issueStatePresentation(detail.state);
  return (
    <presentation.Icon
      role="img"
      aria-label={presentation.label}
      className={cn("size-3 shrink-0", presentation.toneClassName)}
    />
  );
}

function PullRequestSurfaceIcon({
  surface,
  environmentId,
  seed,
}: {
  surface: Extract<RightPanelSurface, { kind: "pull-request" }>;
  environmentId: EnvironmentId | null;
  seed: PullRequestTabStatusSeed | undefined;
}) {
  const m = useMessages();
  const resolvedEnvironmentId =
    (surface.environmentId as EnvironmentId | undefined) ?? environmentId;
  const projects = useProjects();
  const project = projects.find(
    (entry) => entry.environmentId === resolvedEnvironmentId && entry.id === surface.projectId,
  );
  const configs = useServerConfigs();
  const capabilities =
    resolvedEnvironmentId === null
      ? undefined
      : configs.get(resolvedEnvironmentId)?.environment.capabilities;
  const reference = resolvePullRequestReferenceHost(
    {
      projectId: surface.projectId as ProjectId,
      ...(capabilities !== undefined && surface.host ? { host: surface.host } : {}),
      repository: surface.repository,
      number: surface.number,
    },
    capabilities === undefined ? undefined : project?.repositoryIdentity,
  );
  const observationReference = pullRequestObservationReference(
    reference,
    project?.repositoryIdentity,
  );
  const hasLinkedSnapshot = useHasSavedPullRequestSummary(
    resolvedEnvironmentId,
    observationReference,
  );
  useEnvironmentQuery(
    resolvedEnvironmentId === null || capabilities === undefined || hasLinkedSnapshot
      ? null
      : pullRequestEnvironment.detail({
          environmentId: resolvedEnvironmentId,
          input: { ...reference, allowStale: false },
        }),
  );
  const summary = useSharedPullRequestSummary(
    resolvedEnvironmentId,
    capabilities === undefined ? null : reference,
    { restoreDetail: true },
  );
  const status = summary ?? seed ?? null;
  if (status === null) {
    return <PullRequestGlyph.pullRequest className="size-3 shrink-0 text-muted-foreground" />;
  }
  const presentation = resolvePullRequestState(
    {
      state: status.state,
      isDraft: status.isDraft ?? seed?.isDraft ?? false,
    },
    m,
  );
  return <presentation.Icon className={cn("size-3 shrink-0", presentation.toneClassName)} />;
}

function tabSortingStrategy(selectionStart: number, selectionLength: number): SortingStrategy {
  if (selectionLength < 2) return horizontalListSortingStrategy;
  const selectionEnd = selectionStart + selectionLength - 1;
  return (input) => {
    const { activeIndex, overIndex, index, rects } = input;
    if (activeIndex < selectionStart || activeIndex > selectionEnd) {
      return horizontalListSortingStrategy(input);
    }
    const first = rects[selectionStart];
    const last = rects[selectionEnd];
    const second = rects[selectionStart + 1];
    if (!first || !last || !second) return null;
    const stride = last.right - first.left + (second.left - first.right);
    if (index > selectionEnd && index <= overIndex) {
      return { x: -stride, y: 0, scaleX: 1, scaleY: 1 };
    }
    if (index < selectionStart && index >= overIndex) {
      return { x: stride, y: 0, scaleX: 1, scaleY: 1 };
    }
    return null;
  };
}

// `touchNone` keeps the same start distance for a finger as for a mouse.
const TAB_SENSOR_OPTIONS = {
  distance: 6,
  touchNone: true,
  ignoreLoneMove: true,
  commitReleasePosition: true,
  onAttach: () => {},
  onFinish: () => {},
};

function SortableTabList(props: {
  surfaces: readonly RightPanelSurface[];
  selectedIds: readonly string[];
  onClearSelection: () => void;
  onMove: RightPanelTabsProps["onMoveSurfaces"];
  referenceOf: (surface: RightPanelSurface) => DraggedReference | null;
  children: ReactNode;
}) {
  const sensors = useSensors(useSensor(SidebarPointerSensor, TAB_SENSOR_OPTIONS));
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the document-level pointer sensor can finish after this list unmounts
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const surfaceIds = props.surfaces.map((surface) => surface.id);
  const { onMove, selectedIds } = props;
  const strategy = tabSortingStrategy(
    surfaceIds.findIndex((id) => id === selectedIds[0]),
    selectedIds.length,
  );
  // A tab dragged out of the strip and onto a chat refers to what it shows.
  const finishReferenceDrag = useRef<ReturnType<typeof followPointerReferenceDrag> | null>(null);
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    const dropped = finishReferenceDrag.current?.(false);
    finishReferenceDrag.current = null;
    if (dropped) return;
    if (!mounted.current || !over) return;
    const activeId = String(active.id);
    const targetId = String(over.id);
    const movingIds = selectedIds.includes(activeId) ? selectedIds : [activeId];
    if (!movingIds.includes(targetId)) onMove?.(movingIds, targetId);
  };
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={TAB_DRAG_MODIFIERS}
      onDragStart={({ active, activatorEvent }) => {
        const surface = props.surfaces.find((candidate) => candidate.id === active.id);
        const reference = surface ? props.referenceOf(surface) : null;
        finishReferenceDrag.current?.(true);
        finishReferenceDrag.current =
          reference === null ? null : followPointerReferenceDrag(activatorEvent, reference);
        if (mounted.current && !selectedIds.includes(String(active.id))) props.onClearSelection();
      }}
      onDragCancel={() => {
        finishReferenceDrag.current?.(true);
        finishReferenceDrag.current = null;
      }}
      onDragEnd={handleDragEnd}
    >
      <SortableContext items={surfaceIds} strategy={strategy}>
        {props.children}
      </SortableContext>
    </DndContext>
  );
}

interface RightPanelTabHandlers {
  onKeepFile: (relativePath: string) => void;
  onActivate: (surface: RightPanelSurface, extendSelection: boolean) => void;
  onClose: (surface: RightPanelSurface) => void;
  onAuxClick: (event: ReactMouseEvent, surface: RightPanelSurface) => void;
  onContextMenu: (event: ReactMouseEvent, surface: RightPanelSurface) => void;
  onStartRename: (surfaceId: string) => void;
  onFinishRename: (surfaceId: string, title: string) => void;
}

// Chromium on Linux only suppresses primary-selection paste when mouseup is cancelled.
function preventTabMiddleButtonDefault(event: ReactMouseEvent) {
  if (event.button !== 1) return;
  event.preventDefault();
}

// Stable handlers and per-tab values let the compiler reuse tabs across parent renders.
function RightPanelTab(
  props: RightPanelTabHandlers & {
    surface: RightPanelSurface;
    dragDisabled: boolean;
    active: boolean;
    selected: boolean;
    tabListRef: RefObject<HTMLDivElement | null>;
    pending: boolean;
    title: string;
    audio: TabAudioState;
    audioRuntimeTabId: string | null;
    previewUrl: string | null;
    previewCapturedUrl: string | null;
    theme: "light" | "dark";
    environmentId: EnvironmentId | null;
    pullRequestStatusSeed: PullRequestTabStatusSeed | undefined;
    subagentsStatus?: "approval" | "user_input" | "running" | null | undefined;
    renaming: boolean;
    canRename: boolean;
    ownsDesktopTitleBar: boolean;
  },
) {
  const gt = useGT();
  const messages = useMessages();
  const {
    surface,
    audio,
    audioRuntimeTabId,
    onActivate,
    onKeepFile,
    onClose,
    onAuxClick,
    onContextMenu,
    onStartRename,
    onFinishRename,
  } = props;
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: surface.id,
    disabled: props.dragDisabled,
  });
  const translation = CSS.Translate.toString(transform);
  const { tabListRef } = props;
  const groupTranslation = props.selected && isDragging ? translation : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shares the applied drag transform with selected peers before paint, including during autoscroll
  useLayoutEffect(() => {
    if (groupTranslation === undefined) return;
    const strip = tabListRef.current;
    if (!strip) return;
    strip.setAttribute("data-dragging-selection", "");
    strip.style.setProperty("--selected-tab-drag-transform", groupTranslation);
    return () => {
      strip.removeAttribute("data-dragging-selection");
      strip.style.removeProperty("--selected-tab-drag-transform");
    };
  }, [groupTranslation, tabListRef]);
  const sideChatShellAtom =
    surface.kind === "thread" && props.environmentId !== null
      ? environmentThreadShells.quietThreadShellAtom(
          scopeThreadRef(props.environmentId, surface.threadId),
        )
      : NO_THREAD_SHELL;
  const sideChatTitle = useAtomValue(sideChatShellAtom, selectSideChatTabTitle);
  const title = sideChatTitle ?? props.title;
  const sideChatState = useAtomValue(sideChatShellAtom, sideChatTabState);
  const subagentsTabState =
    surface.kind !== "subagents" ||
    props.subagentsStatus === null ||
    props.subagentsStatus === undefined
      ? null
      : props.subagentsStatus === "approval"
        ? "needs approval"
        : props.subagentsStatus === "user_input"
          ? "needs input"
          : "running";
  const tabActivityState = sideChatState ?? subagentsTabState;
  const content = (
    <>
      <PanelTabCloseButton label={gt`Close ${{ title }}`} onClick={() => onClose(surface)}>
        <SurfaceIcon
          surface={surface}
          previewUrl={props.previewUrl}
          previewCapturedUrl={props.previewCapturedUrl}
          theme={props.theme}
          environmentId={props.environmentId}
          pullRequestStatusSeed={props.pullRequestStatusSeed}
          subagentsStatus={props.subagentsStatus}
        />
        {props.pending ? (
          <span
            className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-current"
            aria-hidden
          />
        ) : null}
      </PanelTabCloseButton>
      {audio === "none" || !audioRuntimeTabId ? null : (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              className="cursor-pointer flex size-4 shrink-0 items-center justify-center rounded-sm hover:bg-muted"
              aria-label={audio === "muted" ? gt`Unmute ${{ title }}` : gt`Mute ${{ title }}`}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                void previewBridge
                  ?.setAudioMuted(audioRuntimeTabId, audio !== "muted")
                  .catch(() => undefined);
              }}
            >
              {audio === "muted" ? (
                <VolumeOffIcon className="size-3" />
              ) : (
                <Volume2Icon className="size-3" />
              )}
            </button>
          }
          label={audio === "muted" ? gt`Unmute tab` : gt`Mute tab`}
        />
      )}
      {props.renaming ? (
        <input
          aria-label={gt`Device tab name`}
          dir={textDirection(title) ?? "auto"}
          className="w-24 min-w-0 rounded-sm bg-background px-1 outline-none ring-1 ring-inset ring-ring"
          defaultValue={title}
          ref={(element) => {
            element?.focus();
            element?.select();
          }}
          onInput={(event) => {
            event.currentTarget.dir = textDirection(event.currentTarget.value) ?? "auto";
          }}
          onBlur={(event) => onFinishRename(surface.id, event.currentTarget.value)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") event.currentTarget.blur();
            if (event.key === "Escape") {
              event.currentTarget.value = title;
              event.currentTarget.blur();
            }
          }}
        />
      ) : (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              onDoubleClick={(event) => {
                if (!event.shiftKey && isPreviewFileSurface(surface)) {
                  onKeepFile(surface.relativePath);
                }
                if (!event.shiftKey && surface.kind === "device" && props.canRename) {
                  onStartRename(surface.id);
                }
              }}
              className="cursor-pointer flex min-w-0 items-center before:absolute before:inset-0 before:-z-10 before:rounded-md"
              aria-pressed={props.active || props.selected}
              aria-label={
                tabActivityState === null
                  ? undefined
                  : gt`${{ title }}, ${{ state: messages(SIDE_CHAT_STATE_LABELS[tabActivityState]) }}`
              }
              onPointerEnter={
                props.active ? undefined : () => preloadRightPanelSurface(surface.kind)
              }
              onFocus={props.active ? undefined : () => preloadRightPanelSurface(surface.kind)}
              onClick={(event) => onActivate(surface, event.shiftKey)}
            >
              <span
                className={cn("truncate", isPreviewFileSurface(surface) && "italic")}
                dir={
                  sideChatTitle === null && surface.kind !== "device"
                    ? "auto"
                    : textDirection(title)
                }
              >
                {title}
              </span>
            </button>
          }
          label={
            surface.kind === "device" ? (
              <DeviceTabTooltip
                surface={surface}
                environmentId={props.environmentId}
                title={title}
              />
            ) : sideChatTitle === null ? (
              title
            ) : (
              <div dir={textDirection(title)}>{title}</div>
            )
          }
        />
      )}
    </>
  );
  return (
    <div
      data-active-tab={props.active}
      data-selected-tab={props.selected || undefined}
      onClick={(event) => {
        if (event.target === event.currentTarget) onActivate(surface, event.shiftKey);
      }}
      onMouseDown={preventTabMiddleButtonDefault}
      onMouseUp={preventTabMiddleButtonDefault}
      onAuxClick={(event) => onAuxClick(event, surface)}
      onContextMenu={(event) => onContextMenu(event, surface)}
      {...listeners}
      ref={setNodeRef}
      style={{ transform: translation, transition }}
      className={cn(
        "cursor-pointer group/tab relative isolate flex h-6 shrink-0 items-center gap-1 rounded-md pr-2 pl-1.5 text-xs",
        // An open side chat or subagent has no other title, so its tab shows more of it.
        props.active && surface.kind === "thread" ? "max-w-60" : "max-w-36",
        props.ownsDesktopTitleBar && "[-webkit-app-region:no-drag]",
        props.active
          ? "bg-accent text-foreground"
          : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        props.selected &&
          "bg-primary/15 text-foreground ring-1 ring-inset ring-primary/50 hover:bg-primary/20",
        props.selected &&
          !isDragging &&
          "in-data-dragging-selection:relative in-data-dragging-selection:z-10 in-data-dragging-selection:transform-(--selected-tab-drag-transform)! in-data-dragging-selection:transition-none!",
        (props.active || props.selected) &&
          "forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
        isDragging && "relative z-10",
      )}
    >
      {content}
    </div>
  );
}

export function RightPanelTabs({ ref, ...props }: RightPanelTabsProps) {
  const gt = useGT();
  const messages = useMessages();
  const focusedSurface = props.surfaces.find((surface) => surface.id === props.activeSurfaceId);
  const ownsDesktopTitleBar = isElectron && props.mode === "inline";
  const sideThreadActions = useSideThreadTabActions(props.environmentId);
  const browserProfiles = useBrowserDefaults().profiles;
  const { resolvedTheme } = useTheme();
  const tabListRef = useRef<HTMLDivElement>(null);
  const addSurfaceTriggerRef = useRef<HTMLButtonElement>(null);
  const [renamingDevice, setRenamingDevice] = useState<string | null>(null);
  const [selection, setSelection] = useState<{
    scope: RightPanelTabsProps["selectionScope"];
    anchorId: string;
    endId: string;
  } | null>(null);
  const [addSurfaceMenuOpen, setAddSurfaceMenuOpen] = useState(false);
  const [tabScrollState, setTabScrollState] = useState({
    hasOverflow: false,
    canScrollLeft: false,
    canScrollRight: false,
  });
  const anchorIndex = selection
    ? props.surfaces.findIndex((surface) => surface.id === selection.anchorId)
    : -1;
  const endIndex = selection
    ? props.surfaces.findIndex((surface) => surface.id === selection.endId)
    : -1;
  const hasSelection =
    selection !== null &&
    props.open !== false &&
    selection.scope === props.selectionScope &&
    selection.anchorId === props.activeSurfaceId &&
    anchorIndex >= 0 &&
    endIndex >= 0;
  if (selection !== null && !hasSelection) setSelection(null);
  const selectedSurfaces = hasSelection
    ? props.surfaces.slice(Math.min(anchorIndex, endIndex), Math.max(anchorIndex, endIndex) + 1)
    : [];
  const selectedIds = selectedSurfaces.map((surface) => surface.id);
  const clearSelection = useStableCallback(() => setSelection(null));
  useImperativeHandle(ref, () => ({
    closeSelectedTabs: () => {
      if (!hasSelection) return false;
      props.onCloseSelectedSurfaces(selectedSurfaces);
      return true;
    },
  }));

  const updateTabScrollState = (viewport: HTMLDivElement, availableWidth: number) => {
    // The arrows take up space in the strip only while the tabs overflow.
    const hasOverflow = viewport.scrollWidth - availableWidth > TAB_SCROLL_EDGE_TOLERANCE;
    const canScrollLeft = hasOverflow && viewport.scrollLeft > TAB_SCROLL_EDGE_TOLERANCE;
    const canScrollRight =
      hasOverflow &&
      viewport.scrollLeft + viewport.clientWidth < viewport.scrollWidth - TAB_SCROLL_EDGE_TOLERANCE;
    setTabScrollState((current) => {
      if (
        current.hasOverflow === hasOverflow &&
        current.canScrollLeft === canScrollLeft &&
        current.canScrollRight === canScrollRight
      ) {
        return current;
      }
      return { hasOverflow, canScrollLeft, canScrollRight };
    });
  };

  const scrollTabs = (direction: -1 | 1) => {
    const viewport = tabScrollViewport(tabListRef.current);
    if (!viewport) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    viewport.scrollBy({
      left: direction * Math.max(120, viewport.clientWidth * 0.75),
      behavior: reduceMotion ? "auto" : "smooth",
    });
  };

  const addSurfaceActions = [
    {
      label: msg("Browser"),
      icon: Globe2,
      shortcut: "B",
      available: props.browserAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.browser),
      onClick: props.onAddBrowser,
    },
    {
      label: msg("Terminal"),
      icon: TerminalSquare,
      shortcut: "T",
      available: props.terminalAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.terminal),
      onClick: props.onAddTerminal,
    },
    {
      label: msg("Files"),
      icon: Files,
      shortcut: "F",
      available: props.filesAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.files),
      onClick: props.onAddFiles,
    },
    {
      label: msg("Diff"),
      icon: FileDiff,
      shortcut: "D",
      available: props.diffAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.diff),
      onClick: props.onAddDiff,
    },
    {
      label: msg("Pull request"),
      icon: PullRequestGlyph.pullRequest,
      shortcut: "P",
      available: props.pullRequestAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.pullRequest),
      onPreload: preloadPullRequestDetailPanel,
      onClick: props.onAddPullRequest,
    },
    {
      label: msg("Linked items"),
      icon: PullRequestGlyph.link,
      shortcut: "L",
      available: props.pullRequestsAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.pullRequests),
      onPreload: preloadThreadPullRequestsPanel,
      onClick: props.onAddPullRequests,
    },
    {
      label: msg("Device"),
      icon: Smartphone,
      shortcut: "M",
      available: props.deviceAvailable,
      disabledReason: messages(SURFACE_DISABLED_REASONS.device),
      onClick: props.onAddDevice,
    },
    ...(props.onAddSubagents
      ? [
          {
            label: msg("Subagents"),
            icon: SubagentIcon,
            shortcut: "A",
            available: props.subagentsAvailable === true,
            disabledReason: messages(SURFACE_DISABLED_REASONS.subagents),
            onClick: props.onAddSubagents,
          },
        ]
      : []),
    ...(props.onAddSideChat
      ? [
          {
            label: msg("Side chat"),
            icon: MessagesSquare,
            shortcut: "S",
            available: props.sideChatAvailable === true && !props.sideChatDisabledReason,
            disabledReason:
              props.sideChatDisabledReason ?? messages(SURFACE_DISABLED_REASONS.sideChat),
            onClick: props.onAddSideChat,
          },
        ]
      : []),
  ] as const;
  const canAddSurface = addSurfaceActions.some((action) => action.available);

  if ((props.open === false || !canAddSurface) && addSurfaceMenuOpen) setAddSurfaceMenuOpen(false);

  // The panel is open whenever this button shows, so the label resolves the binding as open.
  const addSurfaceShortcutLabel = shortcutLabelForCommand(props.keybindings, "rightPanel.new", {
    context: { rightPanelOpen: true, terminalFocus: false },
  });

  // The panel's own window: a thread pop-out's panel must not take the main window's keys.
  const view = useOwnerWindow();
  const hiddenThread = use(HiddenThreadContext);
  const addSurfaceMenuBlocked = () =>
    !addSurfaceMenuOpen && view.document.querySelector(LAUNCHER_SHORTCUT_BLOCKING_LAYERS) !== null;
  const onNewSurfaceKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (
      resolveShortcutCommand(event, props.keybindings, {
        matchCommand: (candidate) => candidate === "rightPanel.new",
        readContext: () => ({ ...props.getShortcutContext(), rightPanelOpen: true }),
      }) !== "rightPanel.new"
    )
      return;
    if (addSurfaceMenuBlocked()) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && !addSurfaceMenuOpen) {
      addSurfaceTriggerRef.current?.focus();
      setAddSurfaceMenuOpen(true);
    }
  });
  // Forwarded from a focused browser page. Focusing the trigger here would let ChatView's
  // window-focus handler see a plain button and refocus the composer, closing the menu.
  const onMenuAction = useEffectEvent((action: string) => {
    if (action === "rightPanel.new" && !addSurfaceMenuBlocked()) setAddSurfaceMenuOpen(true);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes document keydown and the desktop menu action (forwarded from a focused browser page) for the new surface shortcut while the panel is open and can add a surface
  useEffect(() => {
    if (props.open === false || !canAddSurface || hiddenThread) return;
    view.document.addEventListener("keydown", onNewSurfaceKeyDown, true);
    // The browser page that forwards the action is in the main window.
    const unsubscribe =
      view === window ? window.desktopBridge?.onMenuAction(onMenuAction) : undefined;
    return () => {
      view.document.removeEventListener("keydown", onNewSurfaceKeyDown, true);
      unsubscribe?.();
    };
  }, [props.open, canAddSurface, hiddenThread, view]);

  const handleAddSurfaceMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const action = surfaceShortcutActionForKey(addSurfaceActions, event.nativeEvent);
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    setAddSurfaceMenuOpen(false);
    action.onClick();
  };

  const handleTabContextMenu = async (event: ReactMouseEvent, surface: RightPanelSurface) => {
    event.preventDefault();
    event.stopPropagation();

    const api = readLocalApi();
    if (!api) return;

    const surfaceIndex = props.surfaces.findIndex((entry) => entry.id === surface.id);
    if (surfaceIndex < 0) return;

    const { panelThreadRef } = props;
    const threadShell =
      surface.kind === "thread" && panelThreadRef
        ? readThreadShell(scopeThreadRef(panelThreadRef.environmentId, surface.threadId))
        : null;
    const sideChatShell = threadShell?.lineage.sideChat === true ? threadShell : null;

    const subagentStopTarget =
      surface.kind === "thread" && panelThreadRef && !sideChatShell
        ? sideThreadActions.subagentStopTarget(panelThreadRef, surface)
        : null;

    const items: ContextMenuItem<TabContextMenuAction>[] = [];
    if (sideChatShell) {
      items.push({
        id: "add-to-chat",
        label: gt`Add to chat`,
        // Closing an unused side chat deletes it, which would leave the link unreadable.
        disabled: sideChatShell.latestUserMessageAt === null,
      });
    }
    if ((surface.kind === "thread" || surface.kind === "linked-thread") && props.onOpenInMainView) {
      items.push({ id: "open-in-main-view", label: gt`Open in main view` });
    }
    if (surface.kind === "thread" && !sideChatShell && props.subagentsAvailable) {
      items.push({ id: "all-subagents", label: gt`Show all subagents` });
    }
    if (isPreviewFileSurface(surface) && props.onKeepFile) {
      items.push({ id: "keep-open", label: gt`Keep open` });
    }
    if (surface.kind === "device" && props.onRenameDevice)
      items.push({ id: "rename", label: gt`Rename` });
    if (surface.kind === "file" && surface.attachment === undefined) {
      items.push({ id: "copy-path", label: gt`Copy path` });
    }
    const menuPreviewTabId = previewTabIdOf(surface, props.previewSessions);
    const menuOverlay = menuPreviewTabId ? (props.desktopByTabId[menuPreviewTabId] ?? null) : null;
    const menuMuted = menuOverlay?.audioMuted ?? false;
    if (surface.kind === "preview") {
      items.push({
        id: "duplicate",
        label: gt`Duplicate`,
        disabled: !props.browserAvailable || !menuPreviewTabId || !props.onDuplicateBrowser,
      });
      items.push({
        id: "toggle-mute",
        ...tabMuteMenuItem(
          {
            overlay: menuOverlay,
            canResolveRuntimeTabId: props.previewRuntimeTabId !== undefined,
          },
          messages,
        ),
      });
    }
    items.push(
      selectedIds.includes(surface.id)
        ? { id: "close-selected", label: gt`Close selected tabs` }
        : { id: "close", label: gt`Close` },
      {
        id: "close-others",
        label: gt`Close others`,
        disabled: props.surfaces.length <= 1,
      },
      {
        id: "close-to-right",
        label: gt`Close to the right`,
        disabled: surfaceIndex >= props.surfaces.length - 1,
      },
      {
        id: "close-all",
        label: gt`Close all`,
        disabled: props.surfaces.length === 0,
      },
    );
    if (sideChatShell) {
      items.push({
        id: "delete-side-chat",
        label: gt`Delete side chat`,
        destructive: true,
        separatorBefore: true,
        disabled: !sideThreadActions.canDelete,
      });
    }
    if (subagentStopTarget) {
      items.push({
        id: "stop-subagent",
        label:
          subagentStopTarget.kind === "workflow" ? gt`Stop entire workflow` : gt`Stop subagent`,
        destructive: true,
        separatorBefore: true,
      });
    }

    const action = await api.contextMenu.show(
      items,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
    switch (action) {
      case "add-to-chat":
        if (surface.kind === "thread" && panelThreadRef) {
          sideThreadActions.addToChat(panelThreadRef, surface);
        }
        break;
      case "delete-side-chat":
        if (surface.kind === "thread" && panelThreadRef) {
          await sideThreadActions.deleteSideChat(panelThreadRef, surface);
        }
        break;
      case "stop-subagent":
        if (subagentStopTarget && panelThreadRef) {
          await sideThreadActions.stopSubagent(panelThreadRef.environmentId, subagentStopTarget);
        }
        break;
      case "all-subagents":
        props.onAddSubagents?.();
        break;
      case "open-in-main-view":
        if (surface.kind === "thread" || surface.kind === "linked-thread") {
          props.onOpenInMainView?.(surface);
        }
        break;
      case "keep-open":
        if (isPreviewFileSurface(surface)) {
          props.onKeepFile?.(surface.relativePath);
        }
        break;
      case "rename":
        setRenamingDevice(surface.id);
        break;
      case "copy-path":
        if (surface.kind === "file" && surface.attachment === undefined) {
          props.onCopyFilePath(surface.relativePath);
        }
        break;
      case "duplicate":
        props.onDuplicateBrowser?.(surface);
        break;
      case "toggle-mute": {
        const runtimeTabId =
          menuPreviewTabId && menuOverlay
            ? (props.previewRuntimeTabId?.(menuPreviewTabId) ?? null)
            : null;
        if (runtimeTabId) {
          void previewBridge?.setAudioMuted(runtimeTabId, !menuMuted).catch(() => undefined);
        }
        break;
      }
      case "close":
        props.onCloseSurface(surface);
        break;
      case "close-selected":
        props.onCloseSelectedSurfaces(selectedSurfaces);
        break;
      case "close-others":
        props.onCloseOtherSurfaces(surface);
        break;
      case "close-to-right":
        props.onCloseSurfacesToRight(surface);
        break;
      case "close-all":
        props.onCloseAllSurfaces();
        break;
      case null:
        break;
    }
  };
  const handleTabAuxClick = (event: ReactMouseEvent, surface: RightPanelSurface) => {
    if (event.button !== 1) return;
    event.preventDefault();
    event.stopPropagation();
    props.onCloseSurface(surface);
  };
  const onActivateTab = useStableCallback(
    (surface: RightPanelSurface, extendSelection: boolean) => {
      if (extendSelection && focusedSurface) {
        setSelection(
          surface.id === focusedSurface.id
            ? null
            : { scope: props.selectionScope, anchorId: focusedSurface.id, endId: surface.id },
        );
        return;
      }
      setSelection(null);
      props.onActivate(surface);
    },
  );
  const onCloseTab = useStableCallback(props.onCloseSurface);
  const onKeepFileTab = useStableCallback((relativePath: string) => {
    props.onKeepFile?.(relativePath);
  });
  const onTabAuxClick = useStableCallback(handleTabAuxClick);
  const onTabContextMenu = useStableCallback(
    (event: ReactMouseEvent, surface: RightPanelSurface) => {
      void handleTabContextMenu(event, surface);
    },
  );
  const onStartRenameTab = useStableCallback((surfaceId: string) => setRenamingDevice(surfaceId));
  const onFinishRenameTab = useStableCallback((surfaceId: string, title: string) => {
    props.onRenameDevice?.(surfaceId, title);
    setRenamingDevice(null);
  });

  // A newly active tab, or tabs that start overflowing, can sit outside the scrolled strip.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the active tab DOM node into view after it changes or the tab strip starts overflowing
  useEffect(() => {
    if (!props.activeSurfaceId || !tabScrollState.hasOverflow) return;
    const activeTab = tabListRef.current?.querySelector<HTMLElement>("[data-active-tab='true']");
    activeTab?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [props.activeSurfaceId, tabScrollState.hasOverflow]);

  const attachTabStrip = (strip: HTMLDivElement | null) => {
    const list = strip?.querySelector<HTMLDivElement>("[data-right-panel-tab-list]");
    const viewport = tabScrollViewport(list ?? null);
    if (!strip || !list || !viewport) return;
    tabListRef.current = list;

    const update = () => updateTabScrollState(viewport, strip.clientWidth);
    // Only a vertical mouse wheel is translated. Horizontal input scrolls natively, since
    // consuming it keeps Chromium from starting the gesture scroll that swipe navigation tracks.
    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      let delta = event.deltaY;
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= 16;
      if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= viewport.clientWidth;

      const previousScrollLeft = viewport.scrollLeft;
      viewport.scrollLeft += delta;
      if (viewport.scrollLeft === previousScrollLeft) return;
      event.preventDefault();
      update();
    };

    const content = viewport.firstElementChild;
    const stopObserving = observeResize(
      content ? [strip, viewport, content] : [strip, viewport],
      update,
    );
    viewport.addEventListener("scroll", update, { passive: true });
    viewport.addEventListener("wheel", handleWheel, { passive: false });
    update();

    return () => {
      tabListRef.current = null;
      stopObserving();
      viewport.removeEventListener("scroll", update);
      viewport.removeEventListener("wheel", handleWheel);
    };
  };

  const referenceOfSurface = (surface: RightPanelSurface): DraggedReference | null => {
    const { environmentId } = props;
    const title = surfaceTitle(surface, props.previewSessions, props.terminalLabelsById, messages);
    switch (surface.kind) {
      case "thread": {
        if (environmentId === null) return null;
        const { threadId } = surface;
        const shell = readThreadShell(scopeThreadRef(environmentId, threadId));
        return { type: "thread", environmentId, threadId, title: shell?.title || title };
      }
      case "pull-request":
      case "issue":
        return surface.url === undefined ? null : { type: "link", url: surface.url, title };
      case "file":
        return surface.attachment
          ? null
          : { type: "file", environmentId, path: surface.relativePath };
      default:
        return null;
    }
  };

  return (
    <PreviewPanelShell
      workspaceArea
      workspaceFocusKey={`panel:${props.environmentId}:${props.activeSurfaceId ?? "empty"}`}
      workspaceLabel={
        focusedSurface
          ? gt`Workspace panel: ${{
              title: surfaceTitle(
                focusedSurface,
                props.previewSessions,
                props.terminalLabelsById,
                messages,
              ),
            }}`
          : gt`Workspace panel`
      }
      mode={props.mode}
      {...(props.maximized !== undefined ? { maximized: props.maximized } : {})}
      {...(props.open !== undefined ? { open: props.open } : {})}
      {...(props.restoreFocusOnUnmount
        ? { restoreFocusOnUnmount: props.restoreFocusOnUnmount }
        : {})}
      {...(props.widthStorageKey !== undefined ? { widthStorageKey: props.widthStorageKey } : {})}
      {...(props.defaultWidth !== undefined ? { defaultWidth: props.defaultWidth } : {})}
      {...(props.inlineSize ? { inlineSize: props.inlineSize } : {})}
      onMouseDown={preventThumbButtonFocus}
      onMouseUp={(event) =>
        takeThumbButtonNavigation(
          event,
          focusedSurface?.kind === "preview"
            ? (action) => dispatchPreviewAction(action, view)
            : undefined,
        )
      }
    >
      <div
        className={cn(
          "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1 pl-2",
          props.mode === "inline" && !props.layoutControls ? "pr-28" : "pr-3",
          ownsDesktopTitleBar && "drag-region",
          ownsDesktopTitleBar && "wco:pr-(--workspace-native-controls-inset)",
          props.mode === "inline" && props.maximized && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        )}
        data-right-panel-tabbar
      >
        <div ref={attachTabStrip} className="flex h-full min-w-0 flex-1 items-center gap-1">
          <ScrollArea
            radius="none"
            hideScrollbars
            scrollFade
            className="min-w-0 flex-1"
            data-drag-region-clipped-no-drag={
              ownsDesktopTitleBar && tabScrollState.hasOverflow ? "" : undefined
            }
            data-right-panel-tab-list
            onKeyDown={(event) => {
              if (!hasSelection || event.key !== "Escape" || event.defaultPrevented) return;
              event.preventDefault();
              event.stopPropagation();
              clearSelection();
            }}
          >
            <div className="flex h-full w-max min-w-full items-center gap-1 in-data-dragging-selection:overflow-x-clip">
              <SortableTabList
                key={props.selectionScope}
                surfaces={props.surfaces}
                selectedIds={selectedIds}
                onClearSelection={clearSelection}
                onMove={props.onMoveSurfaces}
                referenceOf={referenceOfSurface}
              >
                {props.surfaces.map((surface) => {
                  const previewTabId = previewTabIdOf(surface, props.previewSessions);
                  const favicon = previewFaviconOf(
                    surface,
                    props.previewSessions,
                    props.desktopByTabId,
                  );
                  return (
                    <RightPanelTab
                      key={surface.id}
                      surface={surface}
                      dragDisabled={!props.onMoveSurfaces || renamingDevice === surface.id}
                      active={surface.id === props.activeSurfaceId}
                      selected={selectedIds.includes(surface.id)}
                      tabListRef={tabListRef}
                      pending={props.pendingSurfaceIds.has(surface.id)}
                      title={surfaceTitle(
                        surface,
                        props.previewSessions,
                        props.terminalLabelsById,
                        messages,
                      )}
                      audio={tabAudioState(
                        previewTabId ? (props.desktopByTabId[previewTabId] ?? null) : null,
                      )}
                      audioRuntimeTabId={
                        previewTabId ? (props.previewRuntimeTabId?.(previewTabId) ?? null) : null
                      }
                      previewUrl={favicon.url}
                      previewCapturedUrl={favicon.capturedUrl}
                      theme={resolvedTheme}
                      environmentId={props.environmentId}
                      pullRequestStatusSeed={props.pullRequestStatusSeeds?.[surface.id]}
                      subagentsStatus={props.subagentsStatus}
                      renaming={renamingDevice === surface.id}
                      canRename={props.onRenameDevice !== undefined}
                      ownsDesktopTitleBar={ownsDesktopTitleBar}
                      onActivate={onActivateTab}
                      onKeepFile={onKeepFileTab}
                      onClose={onCloseTab}
                      onAuxClick={onTabAuxClick}
                      onContextMenu={onTabContextMenu}
                      onStartRename={onStartRenameTab}
                      onFinishRename={onFinishRenameTab}
                    />
                  );
                })}
              </SortableTabList>
              {props.open !== false && canAddSurface ? (
                <Menu open={addSurfaceMenuOpen} onOpenChange={setAddSurfaceMenuOpen}>
                  <SharedTooltipTrigger
                    render={
                      <MenuTrigger
                        ref={addSurfaceTriggerRef}
                        render={
                          <Button
                            aria-label={gt`Add panel surface`}
                            className="shrink-0"
                            size="icon-xs"
                            variant="ghost-muted"
                          />
                        }
                      />
                    }
                    label={
                      addSurfaceShortcutLabel
                        ? gt`Add panel surface (${{ shortcut: addSurfaceShortcutLabel }})`
                        : gt`Add panel surface`
                    }
                    side="bottom"
                    disabled={addSurfaceMenuOpen}
                  >
                    <Plus className="size-3.5" />
                  </SharedTooltipTrigger>
                  <MenuPopup
                    align="start"
                    side="bottom"
                    sideOffset={6}
                    onKeyDownCapture={handleAddSurfaceMenuKeyDown}
                  >
                    {addSurfaceActions.map((action) => {
                      const Icon = action.icon;
                      if (action.label === "Browser" && action.available) {
                        return (
                          <MenuSub key={action.label}>
                            <MenuSubTrigger
                              className="[&>svg:last-child]:ms-0"
                              aria-keyshortcuts={action.shortcut}
                              onClick={(event) => {
                                const pointerType =
                                  "pointerType" in event.nativeEvent &&
                                  typeof event.nativeEvent.pointerType === "string"
                                    ? event.nativeEvent.pointerType
                                    : undefined;
                                if (!shouldOpenDefaultBrowserProfileFromMenuClick(pointerType))
                                  return;
                                setAddSurfaceMenuOpen(false);
                                action.onClick();
                              }}
                            >
                              <Icon />
                              {messages(action.label)}
                              <MenuShortcut>{action.shortcut}</MenuShortcut>
                            </MenuSubTrigger>
                            <MenuSubPopup className="max-w-56">
                              {browserProfiles.map((profile) => (
                                <MenuItem
                                  key={profile.id}
                                  onClick={() => props.onAddBrowserInProfile(profile.id)}
                                >
                                  <span
                                    className="min-w-0 truncate"
                                    dir={textDirection(profile.name)}
                                  >
                                    {profile.name}
                                  </span>
                                </MenuItem>
                              ))}
                            </MenuSubPopup>
                          </MenuSub>
                        );
                      }
                      return (
                        <SurfaceMenuItem
                          key={action.label}
                          available={action.available}
                          disabledReason={action.disabledReason}
                          shortcut={action.shortcut}
                          {...("onPreload" in action ? { onPreload: action.onPreload } : {})}
                          onClick={action.onClick}
                        >
                          <Icon />
                          {messages(action.label)}
                        </SurfaceMenuItem>
                      );
                    })}
                  </MenuPopup>
                </Menu>
              ) : null}
            </div>
          </ScrollArea>
          {tabScrollState.hasOverflow ? (
            <div
              className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]"
              role="group"
              aria-label={gt`Scroll panel tabs`}
            >
              <SharedTooltipTrigger
                render={
                  <span className="inline-flex">
                    <Button
                      aria-label={gt`Scroll tabs left`}
                      disabled={!tabScrollState.canScrollLeft}
                      onClick={() => scrollTabs(-1)}
                      size="icon-xs"
                      variant="ghost"
                    >
                      <ChevronLeft />
                    </Button>
                  </span>
                }
                label={
                  <>
                    <T>Scroll tabs left</T>
                  </>
                }
              />
              <SharedTooltipTrigger
                render={
                  <span className="inline-flex">
                    <Button
                      aria-label={gt`Scroll tabs right`}
                      disabled={!tabScrollState.canScrollRight}
                      onClick={() => scrollTabs(1)}
                      size="icon-xs"
                      variant="ghost"
                    >
                      <ChevronRight />
                    </Button>
                  </span>
                }
                label={
                  <>
                    <T>Scroll tabs right</T>
                  </>
                }
              />
            </div>
          ) : null}
        </div>
        {props.layoutControls}
        {ownsDesktopTitleBar && !props.layoutControls ? (
          <span aria-hidden className="hidden w-24 shrink-0 wco:block" />
        ) : null}
        {ownsDesktopTitleBar ? (
          <span
            aria-hidden
            className="pointer-events-none fixed top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)] h-[var(--workspace-topbar-height)] w-28 [-webkit-app-region:no-drag]"
          />
        ) : null}
      </div>
      {/* Positioned for the document panels kept behind the selected tab. */}
      <div className="relative flex min-h-0 flex-1 flex-col" data-right-panel-surface-content>
        {props.activeSurfaceId === null ? (
          <RightPanelEmptyState
            open={props.open ?? true}
            onAddBrowser={props.onAddBrowser}
            onAddBrowserInProfile={props.onAddBrowserInProfile}
            browserProfiles={browserProfiles}
            onAddTerminal={props.onAddTerminal}
            onAddDiff={props.onAddDiff}
            onAddFiles={props.onAddFiles}
            onAddPullRequest={props.onAddPullRequest}
            onAddPullRequests={props.onAddPullRequests}
            onAddDevice={props.onAddDevice}
            onAddSubagents={props.onAddSubagents}
            onAddSideChat={props.onAddSideChat}
            browserAvailable={props.browserAvailable}
            terminalAvailable={props.terminalAvailable}
            diffAvailable={props.diffAvailable}
            filesAvailable={props.filesAvailable}
            pullRequestAvailable={props.pullRequestAvailable}
            pullRequestsAvailable={props.pullRequestsAvailable}
            deviceAvailable={props.deviceAvailable}
            subagentsAvailable={props.subagentsAvailable === true}
            sideChatAvailable={props.sideChatAvailable === true}
            sideChatDisabledReason={props.sideChatDisabledReason ?? null}
          />
        ) : (
          props.children
        )}
      </div>
    </PreviewPanelShell>
  );
}

function DeviceTabTooltip(props: {
  surface: Extract<RightPanelSurface, { kind: "device" }>;
  environmentId: EnvironmentId | null;
  title: string;
}) {
  const gt = useGT();
  const target = props.surface.target;
  const { state } = useDeviceState(target ? props.environmentId : null);
  const device = target
    ? state.devices.find((entry) => entry.hostId === target.hostId && entry.id === target.deviceId)
    : undefined;
  const host = target ? state.hosts.find((entry) => entry.id === target.hostId) : undefined;
  return (
    <div className="flex flex-col gap-0.5">
      <span dir={textDirection(props.title)}>{props.title}</span>
      {target ? (
        <span className="text-muted-foreground">
          {host?.label ?? gt`Device host`},{" "}
          {device?.version ?? (target.platform === "ios" ? "iOS" : "Android")}
        </span>
      ) : null}
    </div>
  );
}

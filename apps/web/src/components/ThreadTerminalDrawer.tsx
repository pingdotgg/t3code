import { contextMenuSourceOf } from "../contextMenuSource";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  executeAtomQuery,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  readTerminalOutputUpdate,
  type TerminalActivityStatus,
  type TerminalOutputCursor,
  type TerminalOutputUpdate,
  type TerminalSessionState,
} from "@t3tools/client-runtime/state/terminal";
import { Plus, SquareTerminal } from "lucide-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  AuthPreviewOperateScope,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  TerminalProcessChangedError,
  type TerminalWriteInput,
  type ContextMenuItem,
  type ProviderInstanceId,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { getTerminalLabel } from "@t3tools/shared/terminalLabelsCopy";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";
import { m, type MessageResolver } from "../i18n/messages";
import { terminalTabTitle } from "../layout/surfaceTabLabels";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useContext,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Button } from "~/components/ui/button";
import { PanelTabCloseButton } from "~/components/ui/panel-tab-close-button";
import { PaneNotch } from "~/components/PaneNotch";
import { closeLayoutTabOrSelectionByUser } from "~/layout/layoutActions";
import { beginLayoutTabDrag } from "~/layout/layoutDrag";
import {
  handlePaneTabClick,
  isLayoutTabSelected,
  useIsLayoutTabSelected,
} from "~/layout/paneTabSelection";
import { useLayoutStore } from "~/layout/layoutStore";
import { useLayoutPane, useLayoutPaneFocusedRef } from "~/layout/layoutPaneContext";
import {
  LayoutPaneTab,
  LayoutPaneTabStrip,
  showLayoutTabMenu,
  useLayoutPaneSiblingTabs,
} from "~/layout/PaneTabs";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { readTextFromClipboard, writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import {
  COLLAPSED_SIDEBAR_INSET_EASE_CLASS,
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
} from "~/workspaceTitlebar";
import { type TerminalContextSelection } from "~/lib/terminalContext";
import {
  GhosttyTerminalSurface,
  type GhosttyTerminalSurfaceOptions,
  type TerminalFindMatch,
} from "~/terminal/ghostty/surface";
import { formatThreadFindCount } from "./chat/threadFind";
import { FindBar } from "./FindBar";
import { type GhosttyColor, type GhosttyTheme } from "~/terminal/ghostty/core";
import { useOpenInPreferredEditor } from "../editorPreferences";
import { useStableCallback } from "../hooks/useStableCallback";
import { isTerminalUrl, resolveTerminalLinkTarget } from "../terminal-links";
import {
  isDiffToggleShortcut,
  isTerminalClearShortcut,
  isTerminalFindShortcut,
  isTerminalNewShortcut,
  isTerminalCycleShortcut,
  isTerminalSplitShortcut,
  isTerminalSplitVerticalShortcut,
  isTerminalToggleShortcut,
  isThreadNavigationShortcut,
  resolveShortcutCommand,
  terminalDeleteShortcutData,
  terminalNavigationShortcutData,
} from "../keybindings";
import {
  DEFAULT_THREAD_TERMINAL_HEIGHT,
  MAX_TERMINALS_PER_GROUP,
  type ThreadTerminalGroup,
} from "../types";
import { readLocalApi } from "~/localApi";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { confirmTerminalClose, isTerminalCloseConfirmPending } from "~/lib/terminalCloseConfirm";
import { getTerminalFocusOwner, registerTerminalSplitTarget } from "~/lib/terminalFocus";
import { useClientSettings } from "../hooks/useSettings";
import { getFileMetadataQueryAtom } from "../hooks/useFileMetadata";
import { FileMetadataThreadContext } from "../hooks/FileMetadataThreadProvider";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { attachedTerminalSessionAtom } from "../state/terminalSessions";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useRevealActiveTab } from "../hooks/useRevealActiveTab";
import { serverEnvironment } from "../state/server";
import { previewEnvironment } from "../state/preview";
import { readEnvironmentScope } from "../state/session";
import { terminalEnvironment } from "../state/terminal";
import { useEnvironmentScope } from "../state/session";
import { openTerminalLinkInPreview } from "./preview/openTerminalLinkInPreview";
import { useOpenInSystemBrowser } from "../browser/useOpenInSystemBrowser";
import { terminalInputWriter } from "./terminal/terminalInputWriter";
import { useAtomCommand } from "../state/use-atom-command";
import { preventTerminalCloseShortcut } from "../lib/terminalCloseShortcut";
import { observeResize } from "../lib/observeResize";
import { threadShortcutContext } from "./Sidebar.logic";
import {
  consumePendingTerminalFocus,
  focusTerminal,
  focusTerminalViewport,
  registerTerminalFocusTarget,
} from "../lib/terminalFocus";
import {
  resolveTerminalFontPreference,
  resolveTerminalFontSizePreference,
  TYPOGRAPHY_ADVANCED_STORAGE_KEY,
} from "../appearanceFonts";

const MIN_DRAWER_HEIGHT = 180;
const MAX_DRAWER_HEIGHT_RATIO = 0.75;

interface DrawerLayout {
  viewportHeight: number;
  chatColumnHeight?: number;
  headerHeight?: number;
  composerHeight?: number;
}

function resolveTerminalDrawerMaxHeight(input: DrawerLayout): number {
  const windowCap = Math.max(
    MIN_DRAWER_HEIGHT,
    Math.floor(input.viewportHeight * MAX_DRAWER_HEIGHT_RATIO),
  );
  if (input.chatColumnHeight === undefined) return windowCap;
  // The composer overlays the timeline, so flex layout cannot reserve its
  // height; without this cap a tall drawer pushes it into the header.
  return Math.min(
    windowCap,
    Math.max(0, input.chatColumnHeight - (input.headerHeight ?? 0) - (input.composerHeight ?? 0)),
  );
}

const DRAG_HEIGHT_PROPERTY = "--terminal-drawer-drag-height";

function clampDrawerHeight(height: number, maxHeight: number): number {
  const safeHeight = Number.isFinite(height) ? height : DEFAULT_THREAD_TERMINAL_HEIGHT;
  return Math.min(Math.max(Math.round(safeHeight), MIN_DRAWER_HEIGHT), maxHeight);
}

function chatColumnOf(drawer: HTMLElement | null): HTMLElement | null {
  return drawer?.closest<HTMLElement>("[data-chat-column]") ?? null;
}

function readDrawerLayout(column: HTMLElement | null): Omit<DrawerLayout, "composerHeight"> {
  // The drawer's own window: a thread pop-out has its own height.
  const view = column?.ownerDocument.defaultView ?? (typeof window === "undefined" ? null : window);
  const viewportHeight = view?.innerHeight ?? 0;
  if (!column) return { viewportHeight };
  return {
    viewportHeight,
    chatColumnHeight: column.clientHeight,
    headerHeight: column.querySelector<HTMLElement>("[data-chat-header]")?.offsetHeight ?? 0,
  };
}

function writeSystemMessage(
  terminal: Pick<GhosttyTerminalSurface, "write">,
  message: string,
): void {
  terminal.write(`\r\n[terminal] ${message}\r\n`);
}

export function writeTerminalOutputUpdate(
  terminal: Pick<GhosttyTerminalSurface, "resetAndWrite" | "write">,
  update: TerminalOutputUpdate,
): void {
  if (update.type === "reset") {
    terminal.resetAndWrite(update.data);
  } else if (update.type === "append") {
    terminal.write(update.data);
  }
}

// Full-screen apps such as vim read their own modified arrows; shell motions would break them.
export function terminalPromptNavigationData(
  terminal: Pick<GhosttyTerminalSurface, "isAlternateScreen">,
  event: KeyboardEvent,
  platform?: string,
): string | null {
  return terminal.isAlternateScreen() ? null : terminalNavigationShortcutData(event, platform);
}

// Avoid formatting unbounded scrollback selections on every output update.
const MAX_COMPARED_SELECTION_CELLS = 3_000;

export function synchronizeTerminalOutput(
  terminal: Pick<
    GhosttyTerminalSurface,
    "resetAndWrite" | "write" | "getSelection" | "getSelectionCellCount" | "clearSelection"
  >,
  session: Pick<TerminalSessionState, "output" | "version">,
  cursor: TerminalOutputCursor,
): TerminalOutputCursor {
  if (session.version === 0) return cursor;
  const update = readTerminalOutputUpdate(session.output, cursor);
  if (update.type === "none") return update.cursor;
  const cells = terminal.getSelectionCellCount();
  const compared = cells <= MAX_COMPARED_SELECTION_CELLS;
  const selection = cells > 0 && compared ? terminal.getSelection() : "";
  writeTerminalOutputUpdate(terminal, update);
  if (!compared || (cells > 0 && terminal.getSelection() !== selection)) {
    terminal.clearSelection({ source: "output" });
  }
  return update.cursor;
}

/** Writes what changed between two session notifications: new output, then the error, again after a reset. */
export function synchronizeTerminalSession(
  terminal: Parameters<typeof synchronizeTerminalOutput>[0],
  previous: Pick<TerminalSessionState, "output" | "version" | "error">,
  session: Pick<TerminalSessionState, "output" | "version" | "error">,
  cursor: TerminalOutputCursor,
): TerminalOutputCursor {
  const nextCursor =
    session.version === previous.version && session.output === previous.output
      ? cursor
      : synchronizeTerminalOutput(terminal, session, cursor);
  // An attach failure can change only the error, keeping the last buffer.
  if (
    session.error !== null &&
    (session.error !== previous.error ||
      nextCursor.generation !== cursor.generation ||
      nextCursor.resetVersion !== cursor.resetVersion)
  ) {
    writeSystemMessage(terminal, session.error);
  }
  return nextCursor;
}

function parseTerminalColor(value: string, fallback: GhosttyColor): GhosttyColor {
  if (typeof document === "undefined") return fallback;

  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return fallback;

  context.clearRect(0, 0, 1, 1);
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
  if (alpha === 0) return fallback;

  return {
    r: red ?? fallback.r,
    g: green ?? fallback.g,
    b: blue ?? fallback.b,
  };
}

function hexToGhosttyColor(hex: string): GhosttyColor {
  const value = Number.parseInt(hex.slice(1), 16);
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

const TERMINAL_PALETTES = {
  light: [
    "#000000",
    "#cd3131",
    "#107c10",
    "#949800",
    "#0451a5",
    "#bc05bc",
    "#0598bc",
    "#555555",
    "#666666",
    "#cd3131",
    "#14ce14",
    "#b5ba00",
    "#0451a5",
    "#bc05bc",
    "#0598bc",
    "#a5a5a5",
  ].map(hexToGhosttyColor),
  dark: [
    "#000000",
    "#cd3131",
    "#0dbc79",
    "#e5e510",
    "#2472c8",
    "#bc3fbc",
    "#11a8cd",
    "#e5e5e5",
    "#666666",
    "#f14c4c",
    "#23d18b",
    "#f5f543",
    "#3b8eea",
    "#d670d6",
    "#29b8db",
    "#e5e5e5",
  ].map(hexToGhosttyColor),
};

// Read visibility when WASM finishes loading, not when setup starts.
function withLiveVisibility(
  visibleRef: { readonly current: boolean },
  options: Omit<GhosttyTerminalSurfaceOptions, "visible">,
): GhosttyTerminalSurfaceOptions {
  return {
    ...options,
    get visible() {
      return visibleRef.current;
    },
  };
}

function runtimeEnvSignature(runtimeEnv: Record<string, string> | undefined): string {
  if (!runtimeEnv) return "";
  return JSON.stringify(
    Object.entries(runtimeEnv)
      .filter(([key, value]) => key.length > 0 && typeof value === "string")
      .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey)),
  );
}

function normalizeComputedColor(value: string | null | undefined, fallback: string): string {
  const normalizedValue = value?.trim().toLowerCase();
  if (
    !normalizedValue ||
    normalizedValue === "transparent" ||
    normalizedValue === "rgba(0, 0, 0, 0)" ||
    normalizedValue === "rgba(0 0 0 / 0)"
  ) {
    return fallback;
  }
  return value ?? fallback;
}

function readThemeColor(styles: CSSStyleDeclaration, variable: string, fallback: string): string {
  return normalizeComputedColor(styles.getPropertyValue(variable), fallback);
}

function terminalFontOptions(family: string, size: number): { family?: string; size: number } {
  const trimmed = family.trim();
  return trimmed.length > 0 ? { family: trimmed, size } : { size };
}

export function terminalThemeFromApp(mountElement?: HTMLElement | null): GhosttyTheme {
  const drawerSurface =
    mountElement?.closest("[data-thread-terminal-drawer]") ??
    document.querySelector("[data-thread-terminal-drawer]") ??
    document.body;
  const drawerStyles = getComputedStyle(drawerSurface);
  const themeStyles = mountElement ? getComputedStyle(mountElement) : drawerStyles;
  const colorScheme = themeStyles.colorScheme;
  const isDark =
    colorScheme === "dark"
      ? true
      : colorScheme === "light"
        ? false
        : document.documentElement.classList.contains("dark");
  const fallbackBackground = isDark ? "rgb(18, 18, 18)" : "rgb(255, 255, 255)";
  const fallbackForeground = isDark ? "rgb(241, 241, 241)" : "rgb(33, 33, 33)";
  const bodyStyles = getComputedStyle(document.body);
  const rootThemeStyles = getComputedStyle(document.documentElement);
  const background = normalizeComputedColor(
    drawerStyles.backgroundColor,
    normalizeComputedColor(bodyStyles.backgroundColor, fallbackBackground),
  );
  const foreground = normalizeComputedColor(
    drawerStyles.color,
    normalizeComputedColor(bodyStyles.color, fallbackForeground),
  );
  const terminalBackground = readThemeColor(
    themeStyles,
    "--terminal-background",
    readThemeColor(rootThemeStyles, "--terminal-background", background),
  );
  const terminalForeground = readThemeColor(
    themeStyles,
    "--terminal-foreground",
    readThemeColor(rootThemeStyles, "--terminal-foreground", foreground),
  );
  const terminalCursor = readThemeColor(
    themeStyles,
    "--terminal-cursor",
    isDark ? "rgb(203, 203, 203)" : "rgb(55, 55, 55)",
  );
  const terminalSelection = readThemeColor(
    themeStyles,
    "--terminal-selection-background",
    isDark ? "rgba(203, 203, 203, 0.25)" : "rgba(62, 62, 62, 0.2)",
  );
  return {
    background: parseTerminalColor(
      terminalBackground,
      isDark ? { r: 18, g: 18, b: 18 } : { r: 255, g: 255, b: 255 },
    ),
    foreground: parseTerminalColor(
      terminalForeground,
      isDark ? { r: 241, g: 241, b: 241 } : { r: 33, g: 33, b: 33 },
    ),
    cursor: parseTerminalColor(
      terminalCursor,
      isDark ? { r: 203, g: 203, b: 203 } : { r: 55, g: 55, b: 55 },
    ),
    palette: TERMINAL_PALETTES[isDark ? "dark" : "light"],
    selectionBackground: terminalSelection,
  };
}

/** Rows of a selection that hold text, from `rowsText` (one line per row): blank rows dragged over add only newlines. */
export function terminalSelectionLineRange(
  startRow: number,
  rowsText: string,
): {
  lineStart: number;
  lineEnd: number;
} {
  const lines = rowsText.replace(/\r\n/g, "\n").split("\n");
  const first = lines.findIndex((line) => line.length > 0);
  const last = lines.findLastIndex((line) => line.length > 0);
  return {
    lineStart: startRow + 1 + Math.max(0, first),
    lineEnd: startRow + 1 + Math.max(0, last),
  };
}

export type TerminalContextMenuAction =
  | "add-to-chat"
  | "copy"
  | "paste"
  | "select-all"
  | "scroll-to-bottom";

function terminalSelectionMenuItems(options?: {
  canAddToChat?: boolean;
}): ContextMenuItem<"add-to-chat" | "copy">[] {
  return [
    ...(options?.canAddToChat === false
      ? []
      : ([
          {
            id: "add-to-chat",
            label: m(msg("Add to chat")),
            icon: "message-square-plus",
          },
        ] satisfies ContextMenuItem<"add-to-chat">[])),
    { id: "copy", label: m(msg("Copy")), icon: "copy" },
  ];
}

function terminalContextMenuItems(options: {
  hasSelection: boolean;
  canAddToChat?: boolean;
  readOnly?: boolean;
}): ContextMenuItem<TerminalContextMenuAction>[] {
  const { hasSelection, canAddToChat = true } = options;
  return [
    ...terminalSelectionMenuItems({ canAddToChat }).map((item) => ({
      ...item,
      disabled: !hasSelection,
    })),
    {
      id: "paste",
      label: m(msg("Paste")),
      icon: "clipboard-paste",
      ...(options.readOnly ? { disabled: true } : {}),
    },
    {
      id: "select-all",
      label: m(msg({ context: "select all terminal text" })`Select all`),
      icon: "text-select",
    },
    {
      id: "scroll-to-bottom",
      label: m(msg("Jump to latest")),
      icon: "arrow-down-to-line",
    },
  ];
}

const isTerminalProcessChanged = Schema.is(TerminalProcessChangedError);

/**
 * A writable session's attachment identity. A new one is a fresh PTY or
 * reconnect/re-attach that has not seen the surface's grid yet.
 */
function writableSessionGeneration(
  session: TerminalSessionState,
  canOperate: boolean,
): string | null {
  return canOperate && session.version > 0 && session.status === "running"
    ? `${session.output.generation}:${session.attachGeneration}`
    : null;
}

export function shouldHandleTerminalExit(
  current: TerminalSessionState["status"],
  synchronized: TerminalSessionState["status"] | null,
  alreadyHandled: boolean,
  version: number,
): boolean {
  return (
    version > 0 &&
    (current === "closed" || current === "exited") &&
    current !== synchronized &&
    !alreadyHandled
  );
}

interface TerminalViewportProps {
  advancedTypography: boolean;
  threadRef: ScopedThreadRef;
  threadId: ThreadId;
  terminalId: string;
  terminalLabel: string;
  cwd: string;
  worktreePath?: string | null;
  runtimeEnv?: Record<string, string>;
  providerInstanceId?: ProviderInstanceId;
  onSessionExited: () => void;
  onAddTerminalContext?:
    | ((selection: TerminalContextSelection) => void | Promise<boolean>)
    | undefined;
  /** Focuses the viewport when it mounts; otherwise focus arrives through `focusTerminal`. */
  autoFocus?: boolean;
  visible: boolean;
  keybindings: ResolvedKeybindingsConfig;
}

interface TerminalLaunchLocation {
  readonly cwd: string;
  readonly worktreePath?: string | null;
  readonly runtimeEnv?: Record<string, string>;
}

export function TerminalViewport(props: TerminalViewportProps) {
  const sessionKey = JSON.stringify([
    props.threadRef.environmentId,
    props.threadId,
    props.terminalId,
    props.cwd,
    props.worktreePath ?? null,
    runtimeEnvSignature(props.runtimeEnv),
  ]);
  return <TerminalSessionViewport key={sessionKey} {...props} />;
}

function TerminalSessionViewport({
  advancedTypography,
  threadRef,
  threadId,
  terminalId,
  terminalLabel,
  cwd,
  worktreePath,
  runtimeEnv,
  providerInstanceId,
  onSessionExited,
  onAddTerminalContext,
  autoFocus = false,
  visible,
  keybindings,
}: TerminalViewportProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const autoFocusedRef = useRef(false);
  const terminalRef = useRef<GhosttyTerminalSurface | null>(null);
  const visibleRef = useRef(visible);
  const paneFocusedRef = useLayoutPaneFocusedRef();
  const environmentId = threadRef.environmentId;
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const hasTerminalWriteAccess = useEffectEvent(() =>
    readEnvironmentScope(environmentId, AuthTerminalOperateScope),
  );
  const canOpenHostEditor = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canReadFilesystem = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  // The hovered candidate's readings, longest first.
  const [hoveredLink, setHoveredLink] = useState<ReadonlyArray<string> | null>(null);
  const gt = useGT();
  const [find, setFind] = useState<{
    readonly open: boolean;
    readonly focusId: number;
    readonly query: string;
    readonly matches: readonly TerminalFindMatch[];
    readonly active: number;
  }>({ open: false, focusId: 0, query: "", matches: [], active: -1 });
  const openFind = useEffectEvent(() =>
    setFind((current) => ({ ...current, open: true, focusId: current.focusId + 1 })),
  );
  const metadataThreadRef = useContext(FileMetadataThreadContext);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const hostname = serverConfig?.hostname;
  const readHostname = useEffectEvent(() => hostname);
  const linkMetadataQueries = (hoveredLink ?? []).map((text) =>
    canOpenHostEditor && canReadFilesystem
      ? getFileMetadataQueryAtom(
          environmentId,
          resolveTerminalLinkTarget(text, cwd, hostname),
          cwd,
          metadataThreadRef,
        )
      : null,
  );
  const canActivateTerminalLink = useEffectEvent((text: string) => {
    if (isTerminalUrl(text)) return true;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
    const exists = (query: (typeof linkMetadataQueries)[number] | undefined) => {
      const metadata = query ? AsyncResult.getOrElse(appAtomRegistry.get(query), () => null) : null;
      return metadata?.kind === "file" || metadata?.kind === "directory";
    };
    const index = hoveredLink?.indexOf(text) ?? -1;
    // A shorter reading stands in only once every longer one is known to be no file.
    return (
      index !== -1 &&
      linkMetadataQueries
        .slice(0, index)
        .every(
          (query) =>
            (!query || AsyncResult.isSuccess(appAtomRegistry.get(query))) && !exists(query),
        ) &&
      exists(linkMetadataQueries[index])
    );
  });
  const validateTerminalLink = useEffectEvent(async (text: string) => {
    if (isTerminalUrl(text)) return true;
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      !readEnvironmentScope(environmentId, AuthFilesystemReadScope)
    )
      return false;
    const query = getFileMetadataQueryAtom(
      environmentId,
      resolveTerminalLinkTarget(text, cwd, hostname),
      cwd,
      metadataThreadRef,
    );
    if (!query) return false;
    const result = await executeAtomQuery(appAtomRegistry, query, { reportFailure: false });
    return (
      result._tag === "Success" &&
      (result.value?.kind === "file" || result.value?.kind === "directory")
    );
  });
  const openInPreferredEditor = useOpenInPreferredEditor(
    environmentId,
    serverConfig?.availableEditors ?? [],
    worktreePath ?? cwd,
  );
  const openTerminalPath = useEffectEvent((target: string) => openInPreferredEditor(target));
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const runTerminalWrite = useAtomCommand(terminalEnvironment.write, {
    reportFailure: false,
  });
  // Recovery keeps the original registry-bound command after this viewport unmounts.
  const retainedTerminalWrite = useRef(runTerminalWrite);
  const runTerminalResize = useAtomCommand(terminalEnvironment.resize, {
    reportFailure: false,
  });
  const hasHandledExitRef = useRef(false);
  const selectionActionRequestIdRef = useRef(0);
  const readKeybindings = useEffectEvent(() => keybindings);
  const readThreadShortcutContext = useEffectEvent(() => threadShortcutContext(threadRef));
  const handleSessionExited = useEffectEvent(() => {
    if (hasTerminalWriteAccess()) onSessionExited();
  });
  const handleAddTerminalContext = useEffectEvent((selection: TerminalContextSelection) => {
    return onAddTerminalContext?.(selection);
  });
  const canAddSelectionToChat = useEffectEvent(() => onAddTerminalContext !== undefined);
  const readTerminalLabel = useEffectEvent(() => terminalLabel);
  const terminalFontFamily = useClientSettings((settings) =>
    resolveTerminalFontPreference({
      advanced: advancedTypography,
      code: settings.fontFamilyCode,
      terminal: settings.fontFamilyTerminal,
    }),
  );
  const terminalFontSize = useClientSettings((settings) =>
    resolveTerminalFontSizePreference({
      advanced: advancedTypography,
      code: settings.fontSizeCode,
      terminal: settings.fontSizeTerminal,
    }),
  );
  const terminalFontRef = useRef({ family: terminalFontFamily, size: terminalFontSize });
  // Keyed by the launch (see TerminalViewport), so the atom is fixed for this surface.
  const terminalSessionAtom = attachedTerminalSessionAtom(environmentId, {
    threadId,
    terminalId,
    cwd,
    ...(worktreePath !== undefined ? { worktreePath } : {}),
    ...(runtimeEnv ? { env: runtimeEnv } : {}),
    ...(providerInstanceId ? { providerInstanceId } : {}),
  });
  // Attaching starts with the viewport, while the WASM surface is still loading;
  // the surface reads the session itself, so output chunks never re-render here.
  useAtomMount(terminalSessionAtom);
  const readTerminalSession = useEffectEvent(() => appAtomRegistry.get(terminalSessionAtom));
  const subscribeTerminalSession = useEffectEvent(
    (listener: (session: TerminalSessionState) => void) =>
      appAtomRegistry.subscribe(terminalSessionAtom, listener),
  );
  // The surface reports a resent grid like any other, so the next report is the retry.
  const resizeRetryGenerationRef = useRef<string | null>(null);
  const resizeTerminal = useEffectEvent(async (cols: number, rows: number) => {
    const generation = writableSessionGeneration(readTerminalSession(), hasTerminalWriteAccess());
    const retry = generation !== null && generation === resizeRetryGenerationRef.current;
    resizeRetryGenerationRef.current = null;
    if (generation === null) return;
    const result = await runTerminalResize({
      environmentId,
      input: { threadId, terminalId, cols, rows },
    });
    // Resend the current grid, not this one: a newer resize may already be queued behind it.
    if (!retry && result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      resizeRetryGenerationRef.current = generation;
      terminalRef.current?.resendSize();
    }
  });
  const outputCursorRef = useRef<TerminalOutputCursor>(INITIAL_TERMINAL_OUTPUT_CURSOR);
  // Null until a surface sees its first session, so one already closed while loading still closes.
  const synchronizedStatusRef = useRef<TerminalSessionState["status"] | null>(null);
  const synchronizeTerminalStatus = useEffectEvent(
    (terminal: GhosttyTerminalSurface, status: TerminalSessionState["status"], version: number) => {
      const synchronized = synchronizedStatusRef.current;
      if (version > 0 && status === "running") {
        hasHandledExitRef.current = false;
      } else if (
        shouldHandleTerminalExit(status, synchronized, hasHandledExitRef.current, version)
      ) {
        hasHandledExitRef.current = true;
        writeSystemMessage(
          terminal,
          status === "closed" ? m(msg("Terminal closed")) : m(msg("Process exited")),
        );
        window.setTimeout(() => {
          if (hasHandledExitRef.current) {
            handleSessionExited();
          }
        }, 0);
      }
      if (version > 0) synchronizedStatusRef.current = status;
    },
  );
  const openInSystemBrowser = useOpenInSystemBrowser(environmentId);
  const openLinkInSystemBrowser = useEffectEvent((url: string) => openInSystemBrowser(url));
  const openLinkInPreview = useEffectEvent(
    (url: string, forceBrowser: boolean, fallbackToBrowser: () => void) =>
      openTerminalLinkInPreview({ url, threadRef, openPreview, fallbackToBrowser, forceBrowser }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sets the terminal input's readOnly from the operate grant and consumes a pending focus request
  useLayoutEffect(() => {
    if (terminalRef.current) terminalRef.current.input.readOnly = !canOperateTerminal;
    if (canOperateTerminal && visibleRef.current)
      consumePendingTerminalFocus(threadRef, terminalId);
  }, [canOperateTerminal, terminalId, threadRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes the imperative terminal's hovered link after filesystem metadata or editor permissions change
  useEffect(() => {
    const refresh = () => terminalRef.current?.refreshLinkActivation();
    const unsubscribes = linkMetadataQueries.flatMap((query) =>
      query ? [appAtomRegistry.subscribe(query, refresh, { immediate: true })] : [],
    );
    if (unsubscribes.length === 0) refresh();
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [linkMetadataQueries]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes visibility into the terminal surface before paint and consumes focus requests made while hidden
  useLayoutEffect(() => {
    visibleRef.current = visible;
    terminalRef.current?.setVisible(visible);
    // A request made while this viewport was hidden could not focus it.
    if (visible) consumePendingTerminalFocus(threadRef, terminalId);
  }, [terminalId, threadRef, visible]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies font family and size changes to the live Ghostty terminal surface
  useEffect(() => {
    const current = terminalFontRef.current;
    if (current.family === terminalFontFamily && current.size === terminalFontSize) return;
    terminalFontRef.current = { family: terminalFontFamily, size: terminalFontSize };
    void terminalRef.current?.setFont(terminalFontOptions(terminalFontFamily, terminalFontSize));
  }, [terminalFontFamily, terminalFontSize]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates the Ghostty terminal in the mount node and subscribes it to the terminal session
  useEffect(() => {
    const mount = containerRef.current;
    if (!mount) return;

    const localApi = readLocalApi();
    let cancelled = false;
    let teardown: (() => void) | null = null;
    let setupTerminal: GhosttyTerminalSurface | null = null;
    let setupCleanups: Array<() => void> = [];

    const setup = async (): Promise<(() => void) | null> => {
      const setupFont = terminalFontRef.current;
      const terminalOptions = withLiveVisibility(visibleRef, {
        theme: terminalThemeFromApp(mount),
        font: terminalFontOptions(setupFont.family, setupFont.size),
        onData: (data) => handleData(data),
        onBinary: (data) => void sendTerminalInput(data, m(msg("Terminal write failed")), "binary"),
        onReply: (data) => void sendTerminalInput(data, m(msg("Terminal write failed")), "reply"),
        onResize: (cols, rows) => void resizeTerminal(cols, rows),
        onSelectionChange: () => {},
        beforeKey: (event) => handleBeforeKey(event),
        onLinkActivate: (text, event) => handleLinkActivate(text, event),
        canActivateLink: (text) => canActivateTerminalLink(text),
        validateLink: (text) => validateTerminalLink(text),
        linkFolder: cwd,
        onLinkHover: (text, ...fallbacks) =>
          setHoveredLink(text !== null && !isTerminalUrl(text) ? [text, ...fallbacks] : null),
        // Surface listeners start before WASM loading finishes and the terminal handler exists.
        onContextMenu: (event) => {
          if (terminalRef.current) void showTerminalContextMenu(event);
        },
      });
      const terminal = await GhosttyTerminalSurface.create(mount, terminalOptions);
      if (cancelled) {
        terminal.dispose();
        return null;
      }
      terminal.setVisible(visibleRef.current);
      // Re-read theme changes during WASM loading, before the observer was installed.
      terminal.setTheme(terminalThemeFromApp(mount));
      setupTerminal = terminal;
      terminalRef.current = terminal;
      terminal.input.setAttribute("data-workspace-focus-default", "");
      terminal.input.readOnly = !hasTerminalWriteAccess();
      // Reapply font settings hydrated during loading, when terminalRef was null.
      const currentFont = terminalFontRef.current;
      if (currentFont.family !== setupFont.family || currentFont.size !== setupFont.size) {
        void terminal.setFont(terminalFontOptions(currentFont.family, currentFont.size));
      }
      const latestSession = readTerminalSession();
      terminal.setSharedGrid(latestSession.grid);
      const initialOutput = readTerminalOutputUpdate(
        latestSession.output,
        INITIAL_TERMINAL_OUTPUT_CURSOR,
      );
      if (initialOutput.type === "reset" && initialOutput.data.length > 0) {
        writeTerminalOutputUpdate(terminal, initialOutput);
      }
      outputCursorRef.current = initialOutput.cursor;
      if (latestSession.error !== null) writeSystemMessage(terminal, latestSession.error);
      synchronizedStatusRef.current = null;
      synchronizeTerminalStatus(terminal, latestSession.status, latestSession.version);
      // Read and subscribe in one synchronous step so no output lands between them.
      let previousSession = latestSession;
      let resizeGeneration = writableSessionGeneration(latestSession, hasTerminalWriteAccess());
      setupCleanups.push(
        subscribeTerminalSession((session) => {
          const nextResizeGeneration = writableSessionGeneration(session, hasTerminalWriteAccess());
          if (nextResizeGeneration !== resizeGeneration) {
            resizeGeneration = nextResizeGeneration;
            // The first fit can precede authorization/attach; replay the grid for each writable session, including
            // reconnects.
            if (nextResizeGeneration !== null) terminal.resendSize();
          }
          const previous = previousSession;
          if (
            previous.version > 0 &&
            session.version === 0 &&
            session.error === null &&
            session.status !== "error"
          ) {
            return;
          }
          previousSession = session;
          terminal.setSharedGrid(session.grid);
          synchronizeTerminalStatus(terminal, session.status, session.version);
          outputCursorRef.current = synchronizeTerminalSession(
            terminal,
            previous,
            session,
            outputCursorRef.current,
          );
        }),
      );
      if (
        hasTerminalWriteAccess() &&
        visibleRef.current &&
        mount.contains(mount.ownerDocument.activeElement)
      ) {
        terminal.focus();
      }

      const clearSelectionAction = () => {
        selectionActionRequestIdRef.current += 1;
      };
      setupCleanups.push(clearSelectionAction);

      const readSelectionAction = (): {
        clipboardText: string;
        selection: TerminalContextSelection;
      } | null => {
        const activeTerminal = terminalRef.current;
        if (!activeTerminal || !activeTerminal.hasSelection()) {
          return null;
        }
        const selectionText = activeTerminal.getSelection();
        const selectionPosition = activeTerminal.getSelectionPosition();
        const normalizedText = selectionText.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
        if (!selectionPosition || normalizedText.length === 0) {
          return null;
        }
        const { lineStart, lineEnd } = terminalSelectionLineRange(
          selectionPosition.start.y,
          activeTerminal.getSelectionRows(),
        );
        return {
          clipboardText: selectionText,
          selection: {
            terminalId,
            terminalLabel: readTerminalLabel(),
            lineStart,
            lineEnd,
            text: normalizedText,
          },
        };
      };

      const addSelectionToChat = async (clipboardText: string) => {
        // Output keeps moving the selected rows while a menu is open, so take
        // the line numbers now, and only if the same text is still selected.
        const current = readSelectionAction();
        if (current?.clipboardText !== clipboardText) return;
        const activeTerminal = terminalRef.current;
        const added = await handleAddTerminalContext(current.selection);
        if (
          added === false ||
          terminalRef.current !== activeTerminal ||
          activeTerminal?.getSelection() !== clipboardText
        )
          return;
        activeTerminal.clearSelection();
        activeTerminal.focus();
      };

      const reportIfCurrent = (requestId: number, error: unknown, fallback: string) => {
        if (requestId !== selectionActionRequestIdRef.current) return;
        const activeTerminal = terminalRef.current;
        if (activeTerminal) {
          writeSystemMessage(activeTerminal, thrownErrorMessage(error, m) ?? fallback);
        }
      };

      const focusIfCurrent = (requestId: number) => {
        if (requestId === selectionActionRequestIdRef.current) {
          terminalRef.current?.focus();
        }
      };

      const copySelection = async (text: string, requestId: number) => {
        try {
          await writeTextToClipboard(text, {
            target: "terminal selection",
            unavailableMessage: msg(
              "Clipboard API is unavailable while copying terminal selection.",
            ),
            failureMessage: msg("Failed to copy terminal selection to the clipboard."),
          });
        } catch (error) {
          reportIfCurrent(requestId, error, m(msg("Unable to copy terminal selection")));
        }
        focusIfCurrent(requestId);
      };

      const pasteFromClipboard = async (requestId: number) => {
        if (!hasTerminalWriteAccess()) return;
        const activeTerminal = terminalRef.current;
        if (!activeTerminal) return;
        try {
          // Let the surface own clipboard reads so paste shortcuts can supersede an in-flight menu paste.
          await activeTerminal.pasteFromClipboard(
            () =>
              readTextFromClipboard({
                target: "terminal input",
                unavailableMessage: msg(
                  "Clipboard API is unavailable while reading terminal input.",
                ),
                failureMessage: msg("Failed to read terminal input from the clipboard."),
              }),
            () => requestId === selectionActionRequestIdRef.current,
          );
        } catch (error) {
          reportIfCurrent(requestId, error, m(msg("Unable to read the clipboard")));
          return;
        }
        focusIfCurrent(requestId);
      };

      const showTerminalContextMenu = async (event: MouseEvent) => {
        if (!localApi || !terminalRef.current) return;
        // Prevent default before awaits; native menus offer a permanently disabled Paste over the canvas.
        event.preventDefault();
        clearSelectionAction();
        const selectionAction = readSelectionAction();
        const requestId = selectionActionRequestIdRef.current;
        let clicked: TerminalContextMenuAction | null;
        try {
          clicked = await localApi.contextMenu.show(
            terminalContextMenuItems({
              hasSelection: selectionAction !== null,
              canAddToChat: canAddSelectionToChat(),
              readOnly: !hasTerminalWriteAccess(),
            }),
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        } catch (error) {
          reportIfCurrent(requestId, error, m(msg("Unable to open the terminal context menu")));
          focusIfCurrent(requestId);
          return;
        }
        if (requestId !== selectionActionRequestIdRef.current || clicked === null) {
          return;
        }
        switch (clicked) {
          case "add-to-chat":
            if (selectionAction && canAddSelectionToChat()) {
              await addSelectionToChat(selectionAction.clipboardText);
            }
            return;
          case "copy":
            if (selectionAction) await copySelection(selectionAction.clipboardText, requestId);
            return;
          case "paste":
            await pasteFromClipboard(requestId);
            return;
          case "select-all":
            terminalRef.current?.selectAll();
            focusIfCurrent(requestId);
            return;
          case "scroll-to-bottom":
            terminalRef.current?.scrollToBottom();
            focusIfCurrent(requestId);
            return;
        }
      };

      const canWriteInput = () => readEnvironmentScope(environmentId, AuthTerminalOperateScope);
      const writeInputChunk = (
        data: string,
        kind?: "binary" | "reply",
        options?: Pick<TerminalWriteInput, "bracketedPaste" | "plainWrite" | "expectedPid">,
      ) =>
        retainedTerminalWrite.current({
          environmentId,
          input: {
            threadId,
            terminalId,
            data,
            ...(kind === undefined ? {} : { [kind]: true }),
            ...options,
          },
        });
      const sendTerminalInput = (
        data: string,
        fallbackError: string,
        kind?: "binary" | "reply",
      ) => {
        // The server rejects input until the shell runs, and each rejection would print an error.
        // Input belongs to the shell and surface it was typed into; a restart the client has seen drops what is left.
        const session = readTerminalSession();
        const generation = writableSessionGeneration(session, hasTerminalWriteAccess());
        const lifecycleVersion = session.lifecycleVersion;
        if (generation === null) return;
        const writeInput = terminalInputWriter(
          JSON.stringify([environmentId, threadId, terminalId]),
        );
        let reported = false;
        const report = (message: string) => {
          if (reported || terminalRef.current !== terminal) return;
          reported = true;
          writeSystemMessage(terminal, message);
        };
        return writeInput(
          data,
          async (chunk, framing, cancelled) => {
            if (terminalRef.current !== terminal) return "not-dispatched";
            const currentSession = appAtomRegistry.get(terminalSessionAtom);
            if (
              currentSession.lifecycleVersion !== lifecycleVersion ||
              writableSessionGeneration(currentSession, canWriteInput()) !== generation
            ) {
              return "not-dispatched";
            }
            const expectedPid =
              framing && session.supportsConditionalWrites ? session.pid : undefined;
            if (expectedPid === null) return "not-dispatched";
            const result = await writeInputChunk(chunk, kind, {
              ...(kind ? {} : framing),
              ...(expectedPid === undefined ? {} : { expectedPid }),
            });
            if (result._tag === "Success") return true;
            const error = squashAtomCommandFailure(result);
            if (isTerminalProcessChanged(error)) return "not-dispatched";
            const latestSession =
              terminalRef.current === terminal ? appAtomRegistry.get(terminalSessionAtom) : null;
            const staleSession =
              latestSession !== null &&
              latestSession.version > 0 &&
              (latestSession.lifecycleVersion !== lifecycleVersion ||
                latestSession.status === "closed" ||
                latestSession.status === "exited");
            if (
              terminalRef.current === terminal &&
              !isAtomCommandInterrupted(result) &&
              !cancelled?.() &&
              !staleSession
            ) {
              report(thrownErrorMessage(error, m) ?? fallbackError);
            }
            return false;
          },
          // The attachment's PID stays with the paste even after the viewport detaches.
          async (bracketed) => {
            if (kind || session.pid === null) return true;
            const expectedPid = session.supportsConditionalWrites ? session.pid : undefined;
            const pidGuard = expectedPid === undefined ? {} : { expectedPid };
            if (!bracketed) {
              // Only releases the server's hold, which also ends when that process exits.
              if (terminalRef.current === terminal) {
                const current = appAtomRegistry.get(terminalSessionAtom);
                if (current.version > 0 && current.lifecycleVersion !== lifecycleVersion) {
                  return true;
                }
              }
              await writeInputChunk("", undefined, { plainWrite: "abort", ...pidGuard });
              return true;
            }
            if (!canWriteInput()) return false;
            if (!session.supportsConditionalWrites) {
              const attached =
                terminalRef.current === terminal ? appAtomRegistry.get(terminalSessionAtom) : null;
              if (attached && attached.version > 0) {
                if (attached.status === "closed" || attached.status === "exited") return true;
                if (attached.pid !== null && attached.pid !== session.pid) return true;
              }
              const metadata = appAtomRegistry.get(
                terminalEnvironment.metadata({ environmentId, input: null }),
              );
              if (!AsyncResult.isSuccess(metadata)) return false;
              const current = metadata.value.find(
                (item) => item.threadId === threadId && item.terminalId === terminalId,
              );
              if (current?.pid == null) return false;
              if (attached) {
                // An unguarded write needs both streams to agree the original PTY is running.
                if (attached.status !== "running" || attached.pid !== current.pid) return false;
              } else if (current.pid !== session.pid || current.status === "exited") {
                return true;
              }
              if (current.status !== "running" || current.pid !== session.pid) return false;
            }
            const result = await writeInputChunk("\x1b[201~", undefined, {
              bracketedPaste: "abort",
              ...pidGuard,
            });
            if (result._tag === "Success") return true;
            const error = squashAtomCommandFailure(result);
            if (isTerminalProcessChanged(error)) return true;
            if (!isAtomCommandInterrupted(result)) {
              report(thrownErrorMessage(error, m) ?? m(msg("Failed to close interrupted paste")));
            }
            return false;
          },
          () =>
            report(m(msg("Terminal paste interrupted. Paste again when the terminal is ready."))),
        );
      };

      function handleBeforeKey(event: KeyboardEvent): boolean {
        const currentKeybindings = readKeybindings();
        const options = { context: { ...readThreadShortcutContext(), terminalFocus: true } };
        if (preventTerminalCloseShortcut(event, currentKeybindings)) {
          return false;
        }
        if (isTerminalFindShortcut(event)) {
          event.preventDefault();
          event.stopPropagation();
          openFind();
          return false;
        }
        if (
          isTerminalToggleShortcut(event, currentKeybindings, options) ||
          isTerminalSplitShortcut(event, currentKeybindings, options) ||
          isTerminalSplitVerticalShortcut(event, currentKeybindings, options) ||
          isTerminalNewShortcut(event, currentKeybindings, options) ||
          isTerminalCycleShortcut(event, currentKeybindings, options) ||
          isDiffToggleShortcut(event, currentKeybindings, options) ||
          // Match Sidebar's context, or a key it will reject skips the shell.
          isThreadNavigationShortcut(event, currentKeybindings, options)
        ) {
          return false;
        }
        // Tab switching and the side pane fill belong to the layout, so they bubble to the app.
        const command = resolveShortcutCommand(event, currentKeybindings, options);
        if (
          command === "tab.next" ||
          command === "tab.previous" ||
          command === "rightPanel.toggleMaximized"
        ) {
          return false;
        }

        const activeTerminal = terminalRef.current;
        const navigationData = activeTerminal
          ? terminalPromptNavigationData(activeTerminal, event)
          : null;
        if (navigationData !== null) {
          event.preventDefault();
          event.stopPropagation();
          void sendTerminalInput(navigationData, m(msg("Failed to move cursor")));
          return false;
        }

        const deleteData = terminalDeleteShortcutData(event);
        if (deleteData !== null) {
          event.preventDefault();
          event.stopPropagation();
          void sendTerminalInput(deleteData, m(msg("Failed to delete terminal input")));
          return false;
        }

        if (!isTerminalClearShortcut(event)) return true;
        event.preventDefault();
        event.stopPropagation();
        void sendTerminalInput("\u000c", m(msg("Failed to clear terminal")));
        return false;
      }

      function handleLinkActivate(text: string, event: MouseEvent): void {
        if (
          !isTerminalUrl(text) &&
          !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
        )
          return;
        const latestTerminal = terminalRef.current;
        if (!latestTerminal) return;
        if (isTerminalUrl(text)) {
          if (!localApi) {
            writeSystemMessage(
              latestTerminal,
              m(msg("Opening links is unavailable in this browser.")),
            );
            return;
          }
          const fallbackToBrowser = () => {
            void openLinkInSystemBrowser(text).catch((error: unknown) => {
              writeSystemMessage(
                latestTerminal,
                thrownErrorMessage(error, m) ?? m(msg("Unable to open link")),
              );
            });
          };
          if (!readEnvironmentScope(environmentId, AuthPreviewOperateScope)) {
            fallbackToBrowser();
            return;
          }
          void openLinkInPreview(text, event.metaKey || event.ctrlKey, fallbackToBrowser).catch(
            (error: unknown) => {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: m(msg("Unable to open link")),
                  description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
                }),
              );
            },
          );
          return;
        }
        const target = resolveTerminalLinkTarget(text, cwd, readHostname());
        void (async () => {
          const result = await openTerminalPath(target);
          if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
            return;
          }
          const error = squashAtomCommandFailure(result);
          writeSystemMessage(
            latestTerminal,
            thrownErrorMessage(error, m) ?? m(msg("Unable to open path")),
          );
        })();
      }

      function handleData(data: string): void {
        void sendTerminalInput(data, m(msg("Terminal write failed")));
      }

      const themeObserver = new MutationObserver(() => {
        const activeTerminal = terminalRef.current;
        if (!activeTerminal) return;
        activeTerminal.setTheme(terminalThemeFromApp(containerRef.current));
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "style"],
      });
      setupCleanups.push(() => themeObserver.disconnect());

      const fitTimer = window.setTimeout(() => {
        const activeTerminal = terminalRef.current;
        if (!activeTerminal) return;
        const wasAtBottom = activeTerminal.isAtBottom();
        activeTerminal.fit();
        if (wasAtBottom) {
          activeTerminal.scrollToBottom();
        }
      }, 30);
      setupCleanups.push(() => window.clearTimeout(fitTimer));

      const cleanups = setupCleanups;
      setupCleanups = [];
      setupTerminal = null;
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
        if (terminalRef.current === terminal) terminalRef.current = null;
        terminal.dispose();
      };
    };

    void setup()
      .then((nextTeardown) => {
        if (cancelled) {
          nextTeardown?.();
          return;
        }
        teardown = nextTeardown;
      })
      .catch((error: unknown) => {
        for (const cleanup of setupCleanups.toReversed()) cleanup();
        setupCleanups = [];
        if (terminalRef.current === setupTerminal) terminalRef.current = null;
        setupTerminal?.dispose();
        setupTerminal = null;
        if (cancelled) return;
        const message =
          thrownErrorMessage(error, m) ?? m(msg("Unable to initialize libghostty-vt"));
        mount.textContent = m(msg`${{ message }}. Close and reopen the terminal to retry.`);
      });

    return () => {
      cancelled = true;
      const hadFocus = mount.contains(mount.ownerDocument.activeElement);
      teardown?.();
      if (hasTerminalWriteAccess() && hadFocus && mount.isConnected) {
        mount.focus({ preventScroll: true });
      }
    };
  }, [cwd, environmentId, terminalId, terminalSessionAtom, threadId]);

  const attachContainer = (mount: HTMLDivElement) => {
    containerRef.current = mount;
    const focus = () =>
      focusTerminalViewport({
        mount,
        surface: terminalRef.current,
        canOperate:
          paneFocusedRef.current && readEnvironmentScope(environmentId, AuthTerminalOperateScope),
        visible: visibleRef.current,
      });
    // Once per viewport: a re-attached ref (a fresh callback identity) must not
    // pull focus back on every render of a chatty terminal. As a request, it
    // waits for the grant or for the viewport to show when it cannot focus yet.
    if (autoFocus && !autoFocusedRef.current) {
      autoFocusedRef.current = true;
      focusTerminal(threadRef, terminalId);
    }
    const unregister = registerTerminalFocusTarget({
      threadRef,
      terminalId,
      element: mount,
      focus,
    });
    return () => {
      unregister();
      containerRef.current = null;
    };
  };
  const changeFindQuery = (query: string) => {
    const terminal = terminalRef.current;
    const matches = terminal?.findMatches(query) ?? [];
    // The newest match first, nearest the prompt.
    const active = matches.length - 1;
    if (active >= 0) terminal?.revealMatch(matches[active]!, query);
    else if (find.active >= 0) terminal?.clearSelection();
    setFind((current) => ({ ...current, query, matches, active }));
  };
  const stepFind = (forward: boolean) => {
    const terminal = terminalRef.current;
    if (!terminal || find.query.length === 0) return;
    // Output since the last step can add or move matches, so search again from the current one.
    const current = find.matches[find.active];
    const matches = terminal.findMatches(find.query);
    const at = current
      ? matches.findIndex(
          (match) =>
            match.row > current.row || (match.row === current.row && match.index >= current.index),
        )
      : -1;
    const after = at === -1 ? matches.length : at;
    const exact =
      at !== -1 && matches[at]!.row === current?.row && matches[at]!.index === current.index;
    const next = forward ? (exact ? after + 1 : after) : after - 1;
    const active = matches.length === 0 ? -1 : (next + matches.length) % matches.length;
    if (active >= 0) terminal.revealMatch(matches[active]!, find.query);
    setFind((state) => ({ ...state, matches, active }));
  };
  const closeFind = () => {
    const terminal = terminalRef.current;
    // A selected match would turn the next Ctrl+C into a copy.
    if (find.active >= 0) terminal?.clearSelection();
    setFind((current) => ({ ...current, open: false, query: "", matches: [], active: -1 }));
    terminal?.focus();
  };
  const findTotal = find.matches.length;

  return (
    <div className="relative h-full w-full">
      <div
        ref={attachContainer}
        tabIndex={-1}
        className="relative h-full w-full overflow-hidden bg-(--terminal-background)"
      />
      {find.open ? (
        <FindBar
          label={gt`Find in terminal`}
          query={find.query}
          countLabel={find.query ? formatThreadFindCount(find.active, findTotal) : ""}
          noResults={find.query.length > 0 && findTotal === 0}
          navigationDisabled={findTotal === 0}
          focusRequestId={find.focusId}
          onQueryChange={changeFindQuery}
          onStep={stepFind}
          onClose={closeFind}
          // Over the drawer's split, new and close buttons, which share this corner.
          className="top-2 right-2"
        />
      ) : null}
    </div>
  );
}

interface ThreadTerminalDrawerProps {
  /** "pane" fills a layout pane (cmd+J) and still owns the drawer's terminals. */
  mode?: "drawer" | "panel" | "pane";
  threadRef: ScopedThreadRef;
  threadId: ThreadId;
  threadTitle?: string | null;
  cwd: string;
  worktreePath?: string | null;
  runtimeEnv?: Record<string, string>;
  visible?: boolean;
  height: number;
  /** Space the chat column keeps for the composer overlay; only read in drawer mode. */
  composerHeight?: number;
  terminalIds: string[];
  activeTerminalId: string;
  terminalGroups: ThreadTerminalGroup[];
  activeTerminalGroupId: string;
  onSplitTerminal: () => void;
  onSplitTerminalVertical: () => void;
  onNewTerminal: () => void;
  newShortcutLabel?: string | undefined;
  closeShortcutLabel?: string | undefined;
  onActiveTerminalChange: (terminalId: string) => void;
  onCloseTerminal: (terminalId: string, threadRef?: ScopedThreadRef) => void;
  onHeightChange: (height: number) => void;
  onAddTerminalContext:
    | ((selection: TerminalContextSelection) => void | Promise<boolean>)
    | undefined;
  keybindings: ResolvedKeybindingsConfig;
  terminalLabelsById?: ReadonlyMap<string, string>;
  /** Run status per terminal for the tab's tooltip; missing ids read as an idle shell. */
  terminalStatusById?: ReadonlyMap<string, TerminalActivityStatus>;
  terminalLaunchLocationsById?: ReadonlyMap<string, TerminalLaunchLocation>;
  /** Its sessions are still loading: with none to show yet, it draws just its background. */
  attaching?: boolean;
}

function TerminalSplitPanes({
  terminalIds,
  splitDirection,
  activeTerminalId,
  terminalLabelById,
  resolveLaunchLocation,
  onActiveTerminalChange,
  onCloseTerminal,
  advancedTypography,
  threadRef,
  threadId,
  onAddTerminalContext,
  visible,
  keybindings,
}: {
  terminalIds: readonly string[];
  splitDirection: "horizontal" | "vertical";
  activeTerminalId: string;
  terminalLabelById: ReadonlyMap<string, string>;
  resolveLaunchLocation: (terminalId: string) => TerminalLaunchLocation;
  onActiveTerminalChange: (terminalId: string) => void;
  onCloseTerminal: (terminalId: string, threadRef?: ScopedThreadRef) => void;
  advancedTypography: boolean;
  threadRef: ScopedThreadRef;
  threadId: ThreadId;
  onAddTerminalContext:
    | ((selection: TerminalContextSelection) => void | Promise<boolean>)
    | undefined;
  visible: boolean;
  keybindings: ResolvedKeybindingsConfig;
}) {
  const gt = useGT();
  return (
    <div
      className="grid h-full w-full min-w-0 gap-0 overflow-hidden"
      style={
        splitDirection === "vertical"
          ? {
              gridTemplateRows: `repeat(${terminalIds.length}, minmax(0, 1fr))`,
            }
          : {
              gridTemplateColumns: `repeat(${terminalIds.length}, minmax(0, 1fr))`,
            }
      }
    >
      {terminalIds.map((terminalId) => {
        const terminalLaunchLocation = resolveLaunchLocation(terminalId);
        return (
          <div
            key={terminalId}
            className={`min-h-0 min-w-0 ${
              splitDirection === "vertical"
                ? "border-t first:border-t-0"
                : "border-l first:border-l-0"
            } ${terminalId === activeTerminalId ? "border-strong-foreground/30" : "border-border"}`}
            onPointerDownCapture={() => {
              if (terminalId !== activeTerminalId) {
                onActiveTerminalChange(terminalId);
              }
            }}
          >
            <div className="h-full">
              <TerminalViewport
                advancedTypography={advancedTypography}
                threadRef={threadRef}
                threadId={threadId}
                terminalId={terminalId}
                terminalLabel={terminalLabelById.get(terminalId) ?? gt`Terminal`}
                cwd={terminalLaunchLocation.cwd}
                {...(terminalLaunchLocation.worktreePath !== undefined
                  ? { worktreePath: terminalLaunchLocation.worktreePath }
                  : {})}
                {...(terminalLaunchLocation.runtimeEnv
                  ? { runtimeEnv: terminalLaunchLocation.runtimeEnv }
                  : {})}
                onSessionExited={() => onCloseTerminal(terminalId, threadRef)}
                onAddTerminalContext={onAddTerminalContext}
                visible={visible}
                keybindings={keybindings}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface TerminalActionButtonProps {
  label: string;
  onClick: () => void;
  unavailable?: boolean;
  children: ReactNode;
  /** "bare" for the notch's "+", which matches the chat tab strip's. */
  variant?: "ghost-muted" | "bare";
}

/**
 * The terminal pane's tabs: in a layout pane they sit in the pane's notch with
 * "+" as its last child, like a chat's tabs. The drawer keeps a plain row.
 */
function TerminalTabsNotch({
  notch,
  newTerminalButton,
  children,
}: {
  notch: boolean;
  newTerminalButton: ReactNode;
  children: ReactNode;
}) {
  if (!notch) return children;
  return (
    <PaneNotch>
      <LayoutPaneTabStrip>{children}</LayoutPaneTabStrip>
      <span data-pane-notch-add="" className="flex shrink-0">
        {newTerminalButton}
      </span>
    </PaneNotch>
  );
}

function TerminalTabStrip({
  notch,
  ref,
  children,
}: {
  notch: boolean;
  ref: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const gt = useGT();
  const { tabId, paneId } = useLayoutPane();
  const selected = useIsLayoutTabSelected(notch ? paneId : null, notch ? tabId : null);
  if (notch) {
    return (
      <div
        ref={ref}
        data-layout-pane-tab={tabId ?? undefined}
        data-selected-tab={selected ? "" : undefined}
        className="flex shrink-0 items-center gap-1"
        role="tablist"
        aria-label={gt`Terminals`}
      >
        {children}
      </div>
    );
  }
  return (
    <ScrollArea radius="none" ref={ref} hideScrollbars scrollFade className="min-w-0 flex-1">
      <div
        className="flex h-full w-max min-w-full items-center gap-1"
        role="tablist"
        aria-label={gt`Terminals`}
      >
        {children}
      </div>
    </ScrollArea>
  );
}

function TerminalActionButton({
  label,
  onClick,
  unavailable,
  children,
  variant = "ghost-muted",
}: TerminalActionButtonProps) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={
          <Button
            size="icon-xs"
            variant={variant}
            onClick={() => {
              if (!unavailable) onClick();
            }}
            aria-label={label}
            aria-disabled={unavailable || undefined}
          />
        }
      >
        {children}
      </PopoverTrigger>
      <PopoverPopup
        tooltipStyle
        side="bottom"
        sideOffset={6}
        align="center"
        className="pointer-events-none select-none"
      >
        {label}
      </PopoverPopup>
    </Popover>
  );
}

export default function ThreadTerminalDrawer({
  mode = "drawer",
  threadRef,
  threadId,
  threadTitle,
  cwd,
  worktreePath,
  runtimeEnv,
  visible = true,
  height,
  composerHeight = 0,
  terminalIds,
  activeTerminalId,
  terminalGroups,
  activeTerminalGroupId,
  onSplitTerminal,
  onSplitTerminalVertical,
  onNewTerminal,
  newShortcutLabel,
  closeShortcutLabel,
  onActiveTerminalChange,
  onCloseTerminal,
  onHeightChange,
  onAddTerminalContext,
  keybindings,
  terminalLabelsById,
  terminalStatusById,
  terminalLaunchLocationsById,
  attaching = false,
}: ThreadTerminalDrawerProps) {
  const view = useOwnerWindow();
  const gt = useGT();
  const messages = useMessages();
  const canOperateTerminal = useEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope);
  const terminalArea = workspaceAreaProps("terminal", 5, gt`Terminal`);
  const isPanel = mode === "panel";
  const fillsContainer = mode !== "drawer";
  const terminalOwner = mode === "panel" ? "right-panel" : "drawer";
  // As a pane, this is a layout tab: dragging one of its terminals moves it.
  const { tabId: layoutTabId, leadingEdge, trailingEdge } = useLayoutPane();
  const siblingTabs = useLayoutPaneSiblingTabs();
  const [advancedTypography] = useLocalStorage(
    TYPOGRAPHY_ADVANCED_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const drawerRef = useRef<HTMLElement | null>(null);
  const [drawerLayout, setDrawerLayout] = useState(() => readDrawerLayout(null));
  const maxDrawerHeight = resolveTerminalDrawerMaxHeight({ ...drawerLayout, composerHeight });
  const drawerHeight = clampDrawerHeight(height, maxDrawerHeight);
  // A drag only writes the drawer's style; the store hears the height once, at
  // pointerup. The custom property outranks the rendered height while it is set.
  const resizeStateRef = useRef<{
    pointerId: number;
    startY: number;
    startHeight: number;
    height: number;
    drawer: HTMLElement | null;
  } | null>(null);

  const normalizedTerminalIds = (() => {
    const normalizedIds: string[] = [];
    const seen = new Set<string>();
    for (const id of terminalIds) {
      const trimmedId = id.trim();
      if (trimmedId.length === 0 || seen.has(trimmedId)) continue;
      seen.add(trimmedId);
      normalizedIds.push(trimmedId);
    }
    return normalizedIds;
  })();
  const resolvedTerminalGroups = (() => {
    if (normalizedTerminalIds.length === 0) {
      return [];
    }
    const validTerminalIdSet = new Set(normalizedTerminalIds);
    const assignedTerminalIds = new Set<string>();
    const usedGroupIds = new Set<string>();
    const nextGroups: ThreadTerminalGroup[] = [];

    const assignUniqueGroupId = (groupId: string): string => {
      if (!usedGroupIds.has(groupId)) {
        usedGroupIds.add(groupId);
        return groupId;
      }
      let suffix = 2;
      while (usedGroupIds.has(`${groupId}-${suffix}`)) {
        suffix += 1;
      }
      const uniqueGroupId = `${groupId}-${suffix}`;
      usedGroupIds.add(uniqueGroupId);
      return uniqueGroupId;
    };

    for (const terminalGroup of terminalGroups) {
      const nextTerminalIds: string[] = [];
      const seenGroupTerminalIds = new Set<string>();
      for (const id of terminalGroup.terminalIds) {
        const terminalId = id.trim();
        if (terminalId.length === 0) continue;
        if (seenGroupTerminalIds.has(terminalId)) continue;
        seenGroupTerminalIds.add(terminalId);
        if (!validTerminalIdSet.has(terminalId)) continue;
        if (assignedTerminalIds.has(terminalId)) continue;
        nextTerminalIds.push(terminalId);
      }
      if (nextTerminalIds.length === 0) continue;

      for (const terminalId of nextTerminalIds) {
        assignedTerminalIds.add(terminalId);
      }

      const baseGroupId =
        terminalGroup.id.trim().length > 0
          ? terminalGroup.id.trim()
          : `group-${nextTerminalIds[0] ?? normalizedTerminalIds[0] ?? ""}`;
      nextGroups.push({
        id: assignUniqueGroupId(baseGroupId),
        terminalIds: nextTerminalIds,
        ...(terminalGroup.splitDirection === "vertical"
          ? { splitDirection: "vertical" as const }
          : {}),
      });
    }

    for (const terminalId of normalizedTerminalIds) {
      if (assignedTerminalIds.has(terminalId)) continue;
      nextGroups.push({
        id: assignUniqueGroupId(`group-${terminalId}`),
        terminalIds: [terminalId],
      });
    }

    const terminalOrderIndex = new Map(
      normalizedTerminalIds.map((id, index) => [id, index] as const),
    );
    nextGroups.sort((left, right) => {
      const rank = (ids: readonly string[]) =>
        Math.min(...ids.map((id) => terminalOrderIndex.get(id) ?? Number.POSITIVE_INFINITY));
      return rank(left.terminalIds) - rank(right.terminalIds);
    });

    return nextGroups;
  })();
  const groupIndexByTerminalId = (() => {
    const next = new Map<string, number>();
    for (const [index, terminalGroup] of resolvedTerminalGroups.entries()) {
      for (const terminalId of terminalGroup.terminalIds) next.set(terminalId, index);
    }
    return next;
  })();
  const terminalLabelById = (() => {
    const next = new Map<string, string>();
    for (const terminalId of normalizedTerminalIds) {
      next.set(
        terminalId,
        terminalLabelsById?.get(terminalId) ?? getTerminalLabel(terminalId, messages),
      );
    }
    return next;
  })();

  const resolvedActiveTerminalId =
    normalizedTerminalIds.length === 0
      ? ""
      : normalizedTerminalIds.includes(activeTerminalId)
        ? activeTerminalId
        : (normalizedTerminalIds[0] ?? "");

  const groupIndexById = resolvedTerminalGroups.findIndex(
    (terminalGroup) => terminalGroup.id === activeTerminalGroupId,
  );
  const resolvedActiveGroupIndex =
    groupIndexById >= 0
      ? groupIndexById
      : (groupIndexByTerminalId.get(resolvedActiveTerminalId) ?? 0);

  const visibleTerminalIds =
    resolvedTerminalGroups[resolvedActiveGroupIndex]?.terminalIds ??
    (normalizedTerminalIds.length > 0 ? [resolvedActiveTerminalId] : []);
  const splitDirection =
    resolvedTerminalGroups[resolvedActiveGroupIndex]?.splitDirection ?? "horizontal";
  const isSplitView = visibleTerminalIds.length > 1;
  const tabStripRef = useRef<HTMLDivElement>(null);
  useRevealActiveTab(tabStripRef, resolvedActiveTerminalId);
  const resolveTerminalLaunchLocation = (terminalId: string): TerminalLaunchLocation =>
    terminalLaunchLocationsById?.get(terminalId) ?? {
      cwd,
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      ...(runtimeEnv ? { runtimeEnv } : {}),
    };
  const newTerminalActionLabel = newShortcutLabel
    ? gt`New Terminal (${{ shortcut: newShortcutLabel }})`
    : gt`New Terminal`;
  const onNewTerminalAction = () => {
    if (!canOperateTerminal) return;
    onNewTerminal();
  };
  const confirmCloseTerminal = (terminalId: string) => {
    if (!canOperateTerminal) return;
    const label = terminalTabTitle(terminalId, terminalLabelById.get(terminalId));
    void confirmTerminalClose([label], view).then((confirmed) => {
      if (confirmed && readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope)) {
        onCloseTerminal(terminalId, threadRef);
      }
    });
  };

  // The terminal's own keys answer here, so they work whether or not its
  // thread's chat is open. Without operate access they keep their native meaning.
  const onShortcutKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (!canOperateTerminal || getTerminalFocusOwner(view.document) === null) return;
    const command = resolveShortcutCommand(event.nativeEvent, keybindings, {
      context: { terminalFocus: true, terminalOpen: true },
    });
    if (
      command !== "terminal.split" &&
      command !== "terminal.splitVertical" &&
      command !== "terminal.new" &&
      command !== "terminal.close"
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (command === "terminal.split") onSplitTerminal();
    else if (command === "terminal.splitVertical") onSplitTerminalVertical();
    else if (command === "terminal.new") onNewTerminalAction();
    else if (!event.repeat && !isTerminalCloseConfirmPending(view)) {
      confirmCloseTerminal(resolvedActiveTerminalId);
    }
  };

  const hasTerminal = useStableCallback(() => visibleTerminalIds.length > 0);
  const canSplitTerminal = useStableCallback(
    () => canOperateTerminal && visibleTerminalIds.length < MAX_TERMINALS_PER_GROUP,
  );
  const paneFocusedRef = useLayoutPaneFocusedRef();
  const threadKey = scopedThreadKey(threadRef);
  const splitTerminalFromPalette = useStableCallback((direction: "horizontal" | "vertical") => {
    if (direction === "vertical") onSplitTerminalVertical();
    else onSplitTerminal();
  });
  // A terminal takes focus only in the focused pane, so a terminal pane claims it first.
  const focusActiveTerminalNow = useStableCallback(() => {
    if (resolvedActiveTerminalId) focusTerminal(threadRef, resolvedActiveTerminalId);
  });
  const focusActiveTerminal = useStableCallback(() => {
    if (layoutTabId === null || paneFocusedRef.current) {
      focusActiveTerminalNow();
      return;
    }
    useLayoutStore.getState().focusTab(layoutTabId);
    window.requestAnimationFrame(focusActiveTerminalNow);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The command palette reaches this pane's split, the one its keys run, while the pane is mounted.
  useEffect(
    () =>
      registerTerminalSplitTarget({
        threadKey,
        contains: (element) => drawerRef.current?.contains(element) ?? false,
        inFocusedPane: () => visible && paneFocusedRef.current,
        visible: () => visible,
        hasTerminal,
        canSplit: canSplitTerminal,
        split: splitTerminalFromPalette,
        focusActive: focusActiveTerminal,
      }),
    [
      canSplitTerminal,
      focusActiveTerminal,
      hasTerminal,
      paneFocusedRef,
      splitTerminalFromPalette,
      threadKey,
      visible,
    ],
  );

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeStateRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight: drawerHeight,
      height: drawerHeight,
      drawer: event.currentTarget.parentElement,
    };
  };

  const handleResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const resizeState = resizeStateRef.current;
    if (!resizeState || resizeState.pointerId !== event.pointerId) return;
    event.preventDefault();
    const clampedHeight = clampDrawerHeight(
      resizeState.startHeight + (resizeState.startY - event.clientY),
      maxDrawerHeight,
    );
    if (clampedHeight === resizeState.height) {
      return;
    }
    resizeState.height = clampedHeight;
    resizeState.drawer?.style.setProperty(DRAG_HEIGHT_PROPERTY, `${clampedHeight}px`);
  };

  const handleResizePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const resizeState = resizeStateRef.current;
    if (!resizeState || resizeState.pointerId !== event.pointerId) return;
    resizeStateRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    resizeState.drawer?.style.removeProperty(DRAG_HEIGHT_PROPERTY);
    // A drag that ends where it started keeps the stored preference, which may
    // be taller than the capped height the drag started from.
    if (resizeState.height === resizeState.startHeight || resizeState.height === height) return;
    onHeightChange(resizeState.height);
  };

  const drawerLayoutRef = useRef(drawerLayout);
  const updateDrawerLayout = useEffectEvent(
    (column: HTMLElement | null, source: "window" | "column") => {
      const layout = readDrawerLayout(column);
      const previous = drawerLayoutRef.current;
      const heightBudgetChanged =
        layout.viewportHeight !== previous.viewportHeight ||
        layout.chatColumnHeight !== previous.chatColumnHeight ||
        layout.headerHeight !== previous.headerHeight;
      // The column also reports width-only changes, such as every frame of a
      // right panel drag; the surface refits itself for those.
      if (!heightBudgetChanged && source === "column") return;
      drawerLayoutRef.current = layout;
      const resizeState = resizeStateRef.current;
      if (resizeState) {
        const liveHeight = clampDrawerHeight(
          resizeState.height,
          resolveTerminalDrawerMaxHeight({ ...layout, composerHeight }),
        );
        if (liveHeight !== resizeState.height) {
          resizeState.height = liveHeight;
          resizeState.drawer?.style.setProperty(DRAG_HEIGHT_PROPERTY, `${liveHeight}px`);
        }
      }
      if (heightBudgetChanged) setDrawerLayout(layout);
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the drawer before visible paint and observes window and chat column resizes while visible
  useLayoutEffect(() => {
    if (!visible) {
      return;
    }
    // The column and window may have resized while the drawer was hidden and
    // not listening, so measure before the first visible paint.
    const column = fillsContainer ? null : chatColumnOf(drawerRef.current);
    const onWindowResize = () => updateDrawerLayout(column, "window");
    onWindowResize();
    const header = column?.querySelector<HTMLElement>("[data-chat-header]");
    const stopObserving = column
      ? observeResize(header ? [column, header] : column, () =>
          updateDrawerLayout(column, "column"),
        )
      : undefined;
    view.addEventListener("resize", onWindowResize);
    return () => {
      stopObserving?.();
      view.removeEventListener("resize", onWindowResize);
    };
  }, [fillsContainer, visible, view]);

  const resizeHandle = fillsContainer ? null : (
    <div
      className="absolute inset-x-0 top-0 z-20 h-1.5 cursor-row-resize touch-none any-pointer-coarse:h-4"
      onPointerDown={handleResizePointerDown}
      onPointerMove={handleResizePointerMove}
      onPointerUp={handleResizePointerEnd}
      onPointerCancel={handleResizePointerEnd}
      onLostPointerCapture={handleResizePointerEnd}
    />
  );
  const drawerClassName = cn(
    "relative flex min-w-0 flex-col overflow-hidden bg-background",
    fillsContainer ? "h-full flex-1" : "z-45 shrink-0 border-t border-border",
  );
  const drawerStyle = fillsContainer
    ? undefined
    : { height: `var(${DRAG_HEIGHT_PROPERTY}, ${drawerHeight}px)` };

  if (normalizedTerminalIds.length === 0) {
    return (
      <aside
        ref={drawerRef}
        {...(!isPanel && visible ? terminalArea : {})}
        data-thread-terminal-drawer
        data-terminal-owner={terminalOwner}
        className={drawerClassName}
        style={drawerStyle}
        onKeyDown={onShortcutKeyDown}
      >
        {resizeHandle}
        {attaching ? null : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 py-6 text-center text-sm text-muted-foreground">
            <p>
              <T>No terminal sessions for this thread yet.</T>
            </p>
            <Button
              size="xs"
              variant="secondary"
              onClick={onNewTerminalAction}
              disabled={!canOperateTerminal}
            >
              {newTerminalActionLabel}
            </Button>
          </div>
        )}
      </aside>
    );
  }

  const newTerminalButton = (
    <TerminalActionButton
      label={newTerminalActionLabel}
      onClick={onNewTerminalAction}
      unavailable={!canOperateTerminal}
    >
      <Plus className="size-3.5" />
    </TerminalActionButton>
  );

  return (
    <aside
      ref={drawerRef}
      {...(!isPanel && visible ? terminalArea : {})}
      data-thread-terminal-drawer
      data-terminal-owner={terminalOwner}
      className={drawerClassName}
      style={drawerStyle}
      onKeyDown={onShortcutKeyDown}
    >
      {resizeHandle}

      {isPanel ? null : (
        // The terminal pane's header (pen bKxd4): one tab per terminal, "+"
        // after the last tab.
        <div
          className={cn(
            "flex h-11 shrink-0 items-center gap-1",
            mode === "pane"
              ? cn("relative ps-1.5 pe-2 md:ps-0", COLLAPSED_SIDEBAR_INSET_EASE_CLASS)
              : "px-1.5 pt-1",
            mode === "pane" && leadingEdge && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
            mode === "pane" && trailingEdge && "wco:pr-(--workspace-native-controls-inset)",
          )}
          data-terminal-tab-strip
          // In a pane the strip is the pane's header: the shared rule centers its tabs on
          // the chrome row's line like every other pane header.
          data-pane-header={mode === "pane" ? "" : undefined}
        >
          <TerminalTabsNotch
            notch={mode === "pane"}
            newTerminalButton={
              <TerminalActionButton
                label={newTerminalActionLabel}
                onClick={onNewTerminalAction}
                unavailable={!canOperateTerminal}
                variant="bare"
              >
                <Plus />
              </TerminalActionButton>
            }
          >
            {mode === "pane"
              ? siblingTabs.before.map((tab) => <LayoutPaneTab key={tab.id} tab={tab} />)
              : null}
            <TerminalTabStrip notch={mode === "pane"} ref={tabStripRef}>
              {resolvedTerminalGroups.flatMap((terminalGroup, groupIndex) =>
                terminalGroup.terminalIds.map((terminalId) => {
                  const isActive = terminalId === resolvedActiveTerminalId;
                  // Split siblings of the active tab are on screen too.
                  const isOnScreen = isSplitView && groupIndex === resolvedActiveGroupIndex;
                  const terminalLabel = terminalLabelById.get(terminalId) ?? gt`Terminal`;
                  const status = terminalStatusById?.get(terminalId) ?? "idle";
                  const statusLabel = terminalActivityStatusLabel(status, messages);
                  const tabTitle = terminalTabTitle(terminalId, terminalLabel, messages);
                  const splitLabel =
                    terminalGroup.terminalIds.length < 2
                      ? null
                      : terminalGroup.splitDirection === "vertical"
                        ? gt({ context: "terminals split vertically" })`Stacked`
                        : gt({ context: "terminals split horizontally" })`Side by side`;
                  const tooltip = [
                    terminalLabel,
                    threadTitle,
                    terminalLaunchLocationsById?.get(terminalId)?.cwd ?? worktreePath ?? cwd,
                    statusLabel ?? gt({ context: "terminal status" })`Idle`,
                    splitLabel,
                  ]
                    .filter(Boolean)
                    .join("\n");
                  const closeTerminalLabel =
                    isActive && closeShortcutLabel
                      ? gt`Close ${{ terminal: terminalLabel }} (${{ shortcut: closeShortcutLabel }})`
                      : gt`Close ${{ terminal: terminalLabel }}`;
                  return (
                    <div
                      key={terminalId}
                      data-active-tab={isActive}
                      data-tab-key={terminalId}
                      data-terminal-tab-status={status}
                      onPointerDown={
                        mode === "pane" && layoutTabId !== null
                          ? (event) => beginLayoutTabDrag(event, layoutTabId)
                          : undefined
                      }
                      onContextMenu={
                        mode === "pane" && layoutTabId !== null
                          ? (event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              void showLayoutTabMenu(
                                layoutTabId,
                                { x: event.clientX, y: event.clientY },
                                keybindings,
                                undefined,
                                contextMenuSourceOf(event),
                              );
                            }
                          : undefined
                      }
                      onClick={(event) => {
                        if (event.target === event.currentTarget)
                          onActiveTerminalChange(terminalId);
                      }}
                      className={cn(
                        "group/tab flex h-7 shrink-0 cursor-pointer items-center gap-1.75 rounded-control px-2.5 text-label",
                        isActive
                          ? "text-strong-foreground"
                          : isOnScreen
                            ? "text-foreground hover:surface-ghost-hover"
                            : "text-muted-foreground hover:surface-ghost-hover hover:text-foreground",
                      )}
                    >
                      <>
                        {/* The terminal icon turns into the close button on hover, like the panel tabs. */}
                        <PanelTabCloseButton
                          label={closeTerminalLabel}
                          onClick={() => {
                            if (
                              mode === "pane" &&
                              layoutTabId !== null &&
                              isLayoutTabSelected(layoutTabId)
                            ) {
                              closeLayoutTabOrSelectionByUser(layoutTabId);
                              return;
                            }
                            confirmCloseTerminal(terminalId);
                          }}
                        >
                          <SquareTerminal
                            aria-hidden
                            className={cn(
                              "size-3.5 shrink-0",
                              status === "running"
                                ? "text-success-foreground"
                                : isActive && "text-foreground",
                            )}
                          />
                        </PanelTabCloseButton>
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                role="tab"
                                aria-selected={isActive}
                                aria-label={[tabTitle, threadTitle, statusLabel]
                                  .filter(Boolean)
                                  .join(", ")}
                                className="flex min-w-0 cursor-pointer items-center rounded-kbd outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-ring"
                                onClick={(event) => {
                                  if (
                                    mode === "pane" &&
                                    layoutTabId !== null &&
                                    handlePaneTabClick(event, layoutTabId, { active: isActive })
                                  ) {
                                    return;
                                  }
                                  onActiveTerminalChange(terminalId);
                                }}
                              />
                            }
                          >
                            <span className="max-w-40 truncate">{tabTitle}</span>
                          </TooltipTrigger>
                          <TooltipPopup className="whitespace-pre-line">{tooltip}</TooltipPopup>
                        </Tooltip>
                      </>
                    </div>
                  );
                }),
              )}
              {mode === "pane" ? null : newTerminalButton}
            </TerminalTabStrip>
            {mode === "pane"
              ? siblingTabs.after.map((tab) => <LayoutPaneTab key={tab.id} tab={tab} />)
              : null}
          </TerminalTabsNotch>
        </div>
      )}

      <div className="min-h-0 w-full flex-1">
        <div
          className={cn(
            "flex h-full min-h-0 bg-(--terminal-background)",
            // A pane's text starts right under its notch, 10px in (with the
            // surface's own 4px) in line with the tab icons; a panel terminal's
            // starts below its floating actions.
            mode === "pane" ? "px-1.5" : mode === "panel" ? "px-4 pt-1" : "px-4 pt-1 pb-1",
          )}
        >
          <div className="min-w-0 flex-1">
            <TerminalSplitPanes
              terminalIds={visibleTerminalIds}
              splitDirection={splitDirection}
              activeTerminalId={resolvedActiveTerminalId}
              terminalLabelById={terminalLabelById}
              resolveLaunchLocation={resolveTerminalLaunchLocation}
              onActiveTerminalChange={onActiveTerminalChange}
              onCloseTerminal={onCloseTerminal}
              advancedTypography={advancedTypography}
              threadRef={threadRef}
              threadId={threadId}
              onAddTerminalContext={onAddTerminalContext}
              visible={visible}
              keybindings={keybindings}
            />
          </div>
        </div>
      </div>
    </aside>
  );
}

function terminalActivityStatusLabel(
  status: TerminalActivityStatus,
  resolve: MessageResolver,
): string | null {
  if (status === "running") return resolve(msg("Process running"));
  if (status === "failed") return resolve(msg("Last command failed"));
  return null;
}

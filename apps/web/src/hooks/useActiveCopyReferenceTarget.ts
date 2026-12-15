import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  type IssueTrackerKind,
  ProjectId,
  type ScopedThreadRef,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { useMessages } from "gt-react";
import { useContext, useEffect, useEffectEvent } from "react";

import { configuredHostedAppUrl } from "../hostedPairing";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import {
  resolveThreadWorkspaceRepository,
  selectThreadDiffPanelSelection,
  useDiffPanelStore,
} from "../diffPanelStore";
import { isElectron } from "../env";
import { m, type MessageResolver } from "../i18n/messages";
import { resolveShortcutCommand } from "../keybindings";
import {
  copyActiveReference,
  resolveActiveReferenceCopyTarget,
  type ActiveReferenceCopyTarget,
} from "../lib/copyThreadReference";
import { isTerminalFocused } from "../lib/terminalFocus";
import {
  previewNavStatus,
  readThreadPreviewState,
  useThreadPreviewState,
} from "../previewStateStore";
import {
  ISSUES_PANEL_REF,
  PULL_REQUESTS_PANEL_REF,
  REQUIREMENTS_PANEL_REF,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useQuietThreadShell, useServerConfigs } from "../state/entities";
import { issueEnvironment } from "../state/issues";
import { useEnvironmentQuery } from "../state/query";
import { environmentServerConfigsAtom, primaryServerKeybindingsAtom } from "../state/server";
import { environmentThreadShells } from "../state/threads";
import {
  readOpenPanelPullRequestUrl,
  useOpenPanelPullRequestUrl,
} from "./useOpenPanelPullRequestUrl";

export interface UseActiveCopyReferenceTargetInput {
  /** Thread or page sentinel ref owning the right panel, or null when no right panel is rendered. */
  readonly panelRef: ScopedThreadRef | null;
  /** Fallback environment when a sentinel page panel's surface omits `environmentId`. */
  readonly fallbackEnvironmentId?: EnvironmentId | null | undefined;
  /** Known URL for an open issue surface before its detail query resolves (e.g. from the list). */
  readonly fallbackIssueUrl?: string | null | undefined;
  /** Workspace root for formatting relative/root file and folder paths. */
  readonly workspaceRoot?: string | null | undefined;
  /** Thread fallback when the right panel is closed or has no copyable surface target. */
  readonly thread: {
    readonly threadRef: ScopedThreadRef;
    readonly title: string;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly linkedPullRequestUrl?: string | null | undefined;
  } | null;
}

function isSentinelPanelEnvironmentId(environmentId: EnvironmentId): boolean {
  return (
    environmentId === PULL_REQUESTS_PANEL_REF.environmentId ||
    environmentId === ISSUES_PANEL_REF.environmentId ||
    environmentId === REQUIREMENTS_PANEL_REF.environmentId
  );
}

function resolveCopyReferencePanelEnvironmentId(
  panelRef: ScopedThreadRef | null,
  fallbackEnvironmentId: EnvironmentId | null | undefined,
): EnvironmentId | null {
  return panelRef && !isSentinelPanelEnvironmentId(panelRef.environmentId)
    ? panelRef.environmentId
    : (fallbackEnvironmentId ?? null);
}

/**
 * Synchronously reads the active `thread.copyReference` target on demand without subscribing
 * the caller to right-panel, preview, diff, or query updates.
 */
export function readActiveCopyReferenceTarget(
  input: UseActiveCopyReferenceTargetInput,
  options?: {
    readonly registry?: AtomRegistry.AtomRegistry | undefined;
    readonly resolve?: MessageResolver | undefined;
  },
): ActiveReferenceCopyTarget | null {
  const registry = options?.registry ?? appAtomRegistry;
  const resolve = options?.resolve ?? m;
  const { panelRef, fallbackEnvironmentId, fallbackIssueUrl, workspaceRoot, thread } = input;
  const activeSurface = selectActiveRightPanelSurface(
    useRightPanelStore.getState().byThreadKey,
    panelRef,
  );
  const panelEnvironmentId = resolveCopyReferencePanelEnvironmentId(
    panelRef,
    fallbackEnvironmentId,
  );

  const browserUrl = (() => {
    if (
      activeSurface?.kind !== "preview" ||
      activeSurface.resourceId === null ||
      panelRef === null
    ) {
      return null;
    }
    const previewState = readThreadPreviewState(panelRef);
    const snapshot = previewState.sessions[activeSurface.resourceId] ?? null;
    const desktopOverlay = previewState.desktopByTabId[activeSurface.resourceId] ?? null;
    const navStatus = previewNavStatus(snapshot, desktopOverlay);
    return navStatus._tag === "Idle" ? null : navStatus.url;
  })();

  const pullRequestUrl =
    activeSurface?.kind === "pull-request"
      ? readOpenPanelPullRequestUrl(panelRef, registry)
      : undefined;

  const diffState = useDiffPanelStore.getState();
  const diffRepository =
    activeSurface?.kind === "diff" && panelRef
      ? resolveThreadWorkspaceRepository(
          registry.get(environmentThreadShells.threadShellAtom(panelRef))?.workspace,
          diffState.selectedRepositoryByThreadKey[scopedThreadKey(panelRef)],
        )
      : undefined;
  const diffSelection =
    activeSurface?.kind === "diff" && panelRef
      ? selectThreadDiffPanelSelection(diffState, panelRef, diffRepository?.id)
      : null;
  const copyWorkspaceRoot =
    activeSurface?.kind === "diff" && diffRepository?.checkoutRoot
      ? diffRepository.checkoutRoot
      : workspaceRoot;

  const sideThreadTitle =
    activeSurface?.kind === "thread" && panelEnvironmentId !== null
      ? (registry.get(
          environmentThreadShells.threadShellAtom(
            scopeThreadRef(panelEnvironmentId, activeSurface.threadId),
          ),
        )?.title ?? null)
      : null;

  const openPanelIssueUrl = (() => {
    if (activeSurface?.kind !== "issue") return undefined;
    const issueEnvironmentId = activeSurface.environmentId
      ? EnvironmentId.make(activeSurface.environmentId)
      : panelEnvironmentId;
    const issuesSupported =
      issueEnvironmentId !== null &&
      registry.get(environmentServerConfigsAtom).get(issueEnvironmentId)?.environment.capabilities
        .issues === true;
    const issueDetail =
      issueEnvironmentId !== null && issuesSupported
        ? AsyncResult.getOrElse(
            registry.get(
              issueEnvironment.detail({
                environmentId: issueEnvironmentId,
                input: {
                  projectId: ProjectId.make(activeSurface.projectId),
                  tracker: activeSurface.tracker as IssueTrackerKind,
                  ...(activeSurface.host ? { host: activeSurface.host } : {}),
                  scope: activeSurface.scope,
                  key: activeSurface.key,
                },
              }),
            ),
            () => null,
          )
        : null;
    return issueDetail?.url ?? activeSurface.url ?? fallbackIssueUrl ?? null;
  })();

  return resolveActiveReferenceCopyTarget(
    {
      activeSurface,
      browserUrl,
      pullRequestUrl,
      issueUrl: openPanelIssueUrl,
      workspaceRoot: copyWorkspaceRoot,
      diffSelection,
      sideThreadTitle,
      panelEnvironmentId,
      thread,
      hostedAppUrl: configuredHostedAppUrl(),
    },
    resolve,
  );
}

/**
 * Returns an imperative reader for shortcut handlers so views like `ChatView` do not subscribe
 * to right-panel, preview, diff, or query updates just to handle `Cmd+Shift+C`.
 */
export function useActiveCopyReferenceReader(
  input: UseActiveCopyReferenceTargetInput,
): () => ActiveReferenceCopyTarget | null {
  const registry = useContext(RegistryContext);
  const messages = useMessages();
  return () => readActiveCopyReferenceTarget(input, { registry, resolve: messages });
}

function getCopyReferenceShortcutContext() {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

export interface UsePanelCopyReferenceShortcutInput extends Omit<
  UseActiveCopyReferenceTargetInput,
  "thread"
> {
  readonly thread?: UseActiveCopyReferenceTargetInput["thread"];
  readonly enabled?: boolean;
}

/**
 * Handles `thread.copyReference` (Cmd/Ctrl+Shift+C) on pages whose right panel is not hosted by
 * `ChatView`. Callers must keep one caller enabled per document: the standalone issues view owns
 * the shortcut while it is mounted, and the requirements/bot shells yield to it on that tab.
 */
export function usePanelCopyReferenceShortcut(input: UsePanelCopyReferenceShortcutInput): void {
  const { enabled = true, ...targetInput } = input;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const readActiveCopyTarget = useActiveCopyReferenceReader({
    ...targetInput,
    thread: targetInput.thread ?? null,
  });
  const copyReferenceFromShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (!enabled) return;
    if (event.defaultPrevented || event.isComposing || isCommandPaletteOpen()) return;
    const command = resolveShortcutCommand(event, keybindings, {
      context: getCopyReferenceShortcutContext(),
    });
    if (command !== "thread.copyReference") return;
    const target = readActiveCopyTarget();
    if (target === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) void copyActiveReference(target, { notifySuccess: true });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the copy-reference shortcut on standalone panel pages
  useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (event: KeyboardEvent) => copyReferenceFromShortcut(event);
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [enabled]);
}

/**
 * Reactively resolves the active `thread.copyReference` target for UI surfaces that display
 * the active target label (such as the Command Palette).
 */
export function useActiveCopyReferenceTarget(
  input: UseActiveCopyReferenceTargetInput,
): ActiveReferenceCopyTarget | null {
  const messages = useMessages();
  const { panelRef, fallbackEnvironmentId, fallbackIssueUrl, workspaceRoot, thread } = input;
  const activeSurface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, panelRef),
  );
  const previewState = useThreadPreviewState(activeSurface?.kind === "preview" ? panelRef : null);
  const openPanelPullRequestUrl = useOpenPanelPullRequestUrl(
    activeSurface?.kind === "pull-request" ? panelRef : null,
  );
  const selectedRepositoryId = useDiffPanelStore((state) =>
    panelRef ? state.selectedRepositoryByThreadKey[scopedThreadKey(panelRef)] : undefined,
  );
  const diffThreadShell = useQuietThreadShell(activeSurface?.kind === "diff" ? panelRef : null);
  const diffRepository =
    activeSurface?.kind === "diff" && panelRef
      ? resolveThreadWorkspaceRepository(diffThreadShell?.workspace, selectedRepositoryId)
      : undefined;
  const diffSelection = useDiffPanelStore((state) =>
    activeSurface?.kind === "diff" && panelRef
      ? selectThreadDiffPanelSelection(state, panelRef, diffRepository?.id)
      : null,
  );
  const copyWorkspaceRoot =
    activeSurface?.kind === "diff" && diffRepository?.checkoutRoot
      ? diffRepository.checkoutRoot
      : workspaceRoot;
  const panelEnvironmentId = resolveCopyReferencePanelEnvironmentId(
    panelRef,
    fallbackEnvironmentId,
  );
  const sideThreadRef =
    activeSurface?.kind === "thread" && panelEnvironmentId !== null
      ? scopeThreadRef(panelEnvironmentId, activeSurface.threadId)
      : null;
  const sideThreadShell = useQuietThreadShell(sideThreadRef);

  const issueEnvironmentId =
    activeSurface?.kind === "issue"
      ? activeSurface.environmentId
        ? EnvironmentId.make(activeSurface.environmentId)
        : panelEnvironmentId
      : null;
  const serverConfigs = useServerConfigs();
  const issuesSupported =
    issueEnvironmentId !== null &&
    serverConfigs.get(issueEnvironmentId)?.environment.capabilities.issues === true;
  const issueDetail = useEnvironmentQuery(
    activeSurface?.kind === "issue" && issueEnvironmentId !== null && issuesSupported
      ? issueEnvironment.detail({
          environmentId: issueEnvironmentId,
          input: {
            projectId: ProjectId.make(activeSurface.projectId),
            tracker: activeSurface.tracker as IssueTrackerKind,
            ...(activeSurface.host ? { host: activeSurface.host } : {}),
            scope: activeSurface.scope,
            key: activeSurface.key,
          },
        })
      : null,
  ).data;

  const browserUrl = (() => {
    if (activeSurface?.kind !== "preview" || activeSurface.resourceId === null) return null;
    const snapshot = previewState.sessions[activeSurface.resourceId] ?? null;
    const desktopOverlay = previewState.desktopByTabId[activeSurface.resourceId] ?? null;
    const navStatus = previewNavStatus(snapshot, desktopOverlay);
    return navStatus._tag === "Idle" ? null : navStatus.url;
  })();

  const openPanelIssueUrl =
    activeSurface?.kind === "issue"
      ? (issueDetail?.url ?? activeSurface.url ?? fallbackIssueUrl ?? null)
      : undefined;

  return resolveActiveReferenceCopyTarget(
    {
      activeSurface,
      browserUrl,
      pullRequestUrl: openPanelPullRequestUrl,
      issueUrl: openPanelIssueUrl,
      workspaceRoot: copyWorkspaceRoot,
      diffSelection,
      sideThreadTitle: sideThreadShell?.title ?? null,
      panelEnvironmentId,
      thread,
      hostedAppUrl: configuredHostedAppUrl(),
    },
    messages,
  );
}

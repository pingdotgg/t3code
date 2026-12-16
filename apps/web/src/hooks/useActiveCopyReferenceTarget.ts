import { useAtomValue } from "@effect/atom-react";
import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  type IssueTrackerKind,
  ProjectId,
  type ScopedThreadRef,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { type M, mSource, useMessages } from "gt-react";
import { useContext } from "react";

import { configuredHostedAppUrl } from "../hostedPairing";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "../diffPanelStore";
import type { MessageResolver } from "../i18n/messages";
import {
  resolveActiveReferenceCopyTarget,
  type ActiveReferenceCopyTarget,
} from "../lib/copyThreadReference";
import {
  previewNavStatus,
  readThreadPreviewState,
  useThreadPreviewState,
} from "../previewStateStore";
import {
  ISSUES_PANEL_REF,
  PULL_REQUESTS_PANEL_REF,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useQuietThreadShellSelector } from "../state/entities";
import { issueEnvironment } from "../state/issues";
import { environmentPresentations } from "../state/presentation";
import { useEnvironmentQuery } from "../state/query";
import { environmentServerConfigsAtom } from "../state/server";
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

const EMPTY_ISSUES_SUPPORTED_ATOM = Atom.make(false).pipe(
  Atom.withLabel("active-copy-reference:issues-supported:empty"),
);

const environmentSupportsIssuesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .issues === true,
  ).pipe(Atom.withLabel(`active-copy-reference:issues-supported:${environmentId}`)),
);

function isSentinelPanelEnvironmentId(environmentId: EnvironmentId): boolean {
  return (
    environmentId === PULL_REQUESTS_PANEL_REF.environmentId ||
    environmentId === ISSUES_PANEL_REF.environmentId
  );
}

/**
 * Synchronously reads the active `thread.copyReference` target on demand without subscribing
 * the caller to right-panel, preview, diff, or query updates.
 */
function readActiveCopyReferenceTarget(
  input: UseActiveCopyReferenceTargetInput,
  options?: {
    readonly registry?: AtomRegistry.AtomRegistry | undefined;
    readonly resolve?: MessageResolver | undefined;
  },
  m: M = mSource,
): ActiveReferenceCopyTarget | null {
  const registry = options?.registry ?? appAtomRegistry;
  const resolve = options?.resolve ?? m;
  const { panelRef, fallbackEnvironmentId, fallbackIssueUrl, workspaceRoot, thread } = input;
  const activeSurface = selectActiveRightPanelSurface(
    useRightPanelStore.getState().byThreadKey,
    panelRef,
  );
  const panelEnvironmentId =
    panelRef && !isSentinelPanelEnvironmentId(panelRef.environmentId)
      ? panelRef.environmentId
      : (fallbackEnvironmentId ?? null);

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

  const diffSelection =
    activeSurface?.kind === "diff" && panelRef
      ? selectThreadDiffPanelSelection(useDiffPanelStore.getState(), panelRef)
      : null;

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
      workspaceRoot,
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
  return () => readActiveCopyReferenceTarget(input, { registry, resolve: messages }, messages);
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
  const diffSelection = useDiffPanelStore((state) =>
    activeSurface?.kind === "diff" && panelRef
      ? selectThreadDiffPanelSelection(state, panelRef)
      : null,
  );
  const panelEnvironmentId =
    panelRef && !isSentinelPanelEnvironmentId(panelRef.environmentId)
      ? panelRef.environmentId
      : (fallbackEnvironmentId ?? null);
  const sideThreadRef =
    activeSurface?.kind === "thread" && panelEnvironmentId !== null
      ? scopeThreadRef(panelEnvironmentId, activeSurface.threadId)
      : null;
  const sideThreadTitle = useQuietThreadShellSelector(
    sideThreadRef,
    (shell) => shell?.title ?? null,
  );

  const issueEnvironmentId =
    activeSurface?.kind === "issue"
      ? activeSurface.environmentId
        ? EnvironmentId.make(activeSurface.environmentId)
        : panelEnvironmentId
      : null;
  const issuesSupported = useAtomValue(
    issueEnvironmentId === null
      ? EMPTY_ISSUES_SUPPORTED_ATOM
      : environmentSupportsIssuesAtom(issueEnvironmentId),
  );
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
      workspaceRoot,
      diffSelection,
      sideThreadTitle,
      panelEnvironmentId,
      thread,
      hostedAppUrl: configuredHostedAppUrl(),
    },
    messages,
  );
}

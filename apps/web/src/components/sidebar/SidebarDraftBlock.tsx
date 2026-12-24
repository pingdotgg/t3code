import { discardComposerDraft } from "../../lib/discardComposerDraft";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { LogInIcon, SquarePenIcon, XIcon } from "lucide-react";
import {
  memo,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useShallow } from "zustand/react/shallow";
import { terminalContextDisplayLabels } from "~/lib/terminalContext";
import { cn } from "~/lib/utils";
import { useClientSettings } from "~/hooks/useSettings";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import { markdownProseDirection, textDirection } from "~/textDirection";
import { useTerminalLabelsByThreadKey } from "~/state/terminalSessions";
import { resolveSidebarRowAccessibility, setFileDragActive } from "../Sidebar.logic";
import { usePendingKeyOwners } from "../chat/pendingKeys";
import { makeWorkspaceFileDropHandlers } from "../chat/workspaceFileDrop";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { resolveDraftSandboxIndicator, type SandboxSleepState } from "../../state/sandbox.logic";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  type ComposerThreadDraftState,
  type DraftSessionState,
} from "../../composerDraftStore";
import {
  draftPenClassName,
  draftSurfaceClassName,
  JUMP_HINT_SLOT_CLASS_NAME,
  JumpHintBadge,
  SandboxBadgeGlyph,
  sandboxBadgeClassName,
  sidebarCardHeightRem,
} from "./SidebarThreadRow";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { usePendingChatProviderSignIns } from "../chat/providerSignInStore";
import {
  isSandboxDispatchActive,
  isSandboxDispatchBusy,
  useActiveSandboxDispatches,
} from "../chat/sandboxDispatchStore";
import { resolveSidebarRowLines, type SidebarRowLayout } from "./sidebarRowLayout";

const draftAwaitingSignInSurfaceClassName =
  "bg-info/6 hover:bg-info/10 ring-1 ring-inset ring-info/25";
const draftSignInIconClassName = "size-3 shrink-0 text-info-foreground";

/**
 * As tall as a thread card with something for every item on the layout, but never shorter than the
 * draft's own two lines (header and preview).
 */
function draftCardHeightRem(layout: SidebarRowLayout): number {
  const titleLine =
    (["top", "middle", "bottom"] as const).find((line) =>
      layout[line].some((token) => token.id === "title"),
    ) ?? "middle";
  const lines = resolveSidebarRowLines({
    lines: layout,
    titleLine,
    keepLines: layout.keepLines,
    hasContent: () => true,
  });
  const titleWraps = (["top", "middle", "bottom"] as const).some((line) =>
    layout[line].some((token) => token.id === "title" && token.form === "wrap"),
  );
  const threadCardHeight = sidebarCardHeightRem({
    middleFolds: lines.middle === null,
    bottomFolds: lines.bottom === null,
    titleLine,
    reservesWrappedTitle: titleWraps && (titleLine === "top" || layout.keepLines.length > 0),
  });
  return Math.max(threadCardHeight, 60 / 16);
}

const EMPTY_COMPOSER_PARTS = {
  prompt: "",
  images: [],
  persistedAttachments: [],
  files: [],
  terminalContexts: [],
  previewAnnotations: [],
  reviewComments: [],
} as const;

const EMPTY_ENVIRONMENT_IDS: ReadonlyArray<EnvironmentId> = [];
const EMPTY_WANTED_THREAD_KEYS: ReadonlySet<string> = new Set();
const EMPTY_PROJECTS: ReadonlyArray<EnvironmentProject> = [];

/** Terminal labels for draft threads; an unsent draft stays listed while it has a terminal. */
export function useDraftTerminalLabels(): ReadonlyMap<string, string> {
  const draftRefsKey = useComposerDraftStore((store) => {
    const refs: Array<[EnvironmentId, ThreadId]> = [];
    for (const session of Object.values(store.draftThreadsByThreadKey)) {
      if (session.promotedTo == null) refs.push([session.environmentId, session.threadId]);
    }
    if (refs.length === 0) return "";
    refs.sort((left, right) =>
      left[0] === right[0] ? left[1].localeCompare(right[1]) : left[0].localeCompare(right[0]),
    );
    return JSON.stringify(refs);
  });
  const { environmentIds, wantedThreadKeys } = (() => {
    if (draftRefsKey === "") {
      return {
        environmentIds: EMPTY_ENVIRONMENT_IDS,
        wantedThreadKeys: EMPTY_WANTED_THREAD_KEYS,
      };
    }
    const refs = JSON.parse(draftRefsKey) as Array<[EnvironmentId, ThreadId]>;
    const envIds = new Set<EnvironmentId>();
    const threadKeys = new Set<string>();
    for (const [environmentId, threadId] of refs) {
      envIds.add(environmentId);
      threadKeys.add(`${environmentId}:${threadId}`);
    }
    return {
      environmentIds: [...envIds],
      wantedThreadKeys: threadKeys,
    };
  })();
  return useTerminalLabelsByThreadKey(environmentIds, wantedThreadKeys);
}

export function draftTerminalLabel(
  session: DraftSessionState,
  terminalLabels: ReadonlyMap<string, string>,
): string | null {
  return terminalLabels.get(`${session.environmentId}:${session.threadId}`) ?? null;
}

const SidebarDraftRow = memo(function SidebarDraftRow(props: {
  draftId: DraftId;
  composer: ComposerThreadDraftState | null;
  fallbackLabel: string | null;
  project: ProjectFaviconProject | null;
  projectIconFallbacks: ReadonlyArray<ProjectFaviconProject>;
  projectDisplayName: string | null;
  dispatchPreview?: string | null | undefined;
  awaitingSignIn?: boolean | undefined;
  awaitingSignInProvider?: string | null | undefined;
  awaitingSignInSandbox?: string | null | undefined;
  sandboxIndicator?:
    | {
        readonly isSandbox: boolean;
        readonly label: string | null;
        readonly sleepState?: SandboxSleepState | null | undefined;
      }
    | undefined;
  isActive: boolean;
  jumpLabel: string | null;
  cardHeight: string;
  onNavigate: (draftId: DraftId) => void;
  onDiscard: (draftId: DraftId) => void;
  onContextMenu: (
    draftId: DraftId,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onFileDrop: (draftId: DraftId, files: File[]) => void;
}) {
  const { draftId, onContextMenu, onDiscard, onFileDrop, onNavigate } = props;
  const composer = props.composer ?? EMPTY_COMPOSER_PARTS;
  const gt = useGT();
  const sandboxNameScript = useClientSettings((settings) => settings.sandboxNameScript);
  const resolve = useMessages();
  const terminalLabels = terminalContextDisplayLabels(composer.terminalContexts, resolve);
  const promptPreview =
    assistantCitationsToPlainText(
      composerFileLinksToPlainText(
        replaceComposerContextReferences(
          composer.prompt,
          (occurrence) =>
            (occurrence.kind === "terminal"
              ? terminalLabels.get(occurrence.contextId)
              : undefined) ?? occurrence.label,
        ),
      ),
    )
      .trim()
      .split("\n", 1)[0] ?? "";
  // images mirrors persistedAttachments once rehydration finishes; before
  // that only the persisted list is populated, hence max not sum.
  const attachmentCount =
    Math.max(composer.images.length, composer.persistedAttachments.length) +
    composer.files.length +
    composer.terminalContexts.length +
    composer.previewAnnotations.length +
    composer.reviewComments.length;
  const preview =
    promptPreview.length > 0
      ? promptPreview
      : attachmentCount === 0 && props.dispatchPreview
        ? props.dispatchPreview
        : attachmentCount === 0 && props.fallbackLabel !== null
          ? props.fallbackLabel
          : gt`${plural(
              { count: attachmentCount },
              {
                one: part`${{ count: attachmentCount }} attachment`,
                other: part`${{ count: attachmentCount }} attachments`,
              },
            )}`;
  const awaitingSignInProvider = props.awaitingSignInProvider?.trim() || null;
  const awaitingSignInSandbox = props.awaitingSignInSandbox?.trim() || null;
  const awaitingSignInStatusLabel = props.awaitingSignIn
    ? awaitingSignInProvider
      ? gt`Waiting for ${{ provider: awaitingSignInProvider }} sign-in`
      : gt`Waiting for sign-in`
    : null;
  const awaitingSignInTooltipLabel = props.awaitingSignIn
    ? awaitingSignInSandbox
      ? awaitingSignInProvider
        ? gt`Waiting for ${{ provider: awaitingSignInProvider }} sign-in in ${{ sandbox: awaitingSignInSandbox }}`
        : gt`Waiting for sign-in in ${{ sandbox: awaitingSignInSandbox }}`
      : awaitingSignInStatusLabel
    : null;
  const accessibility = resolveSidebarRowAccessibility({
    title: preview,
    statusLabel: awaitingSignInStatusLabel ?? gt`Unsent draft`,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });
  const handleActivate = () => onNavigate(draftId);
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    // Keys targeting the nested discard button belong to the button:
    // preventDefault here would swallow Space's synthesized click and
    // navigate instead of discarding.
    if ((event.target as HTMLElement).closest("button")) return;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      onContextMenu(draftId, { x: rect.left, y: rect.bottom }, "keyboard");
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onNavigate(draftId);
    }
  };
  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    onContextMenu(draftId, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const fileDropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive: (active) => setFileDragActive(setIsFileDragOver, active),
    addFiles: (files) => onFileDrop(draftId, files),
    addFolders: () => {},
  });
  const handleDiscard = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onDiscard(draftId);
  };
  const sandboxDisplayName = props.sandboxIndicator?.label
    ? displaySandboxName(props.sandboxIndicator.label, sandboxNameScript)
    : null;
  const draftSandboxTooltipLabel = props.sandboxIndicator?.isSandbox
    ? props.sandboxIndicator.sleepState === "asleep"
      ? sandboxDisplayName
        ? gt`Sandbox · ${{ sandbox: sandboxDisplayName }} · Asleep`
        : gt`Sandbox · Asleep`
      : props.sandboxIndicator.sleepState === "waking"
        ? sandboxDisplayName
          ? gt`Sandbox · ${{ sandbox: sandboxDisplayName }} · Waking…`
          : gt`Sandbox · Waking…`
        : props.sandboxIndicator.sleepState === "deleted"
          ? sandboxDisplayName
            ? gt`Sandbox · ${{ sandbox: sandboxDisplayName }} · Deleted`
            : gt`Sandbox · Deleted`
          : sandboxDisplayName
            ? gt`Sandbox · ${{ sandbox: sandboxDisplayName }}`
            : gt`Sandbox`
    : null;
  return (
    <li className="list-none py-0.5">
      <div
        role="button"
        tabIndex={0}
        data-sidebar-row={`draft:${draftId}`}
        aria-label={accessibility.label}
        aria-current={accessibility.current}
        data-testid="sidebar-draft-row"
        data-draft-status={props.awaitingSignIn ? "awaiting-sign-in" : undefined}
        className={cn(
          "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive
            ? props.awaitingSignIn
              ? "bg-sidebar-row-active ring-1 ring-inset ring-info/30 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
              : "bg-sidebar-row-active forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
            : props.awaitingSignIn
              ? draftAwaitingSignInSurfaceClassName
              : draftSurfaceClassName,
          isFileDragOver && "ring-1 ring-inset ring-primary/70",
        )}
        {...fileDropHandlers}
        onClick={handleActivate}
        onContextMenu={handleContextMenu}
        onKeyDown={handleKeyDown}
      >
        <div
          className="relative z-10 h-(--sidebar-card-height) px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)"
          style={{ "--sidebar-card-height": props.cardHeight } as CSSProperties}
        >
          <div className="flex h-5 min-w-0 items-center gap-1.5">
            {props.awaitingSignIn ? (
              <LogInIcon aria-hidden className={draftSignInIconClassName} />
            ) : (
              <SquarePenIcon aria-hidden className={draftPenClassName} />
            )}
            {props.project ? (
              <ProjectFavicon
                project={props.project}
                fallbackProjects={props.projectIconFallbacks}
                className="size-4 shrink-0"
              />
            ) : null}
            <span
              className="min-w-0 flex-1 truncate text-xs font-medium text-secondary-label"
              dir={props.projectDisplayName ? textDirection(props.projectDisplayName) : undefined}
            >
              {props.projectDisplayName}
            </span>
            {props.sandboxIndicator?.isSandbox && draftSandboxTooltipLabel ? (
              <SharedTooltipTrigger
                render={
                  <span
                    role="img"
                    aria-label={draftSandboxTooltipLabel}
                    data-testid="sidebar-sandbox-badge"
                    data-sandbox-status={props.sandboxIndicator.sleepState ?? undefined}
                    className={sandboxBadgeClassName(props.sandboxIndicator.sleepState)}
                  />
                }
                side="top"
                label={draftSandboxTooltipLabel}
              >
                <SandboxBadgeGlyph sleepState={props.sandboxIndicator.sleepState} />
              </SharedTooltipTrigger>
            ) : null}
            <span
              className={cn(
                "ml-auto flex h-5 shrink-0 items-center justify-end",
                !props.awaitingSignIn && "min-w-5",
                props.jumpLabel && JUMP_HINT_SLOT_CLASS_NAME,
              )}
            >
              <span className="relative flex items-center gap-1">
                {props.awaitingSignIn && awaitingSignInTooltipLabel ? (
                  <SharedTooltipTrigger
                    render={
                      <span
                        role="status"
                        aria-label={awaitingSignInTooltipLabel}
                        data-testid="sidebar-draft-sign-in-badge"
                        className="inline-flex shrink-0 items-center"
                      />
                    }
                    side="top"
                    label={awaitingSignInTooltipLabel}
                  >
                    <Badge size="sm" variant="info">
                      <T>Sign in</T>
                    </Badge>
                  </SharedTooltipTrigger>
                ) : null}
                <span
                  className={cn(
                    "flex items-center",
                    props.awaitingSignIn &&
                      "pointer-events-none absolute inset-y-0 right-0 opacity-0 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:static group-hover/sidebar-row:opacity-100",
                  )}
                >
                  <SharedTooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label={gt`Discard draft`}
                        onClick={handleDiscard}
                        className="pointer-events-none inline-flex cursor-pointer items-center rounded-md bg-transparent px-1 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100"
                      >
                        <XIcon className="size-3" />
                      </button>
                    }
                    label={
                      <>
                        <T>Discard draft</T>
                      </>
                    }
                  />
                </span>
              </span>
              {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
            </span>
          </div>
          <div
            className="mt-0.5 truncate text-start text-sm font-medium text-foreground/90"
            dir={markdownProseDirection(preview)}
          >
            {preview}
          </div>
        </div>
      </div>
    </li>
  );
});

function listedDraftComposer(draftId: string | null): ComposerThreadDraftState | null {
  if (draftId === null) return null;
  const store = useComposerDraftStore.getState();
  const session = store.draftThreadsByThreadKey[draftId];
  const composer = store.draftsByThreadKey[draftId];
  return session && session.promotedTo == null && composer && composerDraftHasUserContent(composer)
    ? composer
    : null;
}

/**
 * Unsent drafts listed above the threads, newest first. The open draft keeps the
 * row it had on arrival (frozen content), so its row and jump number stay put.
 */
export function useSidebarDrafts(
  scopedProjectKeys: ReadonlySet<string> | null,
  routeDraftId: string | null,
  terminalLabels: ReadonlyMap<string, string>,
  excludedEnvironmentIds?: ReadonlySet<string>,
): { draftIds: readonly DraftId[]; routeDraftComposer: ComposerThreadDraftState | null } {
  const [frozenRoute, setFrozenRoute] = useState<{
    routeDraftId: string | null;
    composer: ComposerThreadDraftState | null;
  }>({ routeDraftId: null, composer: null });
  if (frozenRoute.routeDraftId !== routeDraftId) {
    setFrozenRoute({ routeDraftId, composer: listedDraftComposer(routeDraftId) });
  }
  const routeDraftComposer =
    frozenRoute.routeDraftId === routeDraftId ? frozenRoute.composer : null;
  const activeDispatches = useActiveSandboxDispatches();
  const pendingSignIns = usePendingChatProviderSignIns();
  const pendingOwners = usePendingKeyOwners();
  const draftIds = useComposerDraftStore(
    useShallow((store) => {
      const listed: [string, DraftSessionState][] = [];
      for (const [draftKey, session] of Object.entries(store.draftThreadsByThreadKey)) {
        if (session.promotedTo != null || excludedEnvironmentIds?.has(session.environmentId))
          continue;
        if (
          scopedProjectKeys !== null &&
          !scopedProjectKeys.has(`${session.environmentId}:${session.projectId}`)
        ) {
          continue;
        }
        const hasActiveDispatch = isSandboxDispatchActive(activeDispatches.get(draftKey));
        const hasPendingSignIn = pendingSignIns.get(draftKey)?.queuedPrompt === true;
        // Composer edits stay frozen while open; terminals and pending keys come and go live.
        const isListed =
          hasActiveDispatch ||
          hasPendingSignIn ||
          pendingOwners.has(draftKey) ||
          draftTerminalLabel(session, terminalLabels) !== null ||
          (draftKey === routeDraftId
            ? routeDraftComposer !== null
            : composerDraftHasUserContent(store.draftsByThreadKey[draftKey]));
        if (isListed) listed.push([draftKey, session]);
      }
      listed.sort(([, left], [, right]) => right.createdAt.localeCompare(left.createdAt));
      return listed.map(([draftKey]) => DraftId.make(draftKey));
    }),
  );
  return { draftIds, routeDraftComposer };
}

export const SidebarDraftBlock = memo(function SidebarDraftBlock(props: {
  draftIds: readonly DraftId[];
  routeDraftComposer: ComposerThreadDraftState | null;
  terminalLabels: ReadonlyMap<string, string>;
  jumpLabelByDraftId: ReadonlyMap<DraftId, string> | null;
  projectByKey: ReadonlyMap<string, EnvironmentProject>;
  projectIconFallbacksByKey?: ReadonlyMap<string, ReadonlyArray<EnvironmentProject>>;
  projectDisplayNameByKey: ReadonlyMap<string, string>;
  sandboxEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
  sandboxSleepStateByEnvironmentId?: ReadonlyMap<EnvironmentId, SandboxSleepState> | undefined;
  sandboxSleepStateBySandboxName?: ReadonlyMap<string, SandboxSleepState> | undefined;
  environmentLabelById?: ReadonlyMap<EnvironmentId, string> | undefined;
  routeDraftId: string | null;
  layout: SidebarRowLayout;
  onNavigateToDraft: (draftId: DraftId) => void;
  onDraftContextMenu: (
    draftId: DraftId,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onFileDropDraft: (draftId: DraftId, files: File[]) => void;
}) {
  const activeDispatches = useActiveSandboxDispatches();
  const pendingSignIns = usePendingChatProviderSignIns();
  const pendingOwners = usePendingKeyOwners();
  const gt = useGT();
  const draftThreadsByThreadKey = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const draftsByThreadKey = useComposerDraftStore(
    useShallow((store) =>
      Object.fromEntries(
        // The open draft shows its frozen composer, so its keystrokes need no render here.
        props.draftIds.flatMap((draftId) =>
          draftId === props.routeDraftId && props.routeDraftComposer !== null
            ? []
            : [[draftId, store.draftsByThreadKey[draftId]] as const],
        ),
      ),
    ),
  );
  const drafts = props.draftIds.flatMap((draftId) => {
    const session = draftThreadsByThreadKey[draftId];
    const composer =
      (draftId === props.routeDraftId ? props.routeDraftComposer : null) ??
      draftsByThreadKey[draftId] ??
      null;
    return session ? [{ draftId, session, composer }] : [];
  });
  if (drafts.length === 0) {
    return null;
  }
  const cardHeight = `${draftCardHeightRem(props.layout)}rem`;
  return (
    <>
      {drafts.map(({ composer, draftId, session }) => {
        const projectKey = `${session.environmentId}:${session.projectId}`;
        const environmentLabel = props.environmentLabelById?.get(session.environmentId) ?? null;
        const baseSandboxIndicator = resolveDraftSandboxIndicator({
          sandboxTarget: session.sandboxTarget,
          isSandboxEnvironment: props.sandboxEnvironmentIds?.has(session.environmentId) ?? false,
          environmentLabel,
          environmentId: session.environmentId,
          sleepStateByEnvironmentId: props.sandboxSleepStateByEnvironmentId,
          sleepStateBySandboxName: props.sandboxSleepStateBySandboxName,
        });
        const activeDispatch = activeDispatches.get(draftId) ?? null;
        const pendingSignIn = pendingSignIns.get(draftId) ?? null;
        const isDispatchWaitingAuth = activeDispatch?.phase === "waiting_auth";
        const isDispatchInProgress =
          activeDispatch !== null &&
          isSandboxDispatchBusy(activeDispatch.phase) &&
          !isDispatchWaitingAuth;
        const awaitingSignIn = isDispatchWaitingAuth || pendingSignIn?.queuedPrompt === true;
        const awaitingSignInProvider = isDispatchWaitingAuth
          ? (activeDispatch.authRequest?.providerName ?? null)
          : pendingSignIn?.queuedPrompt === true
            ? pendingSignIn.providerName
            : null;
        const awaitingSignInSandbox = isDispatchWaitingAuth
          ? (activeDispatch.sandboxName ??
            activeDispatch.authRequest?.environmentLabel ??
            baseSandboxIndicator.label)
          : pendingSignIn?.queuedPrompt === true && baseSandboxIndicator.isSandbox
            ? baseSandboxIndicator.label
            : null;
        const sandboxIndicator = isDispatchInProgress
          ? {
              isSandbox: true,
              label: activeDispatch.sandboxName ?? baseSandboxIndicator.label,
              sleepState: "waking" as const,
            }
          : isDispatchWaitingAuth
            ? {
                isSandbox: true,
                label: activeDispatch.sandboxName ?? baseSandboxIndicator.label,
                sleepState: null,
              }
            : baseSandboxIndicator;
        const dispatchPreview =
          activeDispatch && activeDispatch.phase !== "idle"
            ? (activeDispatch.queuedPromptPreview ?? (activeDispatch.stageLabel || null))
            : null;
        return (
          <SidebarDraftRow
            key={draftId}
            draftId={draftId}
            composer={composer}
            fallbackLabel={
              draftTerminalLabel(session, props.terminalLabels) ??
              (pendingOwners.has(draftId) ? gt`API key` : null)
            }
            project={props.projectByKey.get(projectKey) ?? null}
            projectIconFallbacks={
              props.projectIconFallbacksByKey?.get(projectKey) ?? EMPTY_PROJECTS
            }
            projectDisplayName={props.projectDisplayNameByKey.get(projectKey) ?? null}
            dispatchPreview={dispatchPreview}
            awaitingSignIn={awaitingSignIn}
            awaitingSignInProvider={awaitingSignInProvider}
            awaitingSignInSandbox={awaitingSignInSandbox}
            sandboxIndicator={sandboxIndicator}
            isActive={draftId === props.routeDraftId}
            jumpLabel={props.jumpLabelByDraftId?.get(draftId) ?? null}
            cardHeight={cardHeight}
            onNavigate={props.onNavigateToDraft}
            onDiscard={discardComposerDraft}
            onContextMenu={props.onDraftContextMenu}
            onFileDrop={props.onFileDropDraft}
          />
        );
      })}
      <li
        aria-hidden
        data-testid="sidebar-draft-divider"
        className="mx-2.5 my-1.5 h-px list-none bg-sidebar-border/60"
      />
    </>
  );
});

import { discardComposerDraft } from "../../lib/discardComposerDraft";
import type { ContextMenuSource } from "@t3tools/contracts";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { SquarePenIcon, XIcon } from "lucide-react";
import {
  memo,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, EnvironmentMachineKind, ThreadId } from "@t3tools/contracts";
import { useShallow } from "zustand/react/shallow";
import { terminalContextDisplayLabels } from "~/lib/terminalContext";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import { useTerminalLabelsByThreadKey } from "~/state/terminalSessions";
import { resolveSidebarRowAccessibility } from "../Sidebar.logic";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { Button } from "../ui/button";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  type ComposerThreadDraftState,
  type DraftSessionState,
} from "../../composerDraftStore";
import {
  draftPenClassName,
  JUMP_HINT_SLOT_CLASS_NAME,
  JumpHintBadge,
  SIDEBAR_CARD_TEXT_CLASS_NAME,
  sidebarCardBodyClassName,
  sidebarCardHeight,
  sidebarCardLineClassName,
  sidebarCardLineItems,
  sidebarCardShape,
  sidebarCardSharedItem,
  sidebarEnvironmentNodes,
} from "./SidebarThreadRow";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useClientSettings } from "../../hooks/useSettings";
import {
  resolveSidebarRowLayout,
  resolveSidebarRowLines,
  sidebarRowItemFlexClassName,
  type SidebarRowLayout,
  type SidebarRowToken,
  type SidebarRowVisibleLine,
} from "./sidebarRowLayout";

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

function draftTerminalLabel(
  session: DraftSessionState,
  terminalLabels: ReadonlyMap<string, string>,
): string | null {
  return terminalLabels.get(`${session.environmentId}:${session.threadId}`) ?? null;
}

/**
 * The layout's lines for a draft, whose Draft mark stands in the time's place. Where the time takes
 * the corner (or is hidden), the mark ends the bottom line when that line shows, as the default card
 * has it; otherwise it takes the corner like a thread's status.
 */
function draftCardLines(
  layout: SidebarRowLayout,
  hasContent: (token: SidebarRowToken) => boolean,
): { lines: Record<SidebarRowVisibleLine, ReadonlyArray<SidebarRowToken>>; markInCorner: boolean } {
  const corner = layout.top.at(-1);
  const time = corner?.id === "time" ? corner : layout.hidden.find((token) => token.id === "time");
  if (time === undefined) return { lines: layout, markInCorner: false };
  const top = layout.top.filter((token) => token !== time);
  const bottomShows =
    (layout.keepLines.includes("bottom") && layout.bottom.length > 0) ||
    layout.bottom.some((token) => token.id !== "spacer" && hasContent(token));
  if (bottomShows) {
    return {
      lines: { top, middle: layout.middle, bottom: [...layout.bottom, time] },
      markInCorner: false,
    };
  }
  // An environment the draft cannot name (gone from this client) leaves its place to the mark, so
  // the card keeps the line the layout gives it, as the default card always did.
  const unnamedEnvironment = layout.bottom.find((token) => token.id === "environment");
  if (unnamedEnvironment !== undefined) {
    const bottom = layout.bottom.map((token) => (token === unnamedEnvironment ? time : token));
    return { lines: { top, middle: layout.middle, bottom }, markInCorner: false };
  }
  return { lines: { top, middle: layout.middle, bottom: layout.bottom }, markInCorner: true };
}

const SidebarDraftRow = memo(function SidebarDraftRow(props: {
  draftId: DraftId;
  composer: ComposerThreadDraftState | null;
  terminalLabel: string | null;
  project: ProjectFaviconProject | null;
  projectIconFallbacks: ReadonlyArray<ProjectFaviconProject>;
  projectDisplayName: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  isActive: boolean;
  jumpLabel: string | null;
  layout: SidebarRowLayout;
  onNavigate: (draftId: DraftId) => void;
  onDiscard: (draftId: DraftId) => void;
  onContextMenu: (
    draftId: DraftId,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const { draftId, onContextMenu, onDiscard, onNavigate } = props;
  const composer = props.composer ?? EMPTY_COMPOSER_PARTS;
  const gt = useGT();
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
      : attachmentCount === 0 && props.terminalLabel !== null
        ? props.terminalLabel
        : gt`${plural(
            { count: attachmentCount },
            {
              one: part`${{ count: attachmentCount }} attachment`,
              other: part`${{ count: attachmentCount }} attachments`,
            },
          )}`;
  const accessibility = resolveSidebarRowAccessibility({
    title: preview,
    statusLabel: gt`Unsent draft`,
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
  const handleDiscard = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onDiscard(draftId);
  };
  // The draft follows the thread cards' layout, through the same line rules and item rendering.
  const shape = sidebarCardShape(props.layout, true);
  const { environmentIcon, compactEnvironment } = sidebarEnvironmentNodes(
    props.environmentLabel,
    props.environmentMachine,
  );
  const sharedItems = {
    projectFavicon: props.project ? (
      <ProjectFavicon
        project={props.project}
        fallbackProjects={props.projectIconFallbacks}
        className="size-4 shrink-0"
      />
    ) : null,
    projectDisplayName: props.projectDisplayName,
    environmentLabel: props.environmentLabel,
    environmentIcon,
    compactEnvironment,
  };
  const title = (
    <span
      className={cn(
        "min-w-0 text-start text-label leading-5 text-(--sidebar-thread-title-foreground)",
        sidebarRowItemFlexClassName(
          { id: "title", form: null, key: "title" },
          shape.titleStretches,
        ),
        shape.titleWraps ? "line-clamp-2 break-words whitespace-normal" : "truncate",
      )}
      dir={markdownProseDirection(preview)}
    >
      {preview}
    </span>
  );
  const draftMark = (
    <span className={cn("inline-flex shrink-0 items-center gap-1", SIDEBAR_CARD_TEXT_CLASS_NAME)}>
      <SquarePenIcon aria-hidden className={draftPenClassName} />
      <T>Draft</T>
    </span>
  );
  const nodeFor = (token: SidebarRowToken) =>
    token.id === "title"
      ? title
      : token.id === "time"
        ? draftMark
        : sidebarCardSharedItem(token, sharedItems, shape.titleStretches);
  const hasContent = (token: SidebarRowToken) => nodeFor(token) !== null;
  const { lines: draftLines, markInCorner } = draftCardLines(props.layout, hasContent);
  const lines = resolveSidebarRowLines({
    lines: draftLines,
    titleLine: shape.titleLine,
    keepLines: props.layout.keepLines,
    hasContent,
  });
  const cardHeight = sidebarCardHeight(shape, lines);
  const lineItems = (tokens: ReadonlyArray<SidebarRowToken> | null) =>
    sidebarCardLineItems(tokens ?? [], nodeFor);
  return (
    <li className="list-none py-0.5">
      <div
        role="button"
        tabIndex={0}
        data-sidebar-row={`draft:${draftId}`}
        aria-label={accessibility.label}
        aria-current={accessibility.current}
        data-testid="sidebar-draft-row"
        className={cn(
          "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-control text-left text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive
            ? "surface-sidebar-row-selected forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
            : "bg-transparent hover:surface-sidebar-row-hover active:surface-sidebar-row-active",
        )}
        onClick={handleActivate}
        onContextMenu={handleContextMenu}
        onKeyDown={handleKeyDown}
      >
        <div
          className={sidebarCardBodyClassName(shape)}
          style={{ "--sidebar-card-height": cardHeight } as CSSProperties}
        >
          <div className={sidebarCardLineClassName("top", shape)}>
            {/* Unclipped, unlike a thread card's: a draft's items all shrink or stay narrow, and a
                clip would repaint the favicon's corner. */}
            <div className="flex min-w-0 flex-1 items-center gap-1.5">{lineItems(lines.top)}</div>
            <span
              className={cn(
                "ml-auto flex h-5 min-w-5 shrink-0 items-center justify-end",
                markInCorner && "group/sidebar-draft-corner relative",
                props.jumpLabel && JUMP_HINT_SLOT_CLASS_NAME,
              )}
            >
              {markInCorner ? (
                <span className="pointer-events-none flex group-has-[:focus-visible]/sidebar-draft-corner:opacity-0 group-any-hover/sidebar-row:opacity-0">
                  {draftMark}
                </span>
              ) : null}
              <span
                className={cn(
                  "pointer-events-none inline-flex opacity-0 transition-opacity has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100 motion-reduce:transition-none",
                  markInCorner && "absolute inset-y-0 right-0 items-center",
                )}
              >
                <SharedTooltipTrigger
                  render={
                    <Button
                      variant="ghost-muted"
                      size="icon-micro"
                      aria-label={gt`Discard draft`}
                      onClick={handleDiscard}
                    />
                  }
                  label={<T>Discard draft</T>}
                >
                  <XIcon aria-hidden />
                </SharedTooltipTrigger>
              </span>
              {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
            </span>
          </div>
          {lines.middle === null ? null : (
            <div className={sidebarCardLineClassName("middle", shape)}>
              {lineItems(lines.middle)}
            </div>
          )}
          {lines.bottom === null ? null : (
            <div className={sidebarCardLineClassName("bottom", shape)}>
              {lineItems(lines.bottom)}
            </div>
          )}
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
  const draftIds = useComposerDraftStore(
    useShallow((store) => {
      const listed: [string, DraftSessionState][] = [];
      for (const [draftKey, session] of Object.entries(store.draftThreadsByThreadKey)) {
        if (session.promotedTo != null) continue;
        if (
          scopedProjectKeys !== null &&
          !scopedProjectKeys.has(`${session.environmentId}:${session.projectId}`)
        ) {
          continue;
        }
        // Composer edits stay frozen while open; terminals come and go live.
        const isListed =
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
  environmentLabelById?: ReadonlyMap<EnvironmentId, string>;
  environmentMachineById?: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  routeDraftId: string | null;
  onNavigateToDraft: (draftId: DraftId) => void;
  onDraftContextMenu: (
    draftId: DraftId,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const layout = resolveSidebarRowLayout(
    useClientSettings((settings) => settings.sidebarRowLayout),
  );
  const draftThreadsByThreadKey = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const draftsByThreadKey = useComposerDraftStore(
    useShallow((store) =>
      Object.fromEntries(
        props.draftIds.map((draftId) => [draftId, store.draftsByThreadKey[draftId]] as const),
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
  return (
    <>
      {drafts.map(({ composer, draftId, session }) => {
        const projectKey = `${session.environmentId}:${session.projectId}`;
        return (
          <SidebarDraftRow
            key={draftId}
            draftId={draftId}
            composer={composer}
            terminalLabel={draftTerminalLabel(session, props.terminalLabels)}
            project={props.projectByKey.get(projectKey) ?? null}
            projectIconFallbacks={
              props.projectIconFallbacksByKey?.get(projectKey) ?? EMPTY_PROJECTS
            }
            projectDisplayName={props.projectDisplayNameByKey.get(projectKey) ?? null}
            environmentLabel={props.environmentLabelById?.get(session.environmentId) ?? null}
            environmentMachine={
              props.environmentMachineById?.get(session.environmentId) ?? "server"
            }
            isActive={draftId === props.routeDraftId}
            jumpLabel={props.jumpLabelByDraftId?.get(draftId) ?? null}
            layout={layout}
            onNavigate={props.onNavigateToDraft}
            onDiscard={discardComposerDraft}
            onContextMenu={props.onDraftContextMenu}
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

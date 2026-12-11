import { changeRequestTermKind, type ChangeRequestTermKind } from "./pullRequest/changeRequestTerm";
import {
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { useSupportsMultiplePullRequests } from "~/hooks/useSupportsMultiplePullRequests";
import { useStableCallback } from "~/hooks/useStableCallback";

import { pullRequestDetailToVcsStatus } from "@t3tools/client-runtime/state/pull-requests";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type ProjectId,
  type PullRequestSummary,
  type ScopedThreadRef,
  type ThreadLinkedPullRequest,
  type ThreadPullRequestLink,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var, plural, part, select } from "gt-react";
import { FolderGit2Icon, TerminalIcon } from "lucide-react";
import { m, type MessageResolver } from "../i18n/messages";
import { useEnvironment, usePrimaryEnvironmentId } from "../state/environments";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { useProject } from "../state/entities";
import {
  isThreadPullRequestDismissed,
  pullRequestListLines,
  type PullRequestListLine,
  resolveThreadCurrentPullRequestLink,
  resolveThreadPullRequestChains,
  type ThreadPullRequestBadge,
} from "@t3tools/client-runtime/thread-pull-requests";
import { useRender } from "@base-ui/react/use-render";
import {
  type AnimationEvent,
  type ComponentType,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { cn } from "../lib/utils";
import { textDirection } from "../textDirection";
import {
  preloadPullRequestDetailPanel,
  preloadThreadPullRequestsPanel,
} from "./chat/rightPanelSurfacePreload";
import { Button } from "./ui/button";
import { revealThreadTerminal } from "../lib/revealThreadTerminal";
import { preloadThreadTerminalDrawer } from "./ThreadTerminalSurfaces";

import { useEnvironmentQuery } from "../state/query";
import {
  linkedPullRequestDetailAtom,
  useLinkedThreadPullRequestSummary,
  useSharedPullRequestSummary,
  useSharedThreadPullRequestBadge,
} from "../state/pullRequests";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { vcsEnvironment } from "../state/vcs";
import { useUiStateStore } from "../uiStateStore";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  pullRequestMatchesSearchQuery,
  resolveThreadLastVisitedAt,
  resolveThreadStatusPill,
  type ThreadStatusPill,
  useRetainedValue,
  useSidebarRowSubscriptionLease,
} from "./Sidebar.logic";

import type { SidebarThreadSummary } from "../types";
import { formatWorktreePathForDisplay } from "../worktreeCleanup";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import {
  PULL_REQUEST_STATE_PRESENTATION,
  PullRequestGlyph,
  type PullRequestGlyphIcon,
} from "./pullRequest/pullRequestIcons";
import { resolvePullRequestState } from "./pullRequest/pullRequestPresentation";
import { ThreadDetailsIssueRows } from "./chat/ThreadDetailsIssueRows";
import { IssueGlyph, issueStatePresentation } from "./issue/issuePresentation";
import { useSidebarLinkedIssueState } from "../state/issues";
import type { ThreadIssueLink } from "@t3tools/contracts";

export interface PrStatusIndicator {
  label: string;
  colorClass: string;
  Icon: PullRequestGlyphIcon;
  tooltip: string;
  tooltipLead: string;
  tooltipTitle: string;
  url: string;
}

export interface TerminalStatusIndicator {
  label: string;
  colorClass: string;
  pulse: boolean;
}

export type ThreadPr = VcsStatusResult["pr"];

export interface LinkedThreadPullRequestStatus {
  readonly pr: NonNullable<ThreadPr>;
  readonly sourceControlProvider: NonNullable<VcsStatusResult["sourceControlProvider"]>;
}

export function useLinkedThreadPullRequestWithSupport(
  environmentId: EnvironmentId | null,
  linkedPullRequest: ThreadLinkedPullRequest | null | undefined,
  enabled: boolean,
  pullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined,
  branchPullRequest: ThreadLinkedPullRequest | null | undefined,
  projectId: ProjectId | undefined,
  supportsLinks: boolean,
): LinkedThreadPullRequestStatus | null {
  const current = supportsLinks ? resolveThreadCurrentPullRequestLink(pullRequests ?? []) : null;
  const currentStatus = useLinkedPullRequestStatus(environmentId, projectId ?? null, current);
  const fallback =
    current === null ? ((!supportsLinks ? linkedPullRequest : null) ?? branchPullRequest) : null;
  // Preserve reference identity so sidebar renders do not touch the summary cache.
  const reference = fallback == null ? null : linkedPullRequestReference(fallback);
  // Mounted for its answers, which land in the shared summary read below.
  useEnvironmentQuery(
    !enabled || environmentId === null || reference === null
      ? null
      : linkedPullRequestDetailAtom({ environmentId, input: reference }),
  );
  const detail = useSharedPullRequestSummary(environmentId, reference);
  return currentStatus ?? (detail === null ? null : summaryStatus(detail));
}

export function useLinkedThreadPullRequest(
  environmentId: EnvironmentId | null,
  linkedPullRequest: ThreadLinkedPullRequest | null | undefined,
  enabled = true,
  pullRequests?: ReadonlyArray<ThreadPullRequestLink>,
  branchPullRequest?: ThreadLinkedPullRequest | null,
  projectId?: ProjectId,
): LinkedThreadPullRequestStatus | null {
  const supportsLinks = useSupportsMultiplePullRequests(environmentId);
  return useLinkedThreadPullRequestWithSupport(
    environmentId,
    linkedPullRequest,
    enabled,
    pullRequests,
    branchPullRequest,
    projectId,
    supportsLinks,
  );
}

function summaryStatus(detail: PullRequestSummary): LinkedThreadPullRequestStatus {
  return {
    pr: pullRequestDetailToVcsStatus(detail),
    sourceControlProvider: {
      kind: detail.provider,
      name: sourceControlClients.get(detail.provider).label,
      baseUrl: "",
    },
  };
}

export function useLinkedPullRequestStatus(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
  link: ThreadPullRequestLink | null,
): LinkedThreadPullRequestStatus | null {
  const summary = useLinkedThreadPullRequestSummary(environmentId, projectId, link);
  return summary === null
    ? link === null
      ? null
      : linkedPullRequestSnapshotStatus(link)
    : summaryStatus(summary);
}

/** The pull request a thread shows: its current link, else the one found for its branch. */
export function useThreadDisplayedPullRequest(
  environmentId: EnvironmentId,
  thread: Pick<
    EnvironmentThreadShell,
    "projectId" | "pullRequests" | "linkedPullRequest" | "branchPullRequest"
  > | null,
  branchPr: ThreadPr = null,
  branchSourceControlProvider?: VcsStatusResult["sourceControlProvider"],
) {
  const m = useMessages();
  const supportsLinks = useSupportsMultiplePullRequests(environmentId);
  const linkedStatus = useLinkedThreadPullRequestWithSupport(
    environmentId,
    thread?.linkedPullRequest,
    true,
    thread?.pullRequests,
    thread?.branchPullRequest,
    thread?.projectId,
    supportsLinks,
  );
  const currentLink = supportsLinks
    ? resolveThreadCurrentPullRequestLink(thread?.pullRequests ?? [])
    : null;
  const pr = linkedStatus?.pr ?? (currentLink === null ? branchPr : null);
  const badge = useSharedThreadPullRequestBadge(
    environmentId,
    thread?.projectId,
    supportsLinks ? thread?.pullRequests : undefined,
  );
  return {
    currentLink,
    badge,
    pr,
    status: prStatusIndicator(
      pr,
      linkedStatus?.sourceControlProvider ?? branchSourceControlProvider,
      m,
    ),
    number: currentLink?.number ?? pr?.number,
    url: currentLink?.url ?? pr?.url,
  };
}

function linkedPullRequestReference(fallback: ThreadLinkedPullRequest) {
  const host = sourceControlClients.parseChangeRequestUrl(fallback.url)?.link.host;
  return { ...fallback, ...(host === undefined ? {} : { host }) };
}

function changeRequestTerminologyForUrl(url: string | undefined) {
  const host = url === undefined ? null : sourceControlClients.findByChangeRequestUrl(url);
  return (host ?? sourceControlClients.get(undefined)).changeRequest;
}

function linkedPullRequestSnapshotStatus(
  link: ThreadPullRequestLink,
): LinkedThreadPullRequestStatus | null {
  const snapshot = link.snapshot;
  if (snapshot === null) return null;
  const kind = (
    sourceControlClients.findByChangeRequestUrl(link.url) ?? sourceControlClients.get(undefined)
  ).kind;
  return {
    pr: {
      number: link.number,
      url: link.url,
      title: snapshot.title,
      state: snapshot.state,
      isDraft: snapshot.isDraft,
      headRef: snapshot.headBranch,
      baseRef: snapshot.baseBranch,
      ...(snapshot.updatedAt === null ? {} : { updatedAt: snapshot.updatedAt }),
    },
    sourceControlProvider: { kind, name: kind, baseUrl: "" },
  };
}

export interface ThreadPullRequestBadgePresentation {
  readonly Icon: PullRequestGlyphIcon;
  readonly toneClassName: string;
  readonly label: string;
  readonly text: string | number;
  /** Links folded into the badge beyond the one it names: stack layers or unrelated links. */
  readonly more: number;
}

export type ThreadPullRequestBadgeAppearance = "glyph" | "number";

type PullRequestBadgeState = ThreadPullRequestBadge["state"];

function stackBadgeLabel(
  state: PullRequestBadgeState,
  count: number,
  term: ChangeRequestTermKind,
  resolve: MessageResolver,
): string {
  switch (state) {
    case "open":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Stack of ${{ count }} ${select(
              { term },
              {
                mr: "merge requests",
                cr: "change requests",
                other: "pull requests",
              },
            )}, open`,
            other: part`Stack of ${{ count }} ${select(
              { term },
              {
                mr: "merge requests",
                cr: "change requests",
                other: "pull requests",
              },
            )}, open`,
          },
        )}`,
      );
    case "draft":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Stack of ${{ count }} ${select(
              { term },
              {
                mr: "merge requests",
                cr: "change requests",
                other: "pull requests",
              },
            )}, draft`,
            other: part`Stack of ${{ count }} ${select(
              { term },
              {
                mr: "merge requests",
                cr: "change requests",
                other: "pull requests",
              },
            )}, draft`,
          },
        )}`,
      );
    case "closed":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Stack of ${{ count }} ${select(
              { term },
              {
                mr: "merge requests",
                cr: "change requests",
                other: "pull requests",
              },
            )}, closed`,
            other: part`Stack of ${{ count }} ${select(
              { term },
              {
                mr: "merge requests",
                cr: "change requests",
                other: "pull requests",
              },
            )}, closed`,
          },
        )}`,
      );
    case "merged":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Stack of ${{ count }} ${select(
              { term },
              {
                mr: "merge requests",
                cr: "change requests",
                other: "pull requests",
              },
            )}, merged`,
            other: part`Stack of ${{ count }} ${select(
              { term },
              {
                mr: "merge requests",
                cr: "change requests",
                other: "pull requests",
              },
            )}, merged`,
          },
        )}`,
      );
  }
}

function moreLinkedBadgeLabel(
  state: PullRequestBadgeState,
  tooltip: string,
  others: number,
  resolve: MessageResolver,
): string {
  switch (state) {
    case "open":
      return resolve(
        msg`${plural(
          { others },
          {
            one: part`${{ tooltip }}, and ${{ others }} more linked; overall open`,
            other: part`${{ tooltip }}, and ${{ others }} more linked; overall open`,
          },
        )}`,
      );
    case "draft":
      return resolve(
        msg`${plural(
          { others },
          {
            one: part`${{ tooltip }}, and ${{ others }} more linked; overall draft`,
            other: part`${{ tooltip }}, and ${{ others }} more linked; overall draft`,
          },
        )}`,
      );
    case "closed":
      return resolve(
        msg`${plural(
          { others },
          {
            one: part`${{ tooltip }}, and ${{ others }} more linked; overall closed`,
            other: part`${{ tooltip }}, and ${{ others }} more linked; overall closed`,
          },
        )}`,
      );
    case "merged":
      return resolve(
        msg`${plural(
          { others },
          {
            one: part`${{ tooltip }}, and ${{ others }} more linked; overall merged`,
            other: part`${{ tooltip }}, and ${{ others }} more linked; overall merged`,
          },
        )}`,
      );
  }
}

function prStatusLabels(
  state: PullRequestBadgeState,
  term: ChangeRequestTermKind,
  number: number,
  resolve: MessageResolver,
): { readonly label: string; readonly tooltipLead: string } {
  switch (state) {
    case "open":
      return {
        label: resolve(
          msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} open`,
        ),
        tooltipLead: resolve(
          msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} #${{ number }} - Open`,
        ),
      };
    case "draft":
      return {
        label: resolve(
          msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} draft`,
        ),
        tooltipLead: resolve(
          msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} #${{ number }} - Draft`,
        ),
      };
    case "closed":
      return {
        label: resolve(
          msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} closed`,
        ),
        tooltipLead: resolve(
          msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} #${{ number }} - Closed`,
        ),
      };
    case "merged":
      return {
        label: resolve(
          msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} merged`,
        ),
        tooltipLead: resolve(
          msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} #${{ number }} - Merged`,
        ),
      };
  }
}

function resolveThreadPullRequestBadgePresentation(
  {
    badge,
    number,
    url,
    status,
  }: {
    readonly badge: ThreadPullRequestBadge | null;
    readonly number?: number | undefined;
    readonly url?: string | undefined;
    readonly status: PrStatusIndicator | null;
  },
  resolve: MessageResolver = m,
): ThreadPullRequestBadgePresentation | null {
  const terminology = changeRequestTerminologyForUrl(url);
  if (badge?.kind === "stack") {
    const aggregate = PULL_REQUEST_STATE_PRESENTATION[badge.state];
    return {
      Icon: PullRequestGlyph.stack,
      toneClassName: aggregate.toneClassName,
      label: stackBadgeLabel(
        badge.state,
        badge.layers,
        changeRequestTermKind(terminology),
        resolve,
      ),
      text: badge.layers,
      more: badge.layers - 1,
    };
  }
  if (number === undefined || url === undefined) return null;

  const tooltip =
    status?.tooltip ??
    resolve(
      msg`${select(
        { term: changeRequestTermKind(terminology) },
        {
          mr: "MR",
          cr: "change request",
          other: "PR",
        },
      )} #${{ number }}, status pending`,
    );
  if (badge?.kind === "pull-request" && badge.others > 0) {
    const aggregate = PULL_REQUEST_STATE_PRESENTATION[badge.state];
    return {
      Icon: aggregate.Icon,
      toneClassName: aggregate.toneClassName,
      label: moreLinkedBadgeLabel(badge.state, tooltip, badge.others, resolve),
      text: `+${badge.others + 1}`,
      more: badge.others,
    };
  }
  return {
    Icon: status?.Icon ?? PullRequestGlyph.pullRequest,
    toneClassName: status?.colorClass ?? "text-muted-foreground",
    label: tooltip,
    text: number,
    more: 0,
  };
}

export function ThreadPullRequestBadgeControl({
  render,
  badge,
  environmentId,
  projectId,
  pullRequests,
  number,
  url,
  status,
  onOpenList,
  onOpenPullRequest,
  onPress,
  onPressPullRequest,
  appearance = "glyph",
  side,
}: {
  render: ReactElement<{ render?: useRender.RenderProp }>;
  badge: ThreadPullRequestBadge | null;
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  number?: number | undefined;
  url?: string | undefined;
  status: PrStatusIndicator | null;
  onOpenList: () => void;
  onOpenPullRequest: (event: MouseEvent<HTMLElement>, url?: string) => void;
  onPress: (event: PointerEvent<HTMLElement>, opensList: boolean) => void;
  onPressPullRequest: (event: PointerEvent<HTMLElement>, url: string) => void;
  appearance?: ThreadPullRequestBadgeAppearance;
  side?: ThreadLinkBadgeSide | undefined;
}) {
  const m = useMessages();
  const presentation = resolveThreadPullRequestBadgePresentation({ badge, number, url, status }, m);
  if (presentation === null) return null;
  return (
    <PullRequestBadge
      render={render}
      appearance={appearance}
      presentation={presentation}
      opensList={badge !== null && (badge.kind === "stack" || badge.others > 0)}
      url={url}
      number={number}
      status={status}
      environmentId={environmentId}
      projectId={projectId}
      pullRequests={pullRequests}
      onOpenList={onOpenList}
      onOpenPullRequest={onOpenPullRequest}
      onPress={onPress}
      onPressPullRequest={onPressPullRequest}
      side={side}
    />
  );
}

function PullRequestBadge({
  render,
  appearance,
  presentation,
  opensList,
  url,
  number,
  status,
  environmentId,
  projectId,
  pullRequests,
  onOpenList,
  onOpenPullRequest,
  onPress,
  onPressPullRequest,
  side,
}: {
  render: ReactElement<{ render?: useRender.RenderProp }>;
  appearance: ThreadPullRequestBadgeAppearance;
  presentation: NonNullable<ReturnType<typeof resolveThreadPullRequestBadgePresentation>>;
  opensList: boolean;
  url: string | undefined;
  number: number | undefined;
  status: PrStatusIndicator | null;
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  onOpenList: () => void;
  onOpenPullRequest: (event: MouseEvent<HTMLElement>, url?: string) => void;
  onPress: (event: PointerEvent<HTMLElement>, opensList: boolean) => void;
  onPressPullRequest: (event: PointerEvent<HTMLElement>, url: string) => void;
  side: ThreadLinkBadgeSide | undefined;
}) {
  const onClick = opensList
    ? (event: MouseEvent<HTMLElement>) => {
        event.preventDefault();
        event.stopPropagation();
        onOpenList();
      }
    : onOpenPullRequest;
  const element = opensList ? (
    <button type="button" />
  ) : (
    <a href={url} target="_blank" rel="noopener noreferrer" draggable={false} />
  );
  const preloadTarget = opensList ? preloadThreadPullRequestsPanel : preloadPullRequestDetailPanel;
  const control = useRender({
    render,
    props: {
      render: element,
      "aria-label": presentation.label,
      onPointerEnter: preloadTarget,
      onFocus: preloadTarget,
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        event.stopPropagation();
        onPress(event, opensList);
      },
      onClick,
    },
  });
  return (
    <ThreadLinkBadge
      key={opensList ? "list" : "link"}
      control={control}
      Icon={presentation.Icon}
      toneClassName={presentation.toneClassName}
      text={presentation.text}
      appearance={appearance}
      // The draft tone is dimmer here than main's draft gray, so a draft number keeps the label color.
      textClassName={
        appearance === "number" &&
        presentation.toneClassName === PULL_REQUEST_STATE_PRESENTATION.draft.toneClassName
          ? "text-secondary-label"
          : undefined
      }
      side={side}
    >
      {pullRequests.some((link) => link.source !== "stack-dismissed") ? (
        <ThreadPullRequestsMiniList
          environmentId={environmentId}
          projectId={projectId}
          pullRequests={pullRequests}
          onOpenPullRequest={onOpenPullRequest}
          onPressPullRequest={onPressPullRequest}
          onShowAll={onOpenList}
        />
      ) : number !== undefined && url !== undefined ? (
        <ul className="flex flex-col gap-1">
          <ThreadPullRequestMiniListItem
            number={number}
            url={url}
            title={status?.tooltipTitle ?? presentation.label}
            presentation={presentation}
            onOpenPullRequest={onOpenPullRequest}
            onPressPullRequest={onPressPullRequest}
          />
        </ul>
      ) : null}
    </ThreadLinkBadge>
  );
}

type ThreadLinkBadgeSide = "top" | "right";

function ThreadLinkBadge({
  control,
  Icon,
  toneClassName,
  text,
  appearance = "glyph",
  textClassName,
  capText = true,
  side = "top",
  children,
}: {
  control: ReactElement;
  Icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  toneClassName: string;
  text: string | number;
  appearance?: ThreadPullRequestBadgeAppearance | undefined;
  textClassName?: string | undefined;
  /** Issue keys show in full; they are what tells neighbouring issues apart. */
  capText?: boolean | undefined;
  side?: ThreadLinkBadgeSide | undefined;
  children: ReactNode;
}) {
  return (
    // The shared popup renders at the app root, so a right-click in it never reaches the row.
    <SharedTooltipTrigger
      render={control}
      side={side}
      {...(side === "right" ? { align: "start" as const } : {})}
      sideOffset={0}
      holdPositionOnExit={side === "right"}
      variant="popover"
      className="w-80 max-w-[calc(100vw-2rem)] text-left whitespace-normal"
      label={
        <div className="-mx-1 max-h-[calc(var(--available-height)-0.5rem-2px)] overflow-y-auto overscroll-contain">
          {children}
        </div>
      }
    >
      <span
        className={cn(
          "contents tabular-nums",
          appearance === "number" ? "text-meta" : "font-normal text-xs",
          toneClassName,
        )}
      >
        <Icon aria-hidden className="size-3 shrink-0" />
        <span className={cn("truncate", capText && "max-w-16", textClassName)}>{text}</span>
      </span>
    </SharedTooltipTrigger>
  );
}

// Hover previews stay short: rendering hundreds of rows froze the page and
// filled the screen. The full list lives in the Linked items tab.
const LINKED_ITEMS_PREVIEW_LIMIT = 8;

function LinkedItemsOverflow({
  hidden,
  onShowAll,
}: {
  hidden: number;
  onShowAll?: (() => void) | undefined;
}) {
  if (hidden <= 0) return null;
  if (!onShowAll) {
    return (
      <div className="px-1 pt-1 text-muted-foreground">
        <T>
          +<Var>{hidden}</Var> more
        </T>
      </div>
    );
  }
  return (
    <Button
      variant="ghost-muted"
      size="xs"
      className="mt-1 w-full justify-start"
      onPointerEnter={preloadThreadPullRequestsPanel}
      onFocus={preloadThreadPullRequestsPanel}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onShowAll();
      }}
    >
      <T>
        +<Var>{hidden}</Var> more in Linked items
      </T>
    </Button>
  );
}

export function ThreadLinkedIssueBadgeControl({
  render,
  environmentId,
  threadRef,
  issues,
  liveStatus = true,
  onOpenList,
  openWith,
  appearance,
  side,
}: {
  render: ReactElement<{ render?: useRender.RenderProp }>;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  issues: ReadonlyArray<ThreadIssueLink>;
  /** When false, the badge renders from `issues` without the live state lookup. */
  liveStatus?: boolean | undefined;
  onOpenList: () => void;
  /** Runs the open itself, for a caller that must show the thread first. */
  openWith?: ((open: () => void) => void) | undefined;
  appearance?: ThreadPullRequestBadgeAppearance | undefined;
  side?: ThreadLinkBadgeSide | undefined;
}) {
  const gt = useGT();
  const firstIssue = issues[0];
  const issueCount = issues.length;
  const issueState = useSidebarLinkedIssueState(environmentId, liveStatus ? issues : undefined);
  const issueStatus = issueState === null ? null : issueStatePresentation(issueState);
  const issueLabel =
    issueCount === 1 && firstIssue
      ? issueStatus
        ? gt`Issue ${{ key: firstIssue.displayKey }}: ${{ title: firstIssue.title }}, ${{ state: issueStatus.label }}`
        : gt`Issue ${{ key: firstIssue.displayKey }}: ${{ title: firstIssue.title }}`
      : gt`${plural(
          { count: issueCount },
          {
            one: part`${{ count: issueCount }} linked issue`,
            other: part`${{ count: issueCount }} linked issues`,
          },
        )}`;
  const control = useRender({
    render,
    props: {
      "aria-label": issueLabel,
      onPointerEnter: preloadThreadPullRequestsPanel,
      onFocus: preloadThreadPullRequestsPanel,
      onPointerDown: (event: MouseEvent<HTMLElement>) => event.stopPropagation(),
      onClick: (event: MouseEvent<HTMLElement>) => {
        event.preventDefault();
        event.stopPropagation();
        onOpenList();
      },
    },
  });
  if (firstIssue === undefined) return null;
  return (
    <ThreadLinkBadge
      control={control}
      Icon={issueStatus?.Icon ?? IssueGlyph.issue}
      toneClassName={issueStatus?.toneClassName ?? "text-muted-foreground"}
      text={issueCount === 1 ? firstIssue.displayKey.replace(/^#/, "") : `+${issueCount}`}
      appearance={appearance}
      textClassName={appearance === "number" ? "text-secondary-label" : undefined}
      capText={false}
      side={side}
    >
      <ThreadDetailsIssueRows
        links={issues.slice(0, LINKED_ITEMS_PREVIEW_LIMIT)}
        threadRef={threadRef}
        variant="mini"
        mountScope="sidebar-tooltip"
        {...(openWith ? { openWith } : {})}
      />
      <LinkedItemsOverflow
        hidden={issueCount - LINKED_ITEMS_PREVIEW_LIMIT}
        onShowAll={onOpenList}
      />
    </ThreadLinkBadge>
  );
}

export function ThreadPullRequestsMiniList({
  environmentId,
  projectId,
  pullRequests,
  onOpenPullRequest,
  onPressPullRequest,
  onShowAll,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  onOpenPullRequest?: (event: MouseEvent<HTMLAnchorElement>, url: string) => void;
  onPressPullRequest?: (event: PointerEvent<HTMLElement>, url: string) => void;
  onShowAll?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { shown, hiddenCount } = previewChains(
    pullRequestListLines(resolveThreadPullRequestChains(pullRequests)),
  );
  if (shown.length === 0) return null;
  const firstUrl = shown[0]!.lines[0]!.link.url;
  const term = changeRequestTermKind(
    sourceControlClients.findByChangeRequestUrl(firstUrl)?.changeRequest ??
      sourceControlClients.get(undefined).changeRequest,
  );
  // Interactive rows carry their own hover padding; the header and the note line up with them.
  const inset = onOpenPullRequest ? "px-1" : undefined;
  const row = (line: PullRequestListLine) => (
    <LinkedPullRequestMiniListItem
      key={`${line.link.host}/${line.link.repository}#${line.link.number}`}
      environmentId={environmentId}
      projectId={projectId}
      line={line}
      onOpenPullRequest={onOpenPullRequest}
      onPressPullRequest={onPressPullRequest}
    />
  );
  return (
    <>
      <ul className={cn("flex flex-col", onOpenPullRequest ? "gap-1" : "gap-1.5")}>
        {shown.map(({ group, lines }) =>
          group.length < 2 ? (
            lines.map(row)
          ) : (
            // The pull requests page's opened-stack frame; padding cancels the margin, keeping one edge.
            <li
              key={group[0]!.chainKey}
              className={cn(
                "rounded-md bg-foreground/[0.015] outline outline-border/60",
                onOpenPullRequest ? "py-0.5" : "-mx-1.5 px-1.5 py-1",
              )}
            >
              <div className={cn("flex min-w-0 items-center gap-2 text-muted-foreground", inset)}>
                <PullRequestGlyph.stack aria-hidden className="size-3 shrink-0" />
                <span className="shrink-0 text-foreground">
                  <T context="noun, a stack of pull requests">Stack</T>
                </span>
                <span className="min-w-0 truncate">
                  {gt`${plural(
                    { count: group.length },
                    {
                      one: part`${{ count: group.length }} ${select(
                        { term },
                        {
                          mr: "merge request",
                          cr: "change request",
                          other: "pull request",
                        },
                      )}`,
                      other: part`${{ count: group.length }} ${select(
                        { term },
                        {
                          mr: "merge requests",
                          cr: "change requests",
                          other: "pull requests",
                        },
                      )}`,
                    },
                  )}`}
                </span>
              </div>
              <ul
                className={cn("flex flex-col", onOpenPullRequest ? "mt-1 gap-1" : "mt-1.5 gap-1.5")}
              >
                {lines.map(row)}
              </ul>
            </li>
          ),
        )}
      </ul>
      <LinkedItemsOverflow hidden={hiddenCount} onShowAll={onShowAll} />
    </>
  );
}

/** The first lines of the chains, any chain with an open layer first, each kept in order. */
function previewChains(lines: ReadonlyArray<PullRequestListLine>) {
  const groups: Array<Array<PullRequestListLine>> = [];
  for (const line of lines) {
    const last = groups.at(-1);
    if (last !== undefined && last[0]!.chainKey === line.chainKey) last.push(line);
    else groups.push([line]);
  }
  const isOpen = (line: PullRequestListLine) =>
    line.link.snapshot === null || line.link.snapshot.state === "open";
  const shown: Array<{ group: Array<PullRequestListLine>; lines: Array<PullRequestListLine> }> = [];
  let budget = LINKED_ITEMS_PREVIEW_LIMIT;
  for (const group of groups.toSorted(
    (left, right) => Number(right.some(isOpen)) - Number(left.some(isOpen)),
  )) {
    if (budget <= 0) break;
    shown.push({ group, lines: group.slice(0, budget) });
    budget -= group.length;
  }
  return { shown, hiddenCount: lines.length - LINKED_ITEMS_PREVIEW_LIMIT };
}

/** One line of a thread's hover list: a pull request, or an issue with its own key. */
/** A linked row reads the pull request's live status, so a merge shows before the link resyncs. */
function LinkedPullRequestMiniListItem({
  environmentId,
  projectId,
  line,
  onOpenPullRequest,
  onPressPullRequest,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  line: PullRequestListLine;
  onOpenPullRequest: ((event: MouseEvent<HTMLAnchorElement>, url: string) => void) | undefined;
  onPressPullRequest: ((event: PointerEvent<HTMLElement>, url: string) => void) | undefined;
}) {
  const pr = useLinkedPullRequestStatus(environmentId, projectId, line.link)?.pr ?? null;
  return (
    <ThreadPullRequestMiniListItem
      number={line.link.number}
      url={line.link.url}
      title={pr?.title ?? line.link.repository}
      presentation={
        pr === null
          ? null
          : resolvePullRequestState({ state: pr.state, isDraft: pr.isDraft ?? false })
      }
      onOpenPullRequest={onOpenPullRequest}
      onPressPullRequest={onPressPullRequest}
    />
  );
}

export function ThreadPullRequestMiniListItem({
  number,
  keyLabel,
  ariaLabel,
  url,
  title,
  presentation,
  onOpenPullRequest,
  onPressPullRequest,
}: {
  number?: number;
  /** In place of `#number`, for an issue whose tracker names it its own way. */
  keyLabel?: string;
  ariaLabel?: string;
  url: string;
  title: string;
  presentation: Pick<ThreadPullRequestBadgePresentation, "Icon" | "toneClassName"> | null;
  onOpenPullRequest?: ((event: MouseEvent<HTMLAnchorElement>, url: string) => void) | undefined;
  onPressPullRequest?: ((event: PointerEvent<HTMLElement>, url: string) => void) | undefined;
}) {
  const Icon = presentation?.Icon ?? PullRequestGlyph.pullRequest;
  const content = (
    <>
      <Icon
        aria-hidden
        className={cn("size-3 shrink-0", presentation?.toneClassName ?? "stroke-muted-foreground")}
      />
      <span className="shrink-0 font-mono tabular-nums text-foreground">
        {keyLabel ?? `#${number}`}
      </span>
      <span className="min-w-0 truncate text-muted-foreground" dir={textDirection(title)}>
        {title}
      </span>
    </>
  );
  return (
    <li>
      {onOpenPullRequest ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          draggable={onPressPullRequest ? false : undefined}
          aria-label={ariaLabel}
          className="flex min-w-0 items-center gap-2 rounded-sm px-1 py-1 hover:surface-ghost-hover focus-visible:surface-ghost-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          onPointerEnter={preloadPullRequestDetailPanel}
          onFocus={preloadPullRequestDetailPanel}
          onPointerDown={(event) => {
            event.stopPropagation();
            onPressPullRequest?.(event, url);
          }}
          onClick={(event) => onOpenPullRequest(event, url)}
        >
          {content}
        </a>
      ) : (
        <div className="flex min-w-0 items-center gap-2">{content}</div>
      )}
    </li>
  );
}

export function prStatusIndicator(
  pr: ThreadPr,
  provider: VcsStatusResult["sourceControlProvider"] | null | undefined,
  resolve: MessageResolver = m,
): PrStatusIndicator | null {
  if (!pr) return null;
  const term = changeRequestTermKind(sourceControlClients.get(provider?.kind).changeRequest);
  const state = resolvePullRequestState({ state: pr.state, isDraft: pr.isDraft === true }, resolve);
  const { label, tooltipLead } = prStatusLabels(
    pr.state === "open" && pr.isDraft === true ? "draft" : pr.state,
    term,
    pr.number,
    resolve,
  );
  return {
    label,
    colorClass: state.toneClassName,
    Icon: state.Icon,
    tooltip: resolve(msg`${{ tooltipLead }}: ${{ title: pr.title }}`),
    tooltipLead,
    tooltipTitle: pr.title,
    url: pr.url,
  };
}

export function ChangeRequestStatusIcon({
  state,
  isDraft = false,
  className,
}: Pick<NonNullable<ThreadPr>, "state"> & {
  readonly isDraft?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const presentation = resolvePullRequestState({ state, isDraft });
  return <presentation.Icon className={className} />;
}

function PrStatusTooltipContent({ status }: { status: PrStatusIndicator }) {
  return (
    <span className="flex max-w-[min(34rem,calc(100vw-2rem))] items-stretch overflow-hidden whitespace-nowrap">
      <span className="shrink-0 pr-2 font-medium">{status.tooltipLead}</span>
      <span className="min-h-4 shrink-0 border-border/70 border-l" aria-hidden="true" />
      <span className="min-w-0 truncate pl-2" dir={textDirection(status.tooltipTitle)}>
        {status.tooltipTitle}
      </span>
    </span>
  );
}

export function resolveDisplayedThreadPr(input: {
  threadBranch: string | null;
  gitStatus: VcsStatusResult | null;
  linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
  linkedPullRequestStatus?: LinkedThreadPullRequestStatus | null | undefined;
  pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
}): ThreadPr | null {
  const { threadBranch, gitStatus, linkedPullRequest, linkedPullRequestStatus } = input;
  if (linkedPullRequest != null) {
    return linkedPullRequestStatus?.pr ?? null;
  }
  if (
    threadBranch !== null &&
    gitStatus !== null &&
    gitStatus.refName === threadBranch &&
    gitStatus.pr?.state === "open" &&
    !isThreadPullRequestDismissed(input.pullRequests ?? [], gitStatus.pr.url)
  ) {
    return gitStatus.pr;
  }

  return null;
}

export function resolveDisplayedThreadPrProvider(input: {
  threadBranch: string | null;
  gitStatus: VcsStatusResult | null;
  linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
  linkedPullRequestStatus?: LinkedThreadPullRequestStatus | null | undefined;
}): VcsStatusResult["sourceControlProvider"] | undefined {
  const { gitStatus, linkedPullRequest, linkedPullRequestStatus } = input;
  if (linkedPullRequest != null) {
    return linkedPullRequestStatus?.sourceControlProvider;
  }
  if (resolveDisplayedThreadPr(input) !== null) {
    return gitStatus?.sourceControlProvider;
  }

  return undefined;
}

export function terminalStatusFromRunningIds(
  runningTerminalIds: ReadonlyArray<string>,
  resolve: MessageResolver = m,
): TerminalStatusIndicator | null {
  if (runningTerminalIds.length === 0) {
    return null;
  }
  return {
    label: resolve(msg("Terminal process running")),
    colorClass: "text-success-foreground",
    pulse: true,
  };
}

function synchronizeTerminalPulse(event: AnimationEvent<SVGSVGElement>) {
  if (event.animationName !== "status-pulse") return;

  for (const animation of event.currentTarget.getAnimations()) {
    if ("animationName" in animation && animation.animationName === "status-pulse") {
      animation.startTime = 0;
    }
  }
}

export function ThreadTerminalStatusButton({
  threadRef,
  terminalIds,
  onThreadActivate,
}: {
  threadRef: ScopedThreadRef;
  terminalIds: readonly string[];
  onThreadActivate: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const terminalId = terminalIds[0];
  if (terminalId === undefined) return null;
  const status = terminalStatusFromRunningIds(terminalIds, messages);
  const label = gt`${plural(
    { count: terminalIds.length },
    {
      one: part`${{ count: terminalIds.length }} terminal process running. Open terminal`,
      other: part`${{ count: terminalIds.length }} terminal processes running. Open terminal`,
    },
  )}`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          variant="ghost"
          size="icon-micro"
          aria-label={label}
          data-testid={`sidebar-terminal-status-${threadRef.threadId}`}
          onPointerEnter={preloadThreadTerminalDrawer}
          onFocus={preloadThreadTerminalDrawer}
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            revealThreadTerminal(threadRef, terminalId);
            onThreadActivate(threadRef);
          }}
        />
      }
      label={label}
    >
      <TerminalIcon
        className={cn("size-3.5 motion-safe:animate-status-pulse", status?.colorClass)}
        onAnimationStart={synchronizeTerminalPulse}
      />
    </SharedTooltipTrigger>
  );
}

export function ThreadWorktreeIndicator({
  thread,
}: {
  thread: Pick<SidebarThreadSummary, "id" | "branch" | "worktreePath">;
}) {
  const gt = useGT();
  const worktreePath = thread.worktreePath?.trim();
  if (!worktreePath) {
    return null;
  }

  const displayPath = formatWorktreePathForDisplay(worktreePath);
  const tooltip = thread.branch
    ? gt`Worktree: ${{ path: displayPath }} (${{ branch: thread.branch }})`
    : gt`Worktree: ${{ path: displayPath }}`;

  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={tooltip}
          data-testid={`thread-worktree-${thread.id}`}
          className="inline-flex items-center justify-center"
        />
      }
      side="top"
      label={tooltip}
    >
      <FolderGit2Icon className="size-3.5 shrink-0 text-icon-muted" />
    </SharedTooltipTrigger>
  );
}

function ThreadStatusLabel({
  status,
  compact = false,
}: {
  status: ThreadStatusPill;
  compact?: boolean;
}) {
  const m = useMessages();
  const label = m(status.label);
  if (compact) {
    return (
      <SharedTooltipTrigger
        render={
          <span
            role="img"
            aria-label={label}
            className={`inline-flex size-3.5 shrink-0 items-center justify-center ${status.colorClass}`}
          />
        }
        label={label}
      >
        <span
          className={`size-[9px] rounded-full ${status.dotClass} ${
            status.pulse ? "motion-safe:animate-status-pulse" : ""
          }`}
        />
      </SharedTooltipTrigger>
    );
  }

  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          className={`inline-flex items-center gap-1 text-micro ${status.colorClass}`}
        />
      }
      label={label}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full ${status.dotClass} ${
          status.pulse ? "motion-safe:animate-status-pulse" : ""
        }`}
      />
      <span className="hidden md:inline">{label}</span>
    </SharedTooltipTrigger>
  );
}

export function ThreadRowLeadingStatus({ thread }: { thread: SidebarThreadSummary }) {
  const gt = useGT();
  const m = useMessages();
  const { leaseLiveStatus, rowRef } = useSidebarRowSubscriptionLease(false);
  // A new ref callback would detach and reattach the row, and each reattach sets lease state.
  const statusRef = useStableCallback((node: HTMLSpanElement | null) =>
    rowRef(node?.parentElement ?? null),
  );
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const localLastVisitedAt = useUiStateStore(
    (state) => state.threadLastVisitedAtById[scopedThreadKey(threadRef)],
  );
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const threadProject = useProject(scopeProjectRef(thread.environmentId, thread.projectId));
  const threadProjectCwd = threadProject?.workspaceRoot ?? null;
  const gitCwd = thread.worktreePath ?? threadProjectCwd;
  const linkedPullRequest = useLinkedThreadPullRequest(
    thread.environmentId,
    thread.linkedPullRequest,
    leaseLiveStatus,
    thread.pullRequests,
    thread.branchPullRequest,
    thread.projectId,
  );
  const gitStatus = useEnvironmentQuery(
    leaseLiveStatus &&
      thread.linkedPullRequest == null &&
      (thread.branch != null || thread.worktreePath !== null) &&
      gitCwd !== null
      ? vcsEnvironment.status({
          environmentId: thread.environmentId,
          input: { cwd: gitCwd, includeRemote: false },
        })
      : null,
  );
  const visibleGitStatus = useRetainedValue(
    JSON.stringify([thread.environmentId, gitCwd]),
    gitStatus.data,
  );
  const displayedPrInput = {
    threadBranch: thread.branch,
    gitStatus: visibleGitStatus,
    linkedPullRequest: thread.linkedPullRequest,
    linkedPullRequestStatus: linkedPullRequest,
    pullRequests: thread.pullRequests,
  };
  const pr = linkedPullRequest?.pr ?? resolveDisplayedThreadPr(displayedPrInput);
  const prStatus = prStatusIndicator(
    pr,
    linkedPullRequest?.sourceControlProvider ?? resolveDisplayedThreadPrProvider(displayedPrInput),
    m,
  );
  const threadStatus = resolveThreadStatusPill({
    thread: {
      ...thread,
      lastVisitedAt,
    },
  });

  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(thread.environmentId);
  const pendingLink =
    pr === null && supportsMultiplePullRequests
      ? resolveThreadCurrentPullRequestLink(thread.pullRequests)
      : null;

  return (
    <span
      ref={statusRef}
      className={
        prStatus || threadStatus ? "inline-flex shrink-0 items-center gap-1.5" : "contents"
      }
    >
      {prStatus && pr ? (
        <SharedTooltipTrigger
          render={
            <span
              aria-label={prStatus.tooltip}
              className={`inline-flex items-center justify-center ${prStatus.colorClass}`}
            />
          }
          label={
            <>
              <PrStatusTooltipContent status={prStatus} />
            </>
          }
        >
          <ChangeRequestStatusIcon state={pr.state} isDraft={pr.isDraft} className="size-3" />
        </SharedTooltipTrigger>
      ) : null}
      {pendingLink ? (
        <PullRequestGlyph.pullRequest
          className="size-3 text-muted-foreground"
          aria-label={gt`${select(
            { term: changeRequestTermKind(changeRequestTerminologyForUrl(pendingLink.url)) },
            {
              mr: "MR",
              cr: "change request",
              other: "PR",
            },
          )} #${{ number: pendingLink.number }}, status pending`}
        />
      ) : null}
      {threadStatus ? <ThreadStatusLabel status={threadStatus} /> : null}
    </span>
  );
}

export function ThreadRowTrailingStatus({ thread }: { thread: SidebarThreadSummary }) {
  const gt = useGT();
  const m = useMessages();
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const environment = useEnvironment(thread.environmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isRemoteThread = thread.environmentId !== primaryEnvironmentId;
  const remoteEnvLabel = environment?.label ?? null;
  const threadEnvironmentLabel = isRemoteThread
    ? (remoteEnvLabel ?? gt({ context: "machine location" })`Remote`)
    : null;
  const remoteMachine = resolveEnvironmentMachineKind(environment?.serverConfig ?? null);
  const terminalStatus = terminalStatusFromRunningIds(runningTerminalIds, m);

  if (!terminalStatus && !isRemoteThread) {
    return null;
  }

  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      {terminalStatus ? (
        <SharedTooltipTrigger
          render={
            <span
              role="img"
              aria-label={terminalStatus.label}
              className={`inline-flex items-center justify-center ${terminalStatus.colorClass}`}
            />
          }
          label={terminalStatus.label}
        >
          <TerminalIcon
            className={`size-3 ${terminalStatus.pulse ? "motion-safe:animate-status-pulse" : ""}`}
            onAnimationStart={synchronizeTerminalPulse}
          />
        </SharedTooltipTrigger>
      ) : null}
      {isRemoteThread ? (
        <SharedTooltipTrigger
          render={
            <span
              aria-label={threadEnvironmentLabel ?? gt({ context: "machine location" })`Remote`}
              className="inline-flex items-center justify-center"
            />
          }
          label={threadEnvironmentLabel}
        >
          <EnvironmentMachineIcon kind={remoteMachine} className="size-3 text-dim-foreground" />
        </SharedTooltipTrigger>
      ) : null}
    </span>
  );
}

function settledPrHoverColorClass(state: ThreadPullRequestBadge["state"]): string {
  switch (state) {
    case "draft":
      return "group-hover/sidebar-row:text-dim-foreground";
    case "open":
      return "group-hover/sidebar-row:text-success-foreground";
    case "merged":
      return "group-hover/sidebar-row:text-merged-foreground";
    case "closed":
      return "group-hover/sidebar-row:text-error-foreground";
  }
}

// Search rows are already buttons, so this renders the sidebar badge's look without its controls.
export function ThreadSearchPullRequestNumber({
  thread,
  query,
  enabled = true,
  settled = false,
}: {
  thread: SidebarThreadSummary;
  query: string;
  enabled?: boolean;
  settled?: boolean;
}) {
  const matched = pullRequestMatchesSearchQuery(thread, query);
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(thread.environmentId);
  const linked = useLinkedThreadPullRequestWithSupport(
    thread.environmentId,
    thread.linkedPullRequest,
    enabled && matched,
    thread.pullRequests,
    thread.branchPullRequest,
    thread.projectId,
    supportsMultiplePullRequests,
  );
  const m = useMessages();
  const badge = useSharedThreadPullRequestBadge(
    thread.environmentId,
    thread.projectId,
    matched && supportsMultiplePullRequests ? thread.pullRequests : undefined,
  );
  if (!matched) return null;
  const current = supportsMultiplePullRequests
    ? resolveThreadCurrentPullRequestLink(thread.pullRequests)
    : null;
  const pr = linked?.pr ?? null;
  // Stored references already carry a number, so the badge shows before PR details load.
  const stored =
    current ??
    [thread.linkedPullRequest, thread.branchPullRequest].find(
      (reference) =>
        reference != null && pullRequestMatchesSearchQuery({ linkedPullRequest: reference }, query),
    );
  const presentation = resolveThreadPullRequestBadgePresentation(
    {
      badge,
      number: pr?.number ?? stored?.number,
      url: pr?.url ?? stored?.url,
      status: prStatusIndicator(pr, linked?.sourceControlProvider, m),
    },
    m,
  );
  if (presentation === null) return null;
  const aggregate = badge !== null && (badge.kind === "stack" || badge.others > 0);
  const state = aggregate
    ? badge.state
    : pr === null
      ? null
      : pr.state === "open" && pr.isDraft
        ? "draft"
        : pr.state;
  return (
    <span
      aria-label={presentation.label}
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 text-meta tabular-nums",
        settled
          ? cn("text-secondary-label transition-colors", state && settledPrHoverColorClass(state))
          : presentation.toneClassName,
      )}
    >
      {pr?.number !== undefined || stored?.number !== undefined ? (
        <>
          <span className="font-mono">#{pr?.number ?? stored?.number}</span>
          {presentation.more > 0 ? <span className="opacity-60">+{presentation.more}</span> : null}
        </>
      ) : (
        <>
          <presentation.Icon aria-hidden className="size-3 shrink-0 text-current" />
          <span>{presentation.text}</span>
        </>
      )}
    </span>
  );
}

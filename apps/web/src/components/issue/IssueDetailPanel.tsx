import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { resolveChangeRequestLinkTarget } from "@t3tools/client-runtime/change-request-links";
import { issueEventSentence, issueWriteAccess } from "@t3tools/client-runtime/issue-presentation";
import {
  issueLinkedPullRequestTarget,
  issueReferenceCompatible,
  issueReferenceHost,
} from "@t3tools/client-runtime/issue-links";
import { createIssueCommentPager } from "@t3tools/client-runtime/state/issues";
import { parseUrl } from "@t3tools/shared/url";
import {
  issueAssigneeHeld,
  issueAssigneesAfterPicks,
  issueLabelsAfterPicks,
  issuePicksAfterFailedWrite,
  issuePicksFor,
  issueWriteAfterPicks,
  matchingIssueLabels,
  noIssuePicks,
} from "@t3tools/client-runtime/issue-selection";
import { isSelected, toggleSelection } from "@t3tools/client-runtime/pull-request-selection";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  IssueAssigneeCandidate,
  IssueComment,
  IssueDetail,
  IssueEvent,
  IssueEventReference,
  IssueLabelCandidate,
  IssueLinkedPullRequest,
  IssueListEntry,
  IssueReaction,
  IssueRef,
  PullRequestRef,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  CheckIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  TagIcon,
  UserPlusIcon,
  UsersIcon,
} from "lucide-react";
import DocumentPages from "../files/DocumentPages";
import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { msg, T, useGT, useMessages } from "gt-react";
import { flushSync } from "react-dom";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { preloadPullRequestDetailPanel } from "~/components/chat/rightPanelSurfacePreload";

import { issueEnvironment, refreshIssueLists } from "~/state/issues";
import { useProjects } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useOpenLink } from "~/browser/useOpenLink";
import { useAtomCommand } from "~/state/use-atom-command";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { useClientSettings } from "~/hooks/useSettings";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { LRUCache } from "~/lib/lruCache";
import { PullRequestMetaRow, PullRequestSection } from "../pullRequest/PullRequestSummaryTab";
import { holdScrollTop } from "../pullRequest/holdLinkedNodeInView";
import { toastManager } from "../ui/toast";
import { PullRequestCandidatePicker } from "../pullRequest/PullRequestCandidatePicker";
import { PullRequestCommentBody } from "../pullRequest/PullRequestCommentBody";
import { PullRequestDetailTitleRow } from "../pullRequest/PullRequestDetailLayout";
import { PullRequestEditButton } from "../pullRequest/PullRequestEditButton";
import {
  PullRequestMarkdown,
  PullRequestMarkdownContext,
  PullRequestMarkdownPanelContext,
} from "../pullRequest/PullRequestMarkdown";
import { PullRequestMarkdownEditor } from "../pullRequest/PullRequestMarkdownEditor";
import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { pullRequestLabelColor } from "../pullRequest/pullRequestList.logic";
import {
  PullRequestActorLabel,
  PullRequestLabelChip,
  PullRequestMetaLine,
  PullRequestStateGlyph,
} from "../pullRequest/pullRequestPresentation";
import { IssueCommentComposer } from "./IssueCommentComposer";
import { IssueDetailGhost } from "./IssueDetailGhost";
import { IssueThreadLinks } from "./IssueThreadLinks";
import { BotIssueHandoffActions } from "../bot/BotIssueHandoffActions";
import { WorkflowRunsAbout } from "../workflows/WorkflowRunsAbout";
import { ReactionBar } from "../pullRequest/PullRequestReactions";
import { PullRequestsUnavailableState } from "../pullRequest/PullRequestsUnavailableState";
import { issueTrackerPresentation, issueStatePresentation } from "./issuePresentation";

function IssueReactionBar({
  reactions,
  canReact,
  subjectId,
  environmentId,
  reference,
}: {
  reactions: ReadonlyArray<IssueReaction>;
  canReact: boolean;
  subjectId?: string | undefined;
  environmentId: EnvironmentId;
  reference: IssueRef;
}) {
  const react = useAtomCommand(issueEnvironment.react, { reportFailure: false });
  return (
    <ReactionBar
      reactions={reactions}
      canReact={canReact}
      onReact={async (content, reacted) => {
        const result = await react({
          environmentId,
          input: {
            ...reference,
            ...(subjectId === undefined ? {} : { subjectId }),
            content,
            reacted,
          },
        });
        return result._tag !== "Failure";
      }}
    />
  );
}

function IssueLabelPicker({
  environmentId,
  reference,
  detail,
  allowed,
  disabledReason,
}: {
  environmentId: EnvironmentId;
  reference: IssueRef;
  detail: IssueDetail;
  allowed: boolean;
  disabledReason: string;
}) {
  const m = useMessages();
  const t = useUiTranslation();
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [picks, setPicks] = useState(noIssuePicks<IssueLabelCandidate>);
  const current = issuePicksFor(picks, detail, open);
  const draft = current.draft;
  const candidatesQuery = useEnvironmentQuery(
    open ? issueEnvironment.candidates({ environmentId, input: reference }) : null,
  );
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const applied = new Set(detail.labels.map((label) => label.name));
  const candidates = matchingIssueLabels(candidatesQuery.data?.labels ?? [], query);
  const onOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      // Picks made against an older read are not this picker's any more.
      setPicks(issuePicksFor(picks, detail, false));
      return;
    }
    const labels = issueWriteAfterPicks(
      issueLabelsAfterPicks(detail, draft),
      detail.labels.map((label) => label.name),
      current.written,
    );
    if (labels === null) return;
    const sent = { ...current, written: labels };
    setPicks(sent);
    void update({ environmentId, input: { ...reference, labels } }).then((result) => {
      if (result._tag !== "Failure") {
        refreshIssueLists(environmentId);
        return;
      }
      setPicks((latest) => issuePicksAfterFailedWrite(latest, sent));
      toastManager.add({
        type: "error",
        title: m(msg("Could not change labels")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The tracker refused it.")),
        ),
      });
    });
  };
  return (
    <PullRequestCandidatePicker
      icon={<TagIcon className="size-3.5" />}
      label={t("Change labels")}
      allowed={allowed}
      disabledReason={disabledReason}
      open={open}
      onOpenChange={onOpenChange}
      query={query}
      onQueryChange={setQuery}
      searchLabel={gt`Search labels`}
      isPending={candidatesQuery.isPending && candidatesQuery.data === null}
      error={candidatesQuery.data === null ? candidatesQuery.error : null}
      candidates={candidates}
      emptyLabel={gt`This tracker has no labels.`}
      noMatchLabel={gt`No label matches that.`}
      errorLabel={gt`The labels could not be read.`}
      truncated={candidatesQuery.data?.truncated === true}
      truncatedLabel={gt`More labels exist than are listed here.`}
      candidateKey={(candidate) => candidate.name}
      onSelect={(candidate) =>
        setPicks({
          ...current,
          draft: toggleSelection(draft, candidate.name, candidate, applied.has(candidate.name)),
        })
      }
    >
      {(candidate) => {
        const dot = pullRequestLabelColor(candidate.color);
        return (
          <>
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-full bg-muted-foreground"
              {...(dot ? { style: { backgroundColor: dot } } : {})}
            />
            <span className="min-w-0 flex-1 truncate">
              {candidate.name}
              {candidate.description ? (
                <span className="text-muted-foreground"> · {candidate.description}</span>
              ) : null}
            </span>
            {isSelected(draft, candidate.name, applied.has(candidate.name)) ? (
              <CheckIcon aria-label={t("Applied")} className="size-3.5 shrink-0" />
            ) : null}
          </>
        );
      }}
    </PullRequestCandidatePicker>
  );
}

function IssueAssigneePicker({
  environmentId,
  reference,
  detail,
  allowed,
  disabledReason,
}: {
  environmentId: EnvironmentId;
  reference: IssueRef;
  detail: IssueDetail;
  allowed: boolean;
  disabledReason: string;
}) {
  const m = useMessages();
  const t = useUiTranslation();
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [picks, setPicks] = useState(noIssuePicks<IssueAssigneeCandidate>);
  const current = issuePicksFor(picks, detail, open);
  const draft = current.draft;
  const candidatesQuery = useEnvironmentQuery(
    open ? issueEnvironment.candidates({ environmentId, input: reference }) : null,
  );
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const needle = query.trim().toLowerCase();
  const candidates = (candidatesQuery.data?.assignees ?? []).filter(
    (candidate) =>
      needle.length === 0 ||
      candidate.login.toLowerCase().includes(needle) ||
      (candidate.name ?? "").toLowerCase().includes(needle),
  );
  const onOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      // Picks made against an older read are not this picker's any more.
      setPicks(issuePicksFor(picks, detail, false));
      return;
    }
    const assignees = issueWriteAfterPicks(
      issueAssigneesAfterPicks(detail, draft),
      detail.assignees.map((actor) => actor.login),
      current.written,
    );
    if (assignees === null) return;
    const sent = { ...current, written: assignees };
    setPicks(sent);
    void update({ environmentId, input: { ...reference, assignees } }).then((result) => {
      if (result._tag !== "Failure") {
        refreshIssueLists(environmentId);
        return;
      }
      setPicks((latest) => issuePicksAfterFailedWrite(latest, sent));
      toastManager.add({
        type: "error",
        title: m(msg("Could not change assignees")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The tracker refused it.")),
        ),
      });
    });
  };
  return (
    <PullRequestCandidatePicker
      icon={<UserPlusIcon className="size-3.5" />}
      label={t("Change assignees")}
      allowed={allowed}
      disabledReason={disabledReason}
      open={open}
      onOpenChange={onOpenChange}
      query={query}
      onQueryChange={setQuery}
      searchLabel={gt`Search people`}
      isPending={candidatesQuery.isPending && candidatesQuery.data === null}
      error={candidatesQuery.data === null ? candidatesQuery.error : null}
      candidates={candidates}
      emptyLabel={gt`Nobody can be assigned here.`}
      noMatchLabel={gt`Nobody matches that.`}
      errorLabel={gt`The people could not be read.`}
      truncated={candidatesQuery.data?.truncated === true}
      truncatedLabel={gt`More people exist than are listed here.`}
      candidateKey={(candidate) => candidate.id}
      onSelect={(candidate) =>
        setPicks({
          ...current,
          draft: toggleSelection(
            draft,
            candidate.id,
            candidate,
            issueAssigneeHeld(detail, candidate),
          ),
        })
      }
    >
      {(candidate) => (
        <>
          <PullRequestActorLabel actor={candidate} tooltip={false} className="min-w-0 flex-1" />
          {isSelected(draft, candidate.id, issueAssigneeHeld(detail, candidate)) ? (
            <CheckIcon aria-label={t("Assigned")} className="size-3.5 shrink-0" />
          ) : null}
        </>
      )}
    </PullRequestCandidatePicker>
  );
}

type TimelineItem =
  | { kind: "comment"; at: string; comment: IssueComment }
  | { kind: "event"; at: string; event: IssueEvent };

function LinkedPullRequestRow({
  link,
  scope,
  onSelect,
}: {
  link: IssueLinkedPullRequest;
  /** The issue's own repository, left off a pull request that lives in it. */
  scope: string;
  onSelect: (() => void) | null;
}) {
  const body = (
    <>
      <PullRequestStateGlyph state={link.state} isDraft={link.isDraft} />
      <span className="min-w-0 flex-1 truncate text-sm" dir={textDirection(link.title)}>
        {link.title}
      </span>
      <PullRequestMetaLine className="shrink-0 text-xs text-muted-foreground">
        {link.closesIssue ? (
          <span>
            <T>Closes this issue</T>
          </span>
        ) : null}
        <span className="tabular-nums">
          {link.repository.toLowerCase() === scope.toLowerCase() ? "" : link.repository}#
          {link.number}
        </span>
      </PullRequestMetaLine>
    </>
  );
  const className =
    "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent";
  return onSelect ? (
    <button
      type="button"
      className={className}
      onPointerEnter={preloadPullRequestDetailPanel}
      onFocus={preloadPullRequestDetailPanel}
      onClick={onSelect}
    >
      {body}
    </button>
  ) : (
    <a href={link.url} target="_blank" rel="noopener noreferrer" className={className}>
      {body}
    </a>
  );
}

/** The sentence for an event, its source shown as a link where the tracker named one. */
function IssueEventText({
  event,
  sentence,
  onOpen,
}: {
  event: IssueEvent;
  sentence: string;
  /** Opens the source beside this issue, and says whether it did; if not, the link goes to the host. */
  onOpen: (source: IssueEventReference) => boolean;
}) {
  const source = event.reference;
  const at = event.detail === null ? -1 : sentence.indexOf(event.detail);
  if (source === undefined || event.detail === null || at < 0) return <span>{sentence}</span>;
  return (
    <span>
      {sentence.slice(0, at)}
      <InlineButton
        tone="muted"
        render={<a href={source.url} target="_blank" rel="noopener noreferrer" />}
        onPointerEnter={source.kind === "pull-request" ? preloadPullRequestDetailPanel : undefined}
        onFocus={source.kind === "pull-request" ? preloadPullRequestDetailPanel : undefined}
        onClick={(click) => {
          if (!click.metaKey && !click.ctrlKey && onOpen(source)) click.preventDefault();
        }}
      >
        {event.detail}
      </InlineButton>
      {sentence.slice(at + event.detail.length)}
    </span>
  );
}

const issueScrollPositions = new LRUCache<number>(128, 64 * 1024);

type IssueDetailPanelProps = {
  renderSupplement?: ((detail: IssueDetail) => ReactNode) | undefined;
  onIssueChanged?: (() => void) | undefined;
  environmentId: EnvironmentId;
  reference: IssueRef;
  /** The list row this issue was opened from, shown until the detail arrives. */
  listEntry?: IssueListEntry | null;
  threadRef?: ScopedThreadRef | null;
  /** Opens a linked change request beside this one; absent, the link goes to the host. */
  onSelectPullRequest?:
    | ((reference: PullRequestRef & { readonly url: string }) => void)
    | undefined;
  /** Opens a referenced issue beside this one; absent, the link goes to the host. */
  onSelectIssue?: ((reference: IssueRef & { readonly url: string }) => void) | undefined;
};

export function IssueLinkUnavailable({ url }: { url?: string | undefined }) {
  const gt = useGT();
  const protocol = url ? parseUrl(url)?.protocol : undefined;
  return (
    <PullRequestsUnavailableState
      title={gt`Issues unavailable`}
      error={gt`Update this environment's T3 Code server to browse issues.`}
      {...(url && (protocol === "https:" || protocol === "http:")
        ? { host: { url, openLabel: gt`Open in browser`, threadRef: null } }
        : {})}
    />
  );
}

export function IssueDetailPanel(props: IssueDetailPanelProps) {
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  if (!issueReferenceCompatible(props.reference, config?.environment.capabilities))
    return <IssueLinkUnavailable url={props.reference.url} />;
  return <IssueDetailContent {...props} />;
}

function IssueDetailContent({
  environmentId,
  reference: rawReference,
  threadRef = null,
  listEntry = null,
  onSelectPullRequest,
  onSelectIssue,
  renderSupplement,
  onIssueChanged,
}: IssueDetailPanelProps) {
  const referenceHost = issueReferenceHost(
    rawReference.tracker,
    rawReference.host,
    rawReference.url,
  );
  const reference =
    referenceHost === undefined || referenceHost === rawReference.host
      ? rawReference
      : { ...rawReference, host: referenceHost };
  const t = useUiTranslation();
  const language = useClientSettings((settings) => settings.uiLanguage);
  const gt = useGT();
  const messages = useMessages();
  const detailAtom = issueEnvironment.detail({ environmentId, input: reference });
  const detailQuery = useEnvironmentQuery(detailAtom);
  const registry = useContext(RegistryContext);
  const [pager] = useState(() => createIssueCommentPager(detailAtom));
  const { comments, nextCursor, loadingOlder, canLoadOlder } = useAtomValue(pager.view);
  const detail = detailQuery.data;
  const canWrite = useAtomValue(issueEnvironment.comment.permissionAtom(environmentId));
  const projects = useProjects();
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const cwd =
    projects.find((p) => p.environmentId === environmentId && p.id === reference.projectId)
      ?.workspaceRoot ?? "";

  const loadComments = useAtomCommand(issueEnvironment.comments, { reportFailure: false });
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const setState = useAtomCommand(issueEnvironment.setState, { reportFailure: false });
  const openLink = useOpenLink(threadRef);
  const [editing, setEditing] = useState<"title" | "body" | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [changingState, setChangingState] = useState(false);
  const listPanelRef = useContext(PullRequestMarkdownPanelContext);
  const panelRef = threadRef ?? listPanelRef;
  const scrollKey =
    detail === null
      ? null
      : JSON.stringify([
          panelRef.environmentId,
          panelRef.threadId,
          environmentId,
          reference.projectId,
          detail.url,
        ]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const restoringScroll = useRef(false);
  const editTitleButtonRef = useRef<HTMLButtonElement>(null);
  const titleFormRef = useRef<HTMLFormElement>(null);
  const editDescriptionButtonRef = useRef<HTMLButtonElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores the issue scroller before paint, including when detail loads after a remount
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (scrollKey === null || scroller === null) return;
    const scrollTop = issueScrollPositions.get(scrollKey) ?? 0;
    if (scrollTop === 0) return;
    restoringScroll.current = true;
    return holdScrollTop(scroller, scrollTop, () => {
      restoringScroll.current = false;
    });
  }, [scrollKey]);

  if (detail === null) {
    if (detailQuery.error !== null && !detailQuery.isPending) {
      return (
        <PullRequestsUnavailableState
          title={t("Could not load this issue")}
          error={detailQuery.error}
          onRetry={detailQuery.refresh}
        />
      );
    }
    return <IssueDetailGhost seed={listEntry} />;
  }

  const markdownContext = {
    extensions: { mediaPage: { provider: detail.tracker, url: detail.url } },
    lineBreaks: false,
    threadRef,
    repository: null,
  };

  const timeline: ReadonlyArray<TimelineItem> = [
    ...comments.map((c): TimelineItem => ({ kind: "comment", at: c.createdAt, comment: c })),
    ...detail.events.map((e): TimelineItem => ({ kind: "event", at: e.createdAt, event: e })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  const access = issueWriteAccess(detail, canWrite, messages);
  const { blocked } = access;
  const canComment = access.comment;
  const canEdit = access.edit;
  const canLabel = access.labels;
  const canAssign = access.assignees;
  const canReact = access.react;
  const otherStates = access.states;
  const tracker = issueTrackerPresentation(detail.tracker);
  const currentState = issueStatePresentation(detail.state);

  const resolveLinkedPullRequest = (
    source: Pick<IssueLinkedPullRequest, "url" | "repository" | "number">,
  ) => {
    const target = issueLinkedPullRequestTarget(reference, source);
    if (!onSelectPullRequest || !target) return null;
    const supportsWebTargets =
      serverConfig?.environment.capabilities.pullRequestWebTargets === true;
    const resolved = resolveChangeRequestLinkTarget({
      url: target.url,
      projects,
      configLoaded: () => serverConfig !== null,
      environmentId,
      projectId: reference.projectId,
      lendHostProject: supportsWebTargets && reference.tracker !== "linear",
      supportsWebTargets: () => supportsWebTargets,
    });
    return resolved === null ? null : { ...target, projectId: resolved.project.id };
  };
  const openLinkedPullRequest = (
    source: Pick<IssueLinkedPullRequest, "url" | "repository" | "number">,
  ) => {
    const target = resolveLinkedPullRequest(source);
    if (target === null || !onSelectPullRequest) return false;
    onSelectPullRequest(target);
    return true;
  };
  const openEventSource = (source: IssueEventReference) => {
    if (source.kind === "pull-request") return openLinkedPullRequest(source);
    if (!onSelectIssue) return false;
    const host = issueReferenceHost(
      reference.tracker,
      reference.tracker === "github" ? undefined : reference.host,
      source.url,
    );
    onSelectIssue({
      projectId: reference.projectId,
      tracker: reference.tracker,
      ...(host ? { host } : {}),
      scope: source.repository,
      key: String(source.number),
      url: source.url,
    });
    return true;
  };

  const loadOlder = async () => {
    const failure = await pager.loadOlder(registry, (cursor) =>
      loadComments({ environmentId, input: { ...reference, cursor } }),
    );
    if (failure) {
      toastManager.add({ type: "error", title: messages(msg("Older comments could not be read")) });
    }
  };

  const cancelEditing = (target: "title" | "body") => {
    flushSync(() => setEditing(null));
    if (target === "title") {
      editTitleButtonRef.current?.focus({ preventScroll: true });
      return;
    }
    editDescriptionButtonRef.current?.focus({ preventScroll: true });
  };

  const save = async (patch: { title?: string; body?: string }) => {
    setSaving(true);
    const result = await update({ environmentId, input: { ...reference, ...patch } });
    setSaving(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: messages(msg("The issue could not be updated")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          messages(msg("The tracker refused it.")),
        ),
      });
      return;
    }
    refreshIssueLists(environmentId);
    onIssueChanged?.();
    // The disabled input drops focus to body while saving; don't steal it if the user moved on.
    const active = document.activeElement;
    const focusHeld = active === document.body || titleFormRef.current?.contains(active) === true;
    if (patch.title !== undefined && focusHeld) cancelEditing("title");
    else setEditing(null);
  };

  const moveTo = async (state: string) => {
    if (changingState) return;
    setChangingState(true);
    const result = await setState({
      environmentId,
      input: { ...reference, state },
    });
    setChangingState(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: messages(msg("The state could not be changed")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          messages(msg("The tracker refused it.")),
        ),
      });
      return;
    }
    refreshIssueLists(environmentId);
    onIssueChanged?.();
  };

  const currentStateIcon = (
    <currentState.Icon
      aria-hidden
      className={cn("size-3.5 shrink-0", currentState.toneClassName)}
    />
  );
  const stateControl: ReactNode =
    otherStates.length > 0 ? (
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="xs"
              variant="outline"
              aria-label={t("Issue state, {state}", { state: currentState.label })}
              disabled={changingState}
            />
          }
        >
          {currentStateIcon}
          {currentState.label}
          <ChevronDownIcon aria-hidden className="size-3" />
        </MenuTrigger>
        <MenuPopup align="end">
          {otherStates.map((state) => {
            const presentation = issueStatePresentation(state);
            return (
              <MenuItem key={state.name} onClick={() => void moveTo(state.name)}>
                <presentation.Icon
                  aria-hidden
                  className={cn("size-3.5 shrink-0", presentation.toneClassName)}
                />
                {state.name}
              </MenuItem>
            );
          })}
        </MenuPopup>
      </Menu>
    ) : (
      <span className="flex shrink-0 items-center gap-1 font-medium">
        {currentStateIcon}
        {currentState.label}
      </span>
    );

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div
        ref={scrollRef}
        onScroll={(event) => {
          if (scrollKey !== null && !restoringScroll.current) {
            issueScrollPositions.set(
              scrollKey,
              event.currentTarget.scrollTop,
              8 + scrollKey.length * 2,
            );
          }
        }}
        className={cn(
          "min-h-0 flex-1 overflow-y-auto",
          // Room for the floating composer, so the last comment can scroll clear of it.
          detail.capabilities.comment && "pb-32",
        )}
        data-pull-request-summary-scroll
      >
        <div className="px-4 pt-2.5 pb-1">
          <PullRequestDetailTitleRow className="h-7 gap-1 text-sm sm:text-xs">
            <span className="min-w-0 truncate font-medium text-muted-foreground">
              {detail.scope}
            </span>
            <InlineButton
              className={cn("shrink-0 font-medium", currentState.toneClassName)}
              aria-label={t("Open {key} on {tracker}", {
                key: detail.displayKey,
                tracker: tracker.providerName,
              })}
              render={<a href={detail.url} target="_blank" rel="noopener noreferrer" />}
              onClick={(event) => {
                event.preventDefault();
                void openLink(detail.url, { event }).catch(console.error);
              }}
            >
              {detail.displayKey}
              <ExternalLinkIcon aria-hidden className="size-2.5" />
            </InlineButton>
            <span className="flex-1" />
            {stateControl}
            <IssueThreadLinks
              key={`${environmentId}:${detail.url}`}
              environmentId={environmentId}
              reference={{ ...reference, host: reference.host ?? detail.host }}
              issue={detail}
              threadRef={threadRef}
            />
            <BotIssueHandoffActions
              environmentId={environmentId}
              provider={reference.tracker}
              issueId={detail.displayKey}
              url={detail.url}
              title={detail.title}
            />
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("Refresh issue")}
              disabled={detailQuery.isPending}
              onClick={() =>
                void pager.refresh(registry, () => {
                  issueEnvironment.oweDetailRefresh(registry, { environmentId, input: reference });
                  return executeAtomQuery(registry, detailAtom, {
                    refresh: true,
                    reportFailure: false,
                  });
                })
              }
            >
              <RefreshIcon size="sm" refreshing={detailQuery.isPending} />
            </Button>
          </PullRequestDetailTitleRow>

          {detailQuery.error !== null && !detailQuery.isPending ? (
            <div className="mt-2">
              <Alert variant="error">
                <AlertTitle>{gt`Could not refresh this issue`}</AlertTitle>
                <AlertDescription>{detailQuery.error}</AlertDescription>
              </Alert>
            </div>
          ) : null}

          {editing === "title" ? (
            <form
              ref={titleFormRef}
              className="mt-1 flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                const next = titleDraft.trim();
                if (next.length > 0 && next !== detail.title) void save({ title: next });
                else cancelEditing("title");
              }}
            >
              <Input
                autoFocus
                aria-label={t("Issue title")}
                dir={textDirection(titleDraft) ?? "auto"}
                value={titleDraft}
                disabled={saving}
                onChange={(event) => setTitleDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  event.preventDefault();
                  event.stopPropagation();
                  cancelEditing("title");
                }}
              />
              <Button type="submit" size="sm" disabled={saving}>
                {t("Save")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={saving}
                onClick={() => cancelEditing("title")}
              >
                {t("Cancel")}
              </Button>
            </form>
          ) : (
            <PullRequestDetailTitleRow className="group mt-1 gap-1">
              <h2
                data-privacy="title"
                className="min-w-0 flex-1 text-base font-semibold leading-snug"
                dir={textDirection(detail.title)}
              >
                {detail.title}
              </h2>
              {canEdit ? (
                <PullRequestEditButton
                  ref={editTitleButtonRef}
                  aria-label={t("Edit title")}
                  onClick={() => {
                    setTitleDraft(detail.title);
                    setEditing("title");
                  }}
                />
              ) : null}
            </PullRequestDetailTitleRow>
          )}

          <PullRequestMetaLine className="mt-2 min-h-5 text-xs text-muted-foreground">
            {detail.author ? <PullRequestActorLabel actor={detail.author} /> : null}
            {detail.createdAt ? (
              <span>
                {t("opened {time}", {
                  time: formatRelativeTimeLabel(detail.createdAt, undefined, language),
                })}
              </span>
            ) : null}
            {detail.closedAt ? (
              <span>
                {t("closed {time}", {
                  time: formatRelativeTimeLabel(detail.closedAt, undefined, language),
                })}
              </span>
            ) : null}
            {detail.writable ? null : <span>{t("Read-only")}</span>}
          </PullRequestMetaLine>

          <WorkflowRunsAbout
            item={{
              subject: detail.url,
              issue: { ...reference, host: reference.host ?? detail.host },
            }}
          />
        </div>

        <PullRequestSection
          key={`description:${detail.url}`}
          openKey={`${scrollKey}:description`}
          title={t("Description")}
          keepMounted
          actions={
            canEdit && editing !== "body" ? (
              <PullRequestEditButton
                ref={editDescriptionButtonRef}
                aria-label={t("Edit description")}
                onClick={() => setEditing("body")}
              />
            ) : null
          }
        >
          <div className="flex flex-col gap-2">
            {editing === "body" ? (
              <PullRequestMarkdownEditor
                value={detail.body}
                cwd={cwd}
                environmentId={environmentId}
                threadRef={threadRef}
                label={t("Description")}
                completionScope={null}
                saving={saving}
                allowEmpty
                onSave={(next) => void save({ body: next })}
                onCancel={() => cancelEditing("body")}
              />
            ) : detail.bodyFormat === "html" ? (
              <div data-privacy="message">
                <DocumentPages html={detail.body} name={detail.title} output flush />
              </div>
            ) : (
              <div data-privacy={detail.body.trim().length > 0 ? "message" : undefined}>
                <PullRequestMarkdownContext value={markdownContext}>
                  <PullRequestMarkdown
                    text={
                      detail.body.trim().length > 0 ? detail.body : t("_No description provided._")
                    }
                    cwd={cwd}
                    environmentId={environmentId}
                    threadRef={threadRef}
                  />
                </PullRequestMarkdownContext>
              </div>
            )}
            {detail.reactions !== undefined ? (
              <IssueReactionBar
                reactions={detail.reactions}
                canReact={canReact}
                environmentId={environmentId}
                reference={reference}
              />
            ) : null}
          </div>
        </PullRequestSection>

        {renderSupplement?.(detail)}
        {detail.capabilities.labels ||
        detail.labels.length > 0 ||
        detail.capabilities.assignees ||
        detail.assignees.length > 0 ? (
          <div className="space-y-2 px-4 pb-3">
            {detail.capabilities.labels || detail.labels.length > 0 ? (
              <PullRequestMetaRow icon={<TagIcon className="size-3.5" />} label={t("Labels")}>
                <span className="flex min-w-0 flex-wrap items-center gap-1">
                  {detail.labels.length === 0 ? (
                    <span className="text-muted-foreground">{t("None")}</span>
                  ) : (
                    detail.labels.map((label) => (
                      <PullRequestLabelChip
                        key={label.name}
                        label={label}
                        size="default"
                        className="max-w-48"
                      />
                    ))
                  )}
                  {detail.capabilities.labels ? (
                    <IssueLabelPicker
                      environmentId={environmentId}
                      reference={reference}
                      detail={detail}
                      allowed={canLabel}
                      disabledReason={
                        blocked ?? t("Changing labels needs triage access on this tracker.")
                      }
                    />
                  ) : null}
                </span>
              </PullRequestMetaRow>
            ) : null}
            {detail.capabilities.assignees || detail.assignees.length > 0 ? (
              <PullRequestMetaRow icon={<UsersIcon className="size-3.5" />} label={t("Assignees")}>
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {detail.assignees.length === 0 ? (
                    <span className="text-muted-foreground">{t("None")}</span>
                  ) : (
                    detail.assignees.map((actor) => (
                      <PullRequestActorLabel key={actor.login} actor={actor} />
                    ))
                  )}
                  {detail.capabilities.assignees ? (
                    <IssueAssigneePicker
                      environmentId={environmentId}
                      reference={reference}
                      detail={detail}
                      allowed={canAssign}
                      disabledReason={
                        blocked ?? t("Changing assignees needs triage access on this tracker.")
                      }
                    />
                  ) : null}
                </span>
              </PullRequestMetaRow>
            ) : null}
          </div>
        ) : null}
        {detail.linkedPullRequests.length > 0 ? (
          <PullRequestSection
            key={`linked:${detail.url}`}
            openKey={`${scrollKey}:linked`}
            title={t("Linked pull requests")}
          >
            <div className="flex flex-col gap-1">
              {detail.linkedPullRequests.map((link) => {
                const target = resolveLinkedPullRequest(link);
                return (
                  <LinkedPullRequestRow
                    key={link.url}
                    link={link}
                    scope={detail.scope}
                    onSelect={
                      target && onSelectPullRequest ? () => onSelectPullRequest(target) : null
                    }
                  />
                );
              })}
            </div>
          </PullRequestSection>
        ) : null}

        {detail.capabilities.comment ||
        detail.capabilities.events ||
        timeline.length > 0 ||
        nextCursor !== null ? (
          <PullRequestSection
            key={`activity:${detail.url}`}
            openKey={`${scrollKey}:activity`}
            title={
              detail.commentCount > 0
                ? t("Activity ({count})", { count: detail.commentCount })
                : t("Activity")
            }
          >
            <div className="flex flex-col gap-3">
              {nextCursor !== null ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="self-start"
                  disabled={!canLoadOlder}
                  onClick={() => void loadOlder()}
                >
                  {loadingOlder ? gt`Loading…` : t("Load older comments")}
                </Button>
              ) : null}
              {timeline.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t("Nothing has happened here yet.")}
                </p>
              ) : null}
              {timeline.map((item) =>
                item.kind === "comment" ? (
                  <article
                    key={`c:${item.comment.id}`}
                    className="flex flex-col gap-2 rounded-lg border border-border/60 p-3"
                  >
                    <h3>
                      <PullRequestMetaLine className="text-xs text-muted-foreground">
                        <PullRequestActorLabel actor={item.comment.author} />
                        {item.comment.url ? (
                          <InlineButton
                            tone="muted"
                            render={
                              <a
                                href={item.comment.url}
                                target="_blank"
                                rel="noopener noreferrer"
                              />
                            }
                            onClick={(event) => {
                              event.preventDefault();
                              void openLink(item.comment.url!, { event }).catch(console.error);
                            }}
                          >
                            {formatRelativeTimeLabel(item.comment.createdAt, undefined, language)}
                          </InlineButton>
                        ) : (
                          <span>
                            {formatRelativeTimeLabel(item.comment.createdAt, undefined, language)}
                          </span>
                        )}
                      </PullRequestMetaLine>
                    </h3>
                    <PullRequestMarkdownContext value={markdownContext}>
                      <PullRequestCommentBody
                        expandedKey={`${scrollKey}:${item.comment.id}`}
                        text={item.comment.body}
                        cwd={cwd}
                        environmentId={environmentId}
                        threadRef={threadRef}
                      />
                    </PullRequestMarkdownContext>
                    {item.comment.reactions !== undefined ? (
                      <IssueReactionBar
                        reactions={item.comment.reactions}
                        canReact={canReact}
                        subjectId={item.comment.id}
                        environmentId={environmentId}
                        reference={reference}
                      />
                    ) : null}
                  </article>
                ) : (
                  <PullRequestMetaLine
                    key={`e:${item.event.id}`}
                    className="px-1 text-xs text-muted-foreground"
                  >
                    <PullRequestActorLabel actor={item.event.actor} />
                    <IssueEventText
                      event={item.event}
                      sentence={issueEventSentence(item.event, messages)}
                      onOpen={openEventSource}
                    />
                    <span>
                      {formatRelativeTimeLabel(item.event.createdAt, undefined, language)}
                    </span>
                  </PullRequestMetaLine>
                ),
              )}
            </div>
          </PullRequestSection>
        ) : null}
      </div>

      {detail.capabilities.comment ? (
        <IssueCommentComposer
          environmentId={environmentId}
          reference={reference}
          issueUrl={detail.url}
          blocked={canComment ? null : (blocked ?? t("You cannot comment here."))}
          audiences={detail.commentAudiences === true}
        />
      ) : null}
    </div>
  );
}

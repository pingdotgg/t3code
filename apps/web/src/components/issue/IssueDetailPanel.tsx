import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { issueEventSentence, issueWriteAccess } from "@t3tools/client-runtime/issue-presentation";
import { createIssueCommentPager } from "@t3tools/client-runtime/state/issues";
import {
  issueAssigneeHeld,
  issueAssigneeSearchView,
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
  GitBranchIcon,
  TagIcon,
  UserPlusIcon,
  UsersIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { preloadPullRequestDetailPanel } from "~/components/chat/rightPanelSurfacePreload";
import { m } from "~/i18n/messages";
import { issueEnvironment, refreshIssueLists } from "~/state/issues";
import { useProjects } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useDebouncedValue } from "~/state/queries";
import { useOpenLink } from "~/browser/useOpenLink";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatBytes } from "~/lib/formatBytes";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { cn } from "~/lib/utils";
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
import { WorkflowRunsAbout } from "../workflows/WorkflowRunsAbout";
import { ReactionBar } from "../pullRequest/PullRequestReactions";
import { PullRequestsUnavailableState } from "../pullRequest/PullRequestsUnavailableState";
import { issueTrackerPresentation, issueStatePresentation } from "./issuePresentation";
import {
  NOTE_ACTION_DEADLINE_MS,
  noteChipRefFromEntry,
  noteStateChoices,
  settleWithin,
} from "./noteSelection.logic";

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
      label={gt`Change labels`}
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
              <CheckIcon
                aria-label={gt({ context: "label is applied to the issue" })`Applied`}
                className="size-3.5 shrink-0"
              />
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
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [picks, setPicks] = useState(noIssuePicks<IssueAssigneeCandidate>);
  const current = issuePicksFor(picks, detail, open);
  const draft = current.draft;
  const candidatesQuery = useEnvironmentQuery(
    open ? issueEnvironment.candidates({ environmentId, input: reference }) : null,
  );
  const debouncedQuery = useDebouncedValue(query.trim(), 250);
  const searchable = candidatesQuery.data?.assigneeSearch === true;
  const hostQuery = searchable && debouncedQuery.length > 0 ? debouncedQuery : null;
  const search = useEnvironmentQuery(
    open && hostQuery !== null
      ? issueEnvironment.candidates({ environmentId, input: { ...reference, query: hostQuery } })
      : null,
  );
  const view = issueAssigneeSearchView({
    loaded: candidatesQuery.data?.assignees ?? [],
    searchable,
    query,
    debouncedQuery,
    search,
  });
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const candidates = view.candidates;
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
      label={gt`Change assignees`}
      allowed={allowed}
      disabledReason={disabledReason}
      open={open}
      onOpenChange={onOpenChange}
      query={query}
      onQueryChange={setQuery}
      searchLabel={gt`Search people`}
      isPending={(candidatesQuery.isPending && candidatesQuery.data === null) || view.pending}
      error={candidatesQuery.data === null ? candidatesQuery.error : view.error}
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
            <CheckIcon
              aria-label={gt({ context: "person is assigned to the issue" })`Assigned`}
              className="size-3.5 shrink-0"
            />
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
      <span className="min-w-0 flex-1 truncate text-sm">{link.title}</span>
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

function NoteRepositoryRow({
  environmentId,
  reference,
  repository,
  canEdit,
}: {
  environmentId: EnvironmentId;
  reference: IssueRef;
  repository: string | undefined;
  canEdit: boolean;
}) {
  const gt = useGT();
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const write = async (next: string | null) => {
    setSaving(true);
    const result = await update({ environmentId, input: { ...reference, repository: next } });
    setSaving(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("The repository could not be changed")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The request failed.")),
        ),
      });
      return;
    }
    refreshIssueLists(environmentId);
    setDraft(null);
  };
  return (
    <PullRequestMetaRow icon={<GitBranchIcon className="size-3.5" />} label={gt("Repository")}>
      {draft === null ? (
        <span className="group flex min-w-0 items-center gap-1">
          {repository === undefined ? (
            <span className="text-muted-foreground">
              <T context="no repository">None</T>
            </span>
          ) : (
            <span className="min-w-0 truncate font-mono">{repository}</span>
          )}
          {canEdit ? (
            <PullRequestEditButton
              aria-label={gt("Edit repository")}
              onClick={() => setDraft(repository ?? "")}
            />
          ) : null}
        </span>
      ) : (
        <form
          className="flex min-w-0 flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const next = draft.trim();
            if (next === (repository ?? "")) setDraft(null);
            else void write(next.length > 0 ? next : null);
          }}
        >
          <Input
            autoFocus
            className="min-w-40 flex-1"
            aria-label={gt("Repository")}
            placeholder={gt("owner/name")}
            value={draft}
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              setDraft(null);
            }}
          />
          <Button type="submit" size="sm" disabled={saving}>
            <T>Save</T>
          </Button>
          {repository === undefined ? null : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => void write(null)}
            >
              <T>Clear</T>
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={saving}
            onClick={() => setDraft(null)}
          >
            <T>Cancel</T>
          </Button>
        </form>
      )}
    </PullRequestMetaRow>
  );
}

function NoteAttachmentList({
  files,
}: {
  files: ReadonlyArray<{ readonly name: string; readonly sizeBytes: number }>;
}) {
  if (files.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>No attachments.</T>
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-1 text-sm">
      {files.map((file) => (
        <li key={file.name} className="flex min-w-0 items-baseline gap-2">
          <span className="min-w-0 truncate">{file.name}</span>
          <span className="shrink-0 text-xs text-muted-foreground">
            {formatBytes(file.sizeBytes)}
          </span>
        </li>
      ))}
    </ul>
  );
}

const issueScrollPositions = new LRUCache<number>(128, 64 * 1024);

export function IssueDetailPanel({
  environmentId,
  reference,
  threadRef = null,
  listEntry = null,
  onSelectPullRequest,
  onSelectIssue,
}: {
  environmentId: EnvironmentId;
  reference: IssueRef;
  /** The list row this issue was opened from, shown until the detail arrives. */
  listEntry?: IssueListEntry | null;
  threadRef?: ScopedThreadRef | null;
  /** Opens a linked change request beside this one; absent, the link goes to the host. */
  onSelectPullRequest?: ((reference: PullRequestRef) => void) | undefined;
  /** Opens a referenced issue beside this one; absent, the link goes to the host. */
  onSelectIssue?: ((reference: IssueRef & { readonly url: string }) => void) | undefined;
}) {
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
          title={gt`Could not load this issue`}
          error={detailQuery.error}
          onRetry={detailQuery.refresh}
        />
      );
    }
    return <IssueDetailGhost seed={listEntry} />;
  }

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
  const currentState = issueStatePresentation(detail.state, detail.tracker);
  const note = noteChipRefFromEntry({
    environmentId,
    projectId: reference.projectId,
    tracker: detail.tracker,
    host: reference.host ?? detail.host,
    scope: detail.scope,
    key: detail.key,
    title: detail.title,
  });

  const host = reference.host === undefined ? {} : { host: reference.host };
  const openEventSource = (source: IssueEventReference) => {
    if (source.kind === "pull-request") {
      if (!onSelectPullRequest) return false;
      onSelectPullRequest({
        projectId: reference.projectId,
        ...host,
        repository: source.repository,
        number: source.number,
      });
      return true;
    }
    if (!onSelectIssue) return false;
    onSelectIssue({
      projectId: reference.projectId,
      tracker: reference.tracker,
      ...host,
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
      toastManager.add({ type: "error", title: m(msg("Older comments could not be read")) });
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
        title: m(msg("The issue could not be updated")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The tracker refused it.")),
        ),
      });
      return;
    }
    refreshIssueLists(environmentId);
    // The disabled input drops focus to body while saving; don't steal it if the user moved on.
    const active = document.activeElement;
    const focusHeld = active === document.body || titleFormRef.current?.contains(active) === true;
    if (patch.title !== undefined && focusHeld) cancelEditing("title");
    else setEditing(null);
  };

  const moveTo = async (state: string) => {
    if (changingState) return;
    setChangingState(true);
    const change = () => setState({ environmentId, input: { ...reference, state } });
    // A note's host may never answer; the shown state stays what was last confirmed either way.
    const settled =
      note === null
        ? ({ status: "ok", value: await change() } as const)
        : await settleWithin(change, NOTE_ACTION_DEADLINE_MS);
    setChangingState(false);
    let cause: unknown = null;
    if (settled.status === "ok") {
      if (settled.value._tag !== "Failure") {
        refreshIssueLists(environmentId);
        return;
      }
      cause = squashAtomCommandFailure(settled.value);
    } else if (settled.status === "failed") cause = settled.error;
    toastManager.add({
      type: "error",
      title: m(msg("The state could not be changed")),
      description:
        settled.status === "timed-out"
          ? m(msg("The server did not answer."))
          : readableFailure(cause, m(msg("The tracker refused it."))),
      ...(note === null
        ? {}
        : { actionProps: { children: m(msg("Retry")), onClick: () => void moveTo(state) } }),
    });
  };

  const currentStateIcon = (
    <currentState.Icon
      aria-hidden
      className={cn("size-3.5 shrink-0", currentState.toneClassName)}
    />
  );
  const stateChoices =
    note === null
      ? otherStates.map((state) => ({ state, reopen: false }))
      : noteStateChoices(otherStates, detail.state);
  const stateControl: ReactNode =
    otherStates.length > 0 ? (
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="xs"
              variant="outline"
              aria-label={gt`Issue state, ${{ state: currentState.label }}`}
              disabled={changingState}
            />
          }
        >
          {currentStateIcon}
          {currentState.label}
          <ChevronDownIcon aria-hidden className="size-3" />
        </MenuTrigger>
        <MenuPopup align="end">
          {stateChoices.map(({ state, reopen }) => {
            const presentation = issueStatePresentation(state, detail.tracker);
            return (
              <MenuItem key={state.name} onClick={() => void moveTo(state.name)}>
                <presentation.Icon
                  aria-hidden
                  className={cn("size-3.5 shrink-0", presentation.toneClassName)}
                />
                {reopen ? gt("Reopen") : state.name}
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
        <div className="px-4 pb-1">
          <PullRequestDetailTitleRow className="h-7 gap-1 text-sm sm:text-xs">
            <span className="min-w-0 truncate font-medium text-muted-foreground">
              {detail.scope}
            </span>
<<<<<<< HEAD
            {note === null ? (
              <InlineButton
                className={cn("shrink-0 font-medium", currentState.toneClassName)}
                aria-label={gt("Open {issue} on {provider}", {
                  issue: detail.displayKey,
                  provider: tracker.providerName,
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
            ) : (
              <span className={cn("shrink-0 font-medium", currentState.toneClassName)}>
                {detail.displayKey}
              </span>
            )}
||||||| 163c174803
            <InlineButton
              className={cn("shrink-0 font-medium", currentState.toneClassName)}
              aria-label={gt("Open {issue} on {provider}", {
                issue: detail.displayKey,
                provider: tracker.providerName,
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
=======
            <InlineButton
              className={cn("shrink-0 font-medium", currentState.toneClassName)}
              aria-label={gt`Open ${{ issue: detail.displayKey }} on ${{ provider: tracker.providerName }}`}
              render={<a href={detail.url} target="_blank" rel="noopener noreferrer" />}
              onClick={(event) => {
                event.preventDefault();
                void openLink(detail.url, { event }).catch(console.error);
              }}
            >
              {detail.displayKey}
              <ExternalLinkIcon aria-hidden className="size-2.5" />
            </InlineButton>
>>>>>>> 48308f146c
            <span className="flex-1" />
            {stateControl}
            <IssueThreadLinks
              key={`${environmentId}:${detail.url}`}
              environmentId={environmentId}
              reference={{ ...reference, host: reference.host ?? detail.host }}
              issue={detail}
              threadRef={threadRef}
            />
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Refresh issue`}
              disabled={detailQuery.isPending}
              onClick={() =>
                void pager.refresh(registry, () => {
                  issueEnvironment.oweDetailRefresh(registry, detailAtom);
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
                aria-label={gt`Issue title`}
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
                <T>Save</T>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={saving}
                onClick={() => cancelEditing("title")}
              >
                <T>Cancel</T>
              </Button>
            </form>
          ) : (
            <PullRequestDetailTitleRow className="group mt-1 gap-1">
              <h2 className="min-w-0 flex-1 text-base font-semibold leading-snug">
                {detail.title}
              </h2>
              {canEdit ? (
                <PullRequestEditButton
                  ref={editTitleButtonRef}
                  aria-label={gt`Edit title`}
                  onClick={() => {
                    setTitleDraft(detail.title);
                    setEditing("title");
                  }}
                />
              ) : null}
            </PullRequestDetailTitleRow>
          )}

          <PullRequestMetaLine className="mt-2 min-h-5 text-xs text-muted-foreground">
            {note === null ? <PullRequestActorLabel actor={detail.author} /> : null}
            <span>
              <T>
                opened <Var>{formatRelativeTimeLabel(detail.createdAt, undefined, messages)}</Var>
              </T>
            </span>
            {detail.closedAt ? (
              <span>
                <T>
                  closed <Var>{formatRelativeTimeLabel(detail.closedAt, undefined, messages)}</Var>
                </T>
              </span>
            ) : null}
            {detail.writable ? null : (
              <span>
                <T>Read-only</T>
              </span>
            )}
          </PullRequestMetaLine>

          {note === null ? (
            <WorkflowRunsAbout
              environmentId={environmentId}
              item={{
                subject: detail.url,
                issue: { ...reference, host: reference.host ?? detail.host },
              }}
            />
          ) : null}

          <div className="mt-4 space-y-2">
            <PullRequestMetaRow icon={<TagIcon className="size-3.5" />} label={gt`Labels`}>
              <span className="flex min-w-0 flex-wrap items-center gap-1">
                {detail.labels.length === 0 ? (
                  <span className="text-muted-foreground">
                    <T context="no labels">None</T>
                  </span>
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
                      blocked ?? gt`Changing labels needs triage access on this tracker.`
                    }
                  />
                ) : null}
              </span>
            </PullRequestMetaRow>
<<<<<<< HEAD
            {note === null ? (
              <PullRequestMetaRow icon={<UsersIcon className="size-3.5" />} label={gt("Assignees")}>
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {detail.assignees.length === 0 ? (
                    <span className="text-muted-foreground">
                      <T context="no assignees">None</T>
                    </span>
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
                        blocked ?? gt("Changing assignees needs triage access on this tracker.")
                      }
                    />
                  ) : null}
                </span>
              </PullRequestMetaRow>
            ) : (
              <NoteRepositoryRow
                environmentId={environmentId}
                reference={reference}
                repository={detail.repository}
                canEdit={canEdit}
              />
            )}
||||||| 163c174803
            <PullRequestMetaRow icon={<UsersIcon className="size-3.5" />} label={gt("Assignees")}>
              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                {detail.assignees.length === 0 ? (
                  <span className="text-muted-foreground">
                    <T context="no assignees">None</T>
                  </span>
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
                      blocked ?? gt("Changing assignees needs triage access on this tracker.")
                    }
                  />
                ) : null}
              </span>
            </PullRequestMetaRow>
=======
            <PullRequestMetaRow icon={<UsersIcon className="size-3.5" />} label={gt`Assignees`}>
              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                {detail.assignees.length === 0 ? (
                  <span className="text-muted-foreground">
                    <T context="no assignees">None</T>
                  </span>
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
                      blocked ?? gt`Changing assignees needs triage access on this tracker.`
                    }
                  />
                ) : null}
              </span>
            </PullRequestMetaRow>
>>>>>>> 48308f146c
          </div>
        </div>

        <PullRequestSection
          key={`description:${detail.url}`}
          openKey={`${scrollKey}:description`}
          title={gt`Description`}
          keepMounted
          actions={
            canEdit && editing !== "body" ? (
              <PullRequestEditButton
                ref={editDescriptionButtonRef}
                aria-label={gt`Edit description`}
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
                label={gt`Description`}
                completionScope={null}
                saving={saving}
                allowEmpty
                onSave={(next) => void save({ body: next })}
                onCancel={() => cancelEditing("body")}
              />
            ) : (
              <PullRequestMarkdown
                text={detail.body.trim().length > 0 ? detail.body : gt`_No description provided._`}
                cwd={cwd}
                environmentId={environmentId}
                threadRef={threadRef}
              />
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

        {note === null ? null : (
          <PullRequestSection
            key={`attachments:${detail.url}`}
            title={gt("Attachments")}
            defaultOpen={false}
          >
            <NoteAttachmentList files={detail.attachments ?? []} />
          </PullRequestSection>
        )}

        {detail.linkedPullRequests.length > 0 ? (
          <PullRequestSection
            key={`linked:${detail.url}`}
            openKey={`${scrollKey}:linked`}
            title={gt`Linked pull requests`}
          >
            <div className="flex flex-col gap-1">
              {detail.linkedPullRequests.map((link) => (
                <LinkedPullRequestRow
                  key={`${link.repository}#${link.number}`}
                  link={link}
                  scope={detail.scope}
                  onSelect={
                    onSelectPullRequest
                      ? () =>
                          onSelectPullRequest({
                            projectId: reference.projectId,
                            ...(reference.host === undefined ? {} : { host: reference.host }),
                            repository: link.repository,
                            number: link.number,
                          })
                      : null
                  }
                />
              ))}
            </div>
          </PullRequestSection>
        ) : null}

<<<<<<< HEAD
        {note === null ? (
          <PullRequestSection
            key={`activity:${detail.url}`}
            title={
              detail.commentCount > 0
                ? gt("Activity ({count})", { count: detail.commentCount })
                : gt("Activity")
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
||||||| 163c174803
        <PullRequestSection
          key={`activity:${detail.url}`}
          title={
            detail.commentCount > 0
              ? gt("Activity ({count})", { count: detail.commentCount })
              : gt("Activity")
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
                {loadingOlder ? <T>Loading…</T> : <T>Load older comments</T>}
              </Button>
            ) : null}
            {timeline.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>Nothing has happened here yet.</T>
              </p>
            ) : null}
            {timeline.map((item) =>
              item.kind === "comment" ? (
                <article
                  key={`c:${item.comment.id}`}
                  className={cn(
                    "flex flex-col gap-2 rounded-lg border border-border/60 p-3",
                    item.comment.internal && "border-warning/32 bg-warning-surface",
                  )}
=======
        <PullRequestSection
          key={`activity:${detail.url}`}
          openKey={`${scrollKey}:activity`}
          title={
            detail.commentCount > 0
              ? gt`Activity (${{ count: detail.commentCount }})`
              : gt`Activity`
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
                {loadingOlder ? <T>Loading…</T> : <T>Load older comments</T>}
              </Button>
            ) : null}
            {detail.commentsUnavailable ? (
              <p className="text-sm text-muted-foreground">
                <T>Comments could not be loaded.</T>
              </p>
            ) : timeline.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>Nothing has happened here yet.</T>
              </p>
            ) : null}
            {timeline.map((item) =>
              item.kind === "comment" ? (
                <article
                  key={`c:${item.comment.id}`}
                  className={cn(
                    "flex flex-col gap-2 rounded-lg border border-border/60 p-3",
                    item.comment.internal && "border-warning/32 bg-warning-surface",
                  )}
>>>>>>> 48308f146c
                >
<<<<<<< HEAD
                  {loadingOlder ? <T>Loading…</T> : <T>Load older comments</T>}
                </Button>
              ) : null}
              {timeline.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  <T>Nothing has happened here yet.</T>
                </p>
              ) : null}
              {timeline.map((item) =>
                item.kind === "comment" ? (
                  <article
                    key={`c:${item.comment.id}`}
                    className={cn(
                      "flex flex-col gap-2 rounded-lg border border-border/60 p-3",
                      item.comment.internal && "border-warning/32 bg-warning-surface",
                    )}
                  >
                    <h3>
                      <PullRequestMetaLine className="text-xs text-muted-foreground">
                        <PullRequestActorLabel actor={item.comment.author} />
                        {item.comment.internal ? (
                          <Badge size="sm" variant="warning">
                            {gt("Internal note")}
                          </Badge>
                        ) : null}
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
                            {formatRelativeTimeLabel(item.comment.createdAt, undefined, messages)}
                          </InlineButton>
                        ) : (
                          <span>
                            {formatRelativeTimeLabel(item.comment.createdAt, undefined, messages)}
                          </span>
                        )}
                      </PullRequestMetaLine>
                    </h3>
                    <PullRequestCommentBody
                      text={item.comment.body}
                      cwd={cwd}
||||||| 163c174803
                  <h3>
                    <PullRequestMetaLine className="text-xs text-muted-foreground">
                      <PullRequestActorLabel actor={item.comment.author} />
                      {item.comment.internal ? (
                        <Badge size="sm" variant="warning">
                          {gt("Internal note")}
                        </Badge>
                      ) : null}
                      {item.comment.url ? (
                        <InlineButton
                          tone="muted"
                          render={
                            <a href={item.comment.url} target="_blank" rel="noopener noreferrer" />
                          }
                          onClick={(event) => {
                            event.preventDefault();
                            void openLink(item.comment.url!, { event }).catch(console.error);
                          }}
                        >
                          {formatRelativeTimeLabel(item.comment.createdAt, undefined, messages)}
                        </InlineButton>
                      ) : (
                        <span>
                          {formatRelativeTimeLabel(item.comment.createdAt, undefined, messages)}
                        </span>
                      )}
                    </PullRequestMetaLine>
                  </h3>
                  <PullRequestCommentBody
                    text={item.comment.body}
                    cwd={cwd}
                    environmentId={environmentId}
                    threadRef={threadRef}
                  />
                  {item.comment.reactions !== undefined ? (
                    <IssueReactionBar
                      reactions={item.comment.reactions}
                      canReact={canReact}
                      subjectId={item.comment.id}
=======
                  <h3>
                    <PullRequestMetaLine className="text-xs text-muted-foreground">
                      <PullRequestActorLabel actor={item.comment.author} />
                      {item.comment.internal ? (
                        <Badge size="sm" variant="warning">
                          {gt`Internal note`}
                        </Badge>
                      ) : null}
                      {item.comment.url ? (
                        <InlineButton
                          tone="muted"
                          render={
                            <a href={item.comment.url} target="_blank" rel="noopener noreferrer" />
                          }
                          onClick={(event) => {
                            event.preventDefault();
                            void openLink(item.comment.url!, { event }).catch(console.error);
                          }}
                        >
                          {formatRelativeTimeLabel(item.comment.createdAt, undefined, messages)}
                        </InlineButton>
                      ) : (
                        <span>
                          {formatRelativeTimeLabel(item.comment.createdAt, undefined, messages)}
                        </span>
                      )}
                    </PullRequestMetaLine>
                  </h3>
                  <PullRequestCommentBody
                    expandedKey={`${scrollKey}:${item.comment.id}`}
                    text={item.comment.body}
                    cwd={cwd}
                    environmentId={environmentId}
                    threadRef={threadRef}
                  />
                  {item.comment.reactions !== undefined ? (
                    <IssueReactionBar
                      reactions={item.comment.reactions}
                      canReact={canReact}
                      subjectId={item.comment.id}
>>>>>>> 48308f146c
                      environmentId={environmentId}
                      threadRef={threadRef}
                    />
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
                      {formatRelativeTimeLabel(item.event.createdAt, undefined, messages)}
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
          blocked={canComment ? null : (blocked ?? gt`You cannot comment here.`)}
          audiences={detail.commentAudiences === true}
        />
      ) : null}
    </div>
  );
}

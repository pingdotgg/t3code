import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import type { ScopedThreadRef, ThreadPullRequestSnapshot } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  GitBranchIcon,
  MessageSquareIcon,
  PencilIcon,
  SquareKanbanIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { useThreadDiscoveredPorts } from "../../portDiscoveryState";
import { useProjects, useThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ThreadServerChips } from "../ThreadServerChips";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { openPullRequestOf } from "./kanbanBoard.logic";
import { KanbanCardRefine } from "./KanbanCardRefine";
import { StartThreadButton } from "./KanbanStartThread";
import { type KanbanManualCard, useKanbanCardForThread } from "./kanbanStore";

export function projectTitleOf(
  projects: ReturnType<typeof useProjects>,
  thread: EnvironmentThreadShell | null,
): string | null {
  if (thread === null) return null;
  return (
    projects.find(
      (candidate) =>
        candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
    )?.title ?? null
  );
}

/** The card's Trello and merge request links; a merge request the thread shows is not repeated. */
export function CardLinks(props: {
  readonly card: KanbanManualCard;
  readonly thread: EnvironmentThreadShell | null;
}) {
  const { card, thread } = props;
  const threadPullRequestUrls = new Set(thread?.pullRequests.map((link) => link.url) ?? []);
  const mergeRequestUrl =
    card.mergeRequestUrl !== null && !threadPullRequestUrls.has(card.mergeRequestUrl)
      ? card.mergeRequestUrl
      : null;
  if (card.trelloUrl === null && mergeRequestUrl === null) return null;
  return (
    <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      {card.trelloUrl !== null ? (
        <CardLink href={card.trelloUrl}>
          <T>Trello</T>
        </CardLink>
      ) : null}
      {mergeRequestUrl !== null ? (
        <CardLink href={mergeRequestUrl}>
          <T>Merge request</T>
        </CardLink>
      ) : null}
    </span>
  );
}

function CardLink(props: { readonly href: string; readonly children: ReactNode }) {
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => event.stopPropagation()}
      className="inline-flex items-center gap-0.5 rounded-sm border px-1 hover:text-foreground"
    >
      {props.children}
      <ExternalLinkIcon className="size-3" aria-hidden />
    </a>
  );
}

export function CardDetailsDialog(props: {
  readonly manual: KanbanManualCard | null;
  readonly thread: EnvironmentThreadShell | null;
  readonly title: string;
  readonly projectTitle: string | null;
  readonly onOpenThread: (() => void) | null;
  readonly onEdit: (() => void) | null;
  readonly onClose: () => void;
}) {
  const { manual, thread, onOpenThread, onEdit, onClose } = props;
  const notes = manual?.notes.trim() ?? "";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {thread !== null ? (
            <ThreadFacts thread={thread} projectTitle={props.projectTitle} />
          ) : null}
          {manual ? <CardLinks card={manual} thread={thread} /> : null}
          {notes.length > 0 ? (
            <p className="text-sm wrap-anywhere whitespace-pre-wrap">{notes}</p>
          ) : thread === null ? (
            <p className="text-sm text-muted-foreground">
              <T>No description.</T>
            </p>
          ) : null}
          {manual && manual.images.length > 0 ? (
            <div className="grid grid-cols-2 gap-2">
              {manual.images.map((image) => (
                <a
                  key={image.id}
                  href={image.dataUrl}
                  download={image.name}
                  className="overflow-hidden rounded-md border"
                >
                  <img src={image.dataUrl} alt={image.name} className="w-full object-contain" />
                </a>
              ))}
            </div>
          ) : null}
          {manual ? <KanbanCardRefine card={manual} /> : null}
        </DialogPanel>
        <DialogFooter>
          {manual && thread === null ? <StartThreadButton card={manual} size="default" /> : null}
          {onEdit !== null ? (
            <Button
              variant="outline"
              onClick={() => {
                onClose();
                onEdit();
              }}
            >
              <PencilIcon />
              <T>Edit</T>
            </Button>
          ) : null}
          {onOpenThread !== null ? (
            <Button
              onClick={() => {
                onClose();
                onOpenThread();
              }}
            >
              <MessageSquareIcon />
              <T>Open thread</T>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function ThreadFacts(props: {
  readonly thread: EnvironmentThreadShell;
  readonly projectTitle: string | null;
}) {
  const { thread } = props;
  const navigate = useNavigate();
  const servers = useThreadDiscoveredPorts({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const status = resolveThreadListRowStatus(thread);
  const pr = openPullRequestOf(thread.pullRequests) ?? thread.pullRequests[0] ?? null;
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      {props.projectTitle !== null ? <span className="truncate">{props.projectTitle}</span> : null}
      {thread.branch ? (
        <span className="flex min-w-0 items-center gap-1">
          <GitBranchIcon className="size-3 shrink-0" aria-hidden />
          <span className="truncate">{thread.branch}</span>
        </span>
      ) : null}
      <span className="flex flex-wrap items-center gap-1.5">
        <StatusLabel status={status} />
        {pr !== null ? (
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => event.stopPropagation()}
            className="rounded-sm border px-1 hover:text-foreground"
          >
            !{pr.number}
            {pr.snapshot ? ` · ${pr.snapshot.state}` : ""}
          </a>
        ) : null}
        {pr?.snapshot?.state === "open" ? <MergeRequestPills snapshot={pr.snapshot} /> : null}
        <ThreadServerChips
          threadRef={scopeThreadRef(thread.environmentId, thread.id)}
          servers={servers}
          onOpened={(threadRef) =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(threadRef),
            })
          }
        />
      </span>
    </div>
  );
}

const PILL = "rounded-sm px-1 text-3xs leading-4";

/** Pipeline, approval and unresolved threads of an open merge request, when the host says. */
function MergeRequestPills(props: { readonly snapshot: ThreadPullRequestSnapshot }) {
  const gt = useGT();
  const { checksState, reviewDecision, unresolvedThreads } = props.snapshot;
  return (
    <>
      {checksState === "passing" ? (
        <span className={cn(PILL, "bg-success/10 text-success")}>
          <T>Pipeline passed</T>
        </span>
      ) : checksState === "failing" ? (
        <span className={cn(PILL, "bg-destructive/10 text-destructive")}>
          <T>Pipeline failed</T>
        </span>
      ) : checksState === "pending" ? (
        <span className={cn(PILL, "bg-muted")}>
          <T>Pipeline running</T>
        </span>
      ) : null}
      {reviewDecision === "approved" ? (
        <span className={cn(PILL, "bg-success/10 text-success")}>
          <T>Approved</T>
        </span>
      ) : reviewDecision === "changes-requested" ? (
        <span className={cn(PILL, "bg-warning/10 text-warning")}>
          <T>Changes requested</T>
        </span>
      ) : reviewDecision === "review-required" ? (
        <span className={cn(PILL, "bg-muted")}>
          <T>Needs approval</T>
        </span>
      ) : null}
      {unresolvedThreads !== undefined && unresolvedThreads > 0 ? (
        <span className={cn(PILL, "bg-warning/10 text-warning")}>
          {unresolvedThreads === 1
            ? gt`1 unresolved comment`
            : gt`${{ count: unresolvedThreads }} unresolved comments`}
        </span>
      ) : null}
    </>
  );
}

function StatusLabel(props: { readonly status: ReturnType<typeof resolveThreadListRowStatus> }) {
  switch (props.status) {
    case "approval":
      return <T>Needs approval</T>;
    case "input":
    case "request":
      return <T>Waiting for your answer</T>;
    case "working":
    case "preparing":
      return <T>Working</T>;
    case "failed":
      return <T>Failed</T>;
    case "limited":
      return <T>Usage limit</T>;
    default:
      return null;
  }
}

/** Starts or stops the existing merge request watch, which wakes the thread on new feedback. */
export function WatchButton(props: { readonly thread: EnvironmentThreadShell }) {
  const gt = useGT();
  const watch = useAtomCommand(threadEnvironment.watchPullRequest, { reportFailure: true });
  const link = openPullRequestOf(props.thread.pullRequests);
  if (link === null) return null;
  const watching = link.watch !== undefined;
  const toggle = () =>
    void watch({
      environmentId: props.thread.environmentId,
      input: {
        threadId: props.thread.id,
        host: link.host,
        repository: link.repository,
        number: link.number,
        watching: !watching,
        ...(watching
          ? {}
          : { until: "merged" as const, expectedEndedWatch: link.endedWatch?.startedAt ?? null }),
      },
    });
  return (
    <Button
      size="xs"
      variant={watching ? "ghost" : "ghost-muted"}
      aria-label={
        watching
          ? gt`Stop watching the merge request`
          : gt`Watch the merge request for new feedback`
      }
      onClick={toggle}
    >
      {watching ? <EyeIcon /> : <EyeOffIcon />}
      {watching ? <T>Watching</T> : <T>Watch</T>}
    </Button>
  );
}

/** In a thread started from a kanban card, a header chip that shows the card's details. */
export function KanbanCardChip(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const card = useKanbanCardForThread(scopedThreadKey(props.threadRef));
  const thread = useThreadShell(card === null ? null : props.threadRef);
  const projects = useProjects();
  const [open, setOpen] = useState(false);
  if (card === null) return null;
  return (
    <>
      <SharedTooltipTrigger
        render={
          <Button
            size="xs"
            variant="ghost-muted"
            aria-label={gt`Show the kanban card`}
            onClick={() => setOpen(true)}
          />
        }
        label={card.title}
      >
        <SquareKanbanIcon />
        <T>Card</T>
      </SharedTooltipTrigger>
      {open ? (
        <CardDetailsDialog
          manual={card}
          thread={thread}
          title={card.title}
          projectTitle={projectTitleOf(projects, thread)}
          onOpenThread={null}
          onEdit={null}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

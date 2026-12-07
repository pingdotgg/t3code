import type {
  LanGroupAssignee,
  LanGroupDraft,
  LanGroupDraftTask,
  LanGroupId,
  LanGroupMember,
  LanGroupMessageCard,
  LanGroupSnapshot,
  LanGroupTask,
  LanGroupTaskId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  BotIcon,
  CheckIcon,
  ExternalLinkIcon,
  ListTodoIcon,
  UserIcon,
  UserMinusIcon,
  UserPlusIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { sendLanGroupCommand } from "../client/hooks";
import { indexTasks, nextStep } from "../board/lanGroupBoard.logic";
import { LanGroupTaskActions } from "../board/LanGroupTaskActions";
import { NextStepNote, OriginNote } from "../board/LanGroupTaskMarks";
import type { LanGroupMessageCardViewProps } from "../slots";
import {
  assigneeName,
  canDecideDraft,
  draftRows,
  memberEventLine,
  PROGRESS_STEPS,
  progressCardView,
  type ProgressCardStatus,
  type ProgressStep,
} from "./cards.logic";
import { LanGroupJobRequestCard } from "./LanGroupJobRequestCard";
import { LanGroupTaskChangeCard } from "./LanGroupTaskChangeCard";

/**
 * AI line ④: a card message in the chat: the task draft (confirm / discard, owner only), the AI
 * progress card that updates in place, and member join/leave lines.
 */
export function LanGroupMessageCardView({
  groupId,
  card,
  view,
  onOpenTask,
}: LanGroupMessageCardViewProps) {
  const snapshot = view.snapshot;
  if (snapshot === null) return null;
  switch (card.type) {
    case "task-draft": {
      const draft = snapshot.drafts.find((entry) => entry.id === card.draftId);
      return draft === undefined ? (
        <MissingCard />
      ) : (
        <DraftCard groupId={groupId} draft={draft} snapshot={snapshot} />
      );
    }
    case "task-progress": {
      const task = snapshot.tasks.find((entry) => entry.id === card.taskId);
      return task === undefined ? (
        <MissingCard />
      ) : (
        <ProgressCard groupId={groupId} task={task} snapshot={snapshot} onOpenTask={onOpenTask} />
      );
    }
    case "member-event":
      return <MemberEventLine card={card} snapshot={snapshot} />;
    case "job-request":
      return <LanGroupJobRequestCard groupId={groupId} card={card} snapshot={snapshot} />;
    case "task-change":
      return (
        <LanGroupTaskChangeCard
          groupId={groupId}
          proposalId={card.proposalId}
          snapshot={snapshot}
          onOpenTask={onOpenTask}
        />
      );
  }
}

function MissingCard() {
  return (
    <p className="text-xs text-muted-foreground">
      <T>This card is no longer available.</T>
    </p>
  );
}

function CardFrame({
  icon,
  title,
  badge,
  children,
}: {
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly badge: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex w-full max-w-xl min-w-0 flex-col overflow-hidden rounded-xl border border-border/60 bg-card">
      <div className="flex min-w-0 items-center gap-2 border-b border-border/60 bg-muted/40 px-3.5 py-2 text-sm">
        <span className="flex shrink-0 text-primary [&_svg]:size-4">{icon}</span>
        <span className="font-medium text-foreground">{title}</span>
        <span className="flex-1" />
        {badge}
      </div>
      <div className="flex min-w-0 flex-col gap-3 px-3.5 py-3">{children}</div>
    </div>
  );
}

function AssigneeLabel({
  assignee,
  members,
}: {
  readonly assignee: LanGroupAssignee;
  readonly members: ReadonlyArray<LanGroupMember>;
}) {
  const gt = useGT();
  const who = assigneeName(assignee, members);
  const label =
    who.kind === "group-ai"
      ? gt("Group AI")
      : who.kind === "member-ai"
        ? who.name === null
          ? gt("A former member's AI")
          : gt("{name}'s AI", { name: who.name })
        : (who.name ?? gt("A former member"));
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      {who.kind === "member" ? (
        <UserIcon className="size-3.5 shrink-0" aria-hidden />
      ) : (
        <BotIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
      )}
      <span className="truncate">{label}</span>
    </span>
  );
}

function DraftCard({
  groupId,
  draft,
  snapshot,
}: {
  readonly groupId: LanGroupId;
  readonly draft: LanGroupDraft;
  readonly snapshot: LanGroupSnapshot;
}) {
  const gt = useGT();
  const [sending, setSending] = useState<"draft.confirm" | "draft.discard" | null>(null);
  const rows = draftRows(draft);
  const canDecide = canDecideDraft(snapshot, draft);
  // What each task tells whoever does it is open while the owner decides, so nothing is hidden.
  const [shown, setShown] = useState<boolean | null>(null);
  const detailsShown = shown ?? canDecide;
  const hasDetails = rows.some(
    (row) => row.task.details.trim() !== "" || row.task.acceptanceCriteria.length > 0,
  );
  const decide = async (type: "draft.confirm" | "draft.discard") => {
    setSending(type);
    try {
      await sendLanGroupCommand(groupId, { type, draftId: draft.id });
    } catch (error) {
      toastManager.add({
        type: "error",
        title:
          type === "draft.confirm"
            ? gt("Could not put the draft on the group board")
            : gt("Could not discard the draft"),
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setSending(null);
    }
  };
  const badge =
    draft.status === "pending" ? (
      <Badge variant="warning">{gt("Waiting for the owner")}</Badge>
    ) : draft.status === "confirmed" ? (
      <Badge variant="success">{gt("On the group board")}</Badge>
    ) : (
      <Badge variant="secondary">{gt("Discarded", { $context: "task draft status" })}</Badge>
    );
  return (
    <CardFrame icon={<ListTodoIcon />} title={gt("Task draft")} badge={badge}>
      <h3
        className={cn(
          "text-base font-semibold text-foreground",
          draft.status === "discarded" && "text-muted-foreground line-through",
        )}
      >
        {draft.title}
      </h3>
      <ol className="flex min-w-0 flex-col border-t border-border/60 empty:hidden">
        {rows.map((row) => (
          <li
            key={row.task.ref}
            className="grid min-h-8 grid-cols-[1.5rem_minmax(0,1fr)_minmax(0,9rem)] items-center gap-x-2 gap-y-1 border-b border-border/60 py-1.5 text-sm"
          >
            <span className="text-xs text-muted-foreground tabular-nums">{row.number}.</span>
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="min-w-0 text-foreground">{row.task.title}</span>
              {row.task.kind === "review" ? (
                <Badge variant="info" size="sm">
                  {gt("Review", { $context: "task kind, a person checks AI work" })}
                </Badge>
              ) : null}
              {row.after.length > 0 ? (
                <span className="text-xs text-muted-foreground">
                  {gt("after {steps}", { steps: row.after.join(", ") })}
                </span>
              ) : null}
            </span>
            <AssigneeLabel assignee={row.task.assignee} members={snapshot.members} />
            {detailsShown ? <DraftTaskDetails task={row.task} /> : null}
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-xs text-muted-foreground">
          {gt("{count, plural, one {{count} task} other {{count} tasks}}", {
            count: draft.tasks.length,
          })}
          {hasDetails ? (
            <Button size="xs" variant="ghost-muted" onClick={() => setShown(!detailsShown)}>
              {detailsShown ? <T>Hide details</T> : <T>Show details</T>}
            </Button>
          ) : null}
        </span>
        {canDecide ? (
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={sending !== null}
              onClick={() => void decide("draft.discard")}
            >
              <T>Discard</T>
            </Button>
            <Button
              size="sm"
              disabled={sending !== null}
              onClick={() => void decide("draft.confirm")}
            >
              <CheckIcon aria-hidden />
              <T>Confirm and add to the group board</T>
            </Button>
          </div>
        ) : null}
      </div>
    </CardFrame>
  );
}

/** The details and acceptance criteria a task's assignee gets. */
function DraftTaskDetails({ task }: { readonly task: LanGroupDraftTask }) {
  const details = task.details.trim();
  if (details === "" && task.acceptanceCriteria.length === 0) return null;
  return (
    <div className="col-start-2 col-end-4 flex min-w-0 flex-col gap-1 pb-1 text-xs text-muted-foreground">
      {details === "" ? null : <p className="whitespace-pre-wrap text-foreground/80">{details}</p>}
      {task.acceptanceCriteria.length === 0 ? null : (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium">
            <T>Done when</T>
          </span>
          <ul className="list-disc pl-4">
            {task.acceptanceCriteria.map((criterion) => (
              <li key={criterion}>{criterion}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const STATUS_BADGE: Record<
  ProgressCardStatus,
  "secondary" | "info" | "warning" | "success" | "error"
> = {
  waiting: "secondary",
  "waiting-approval": "secondary",
  returned: "warning",
  started: "info",
  "pr-opened": "info",
  "awaiting-review": "warning",
  declined: "error",
  failed: "error",
  done: "success",
};

function ProgressCard({
  groupId,
  task,
  snapshot,
  onOpenTask,
}: {
  readonly groupId: LanGroupId;
  readonly task: LanGroupTask;
  readonly snapshot: LanGroupSnapshot;
  readonly onOpenTask: (taskId: LanGroupTaskId) => void;
}) {
  const gt = useGT();
  const members = snapshot.members;
  const card = progressCardView(task);
  const step = nextStep(task, indexTasks(snapshot.tasks), snapshot.group.ownerMemberId);
  const statusLabel: Record<ProgressCardStatus, string> = {
    waiting: gt("Waiting to start"),
    "waiting-approval": gt("Waiting for approval"),
    returned: gt("Sent back"),
    started: gt("Started", { $context: "AI task progress" }),
    "pr-opened": gt("Pull request opened"),
    "awaiting-review": gt("Waiting for review"),
    declined: gt("Declined", { $context: "AI task progress" }),
    failed: gt("Failed", { $context: "AI task progress" }),
    done: gt("Done", { $context: "AI task progress" }),
  };
  const stepLabel: Record<ProgressStep, string> = {
    started: gt("Started", { $context: "AI task progress" }),
    "pr-opened": gt("Pull request", { $context: "AI task progress step" }),
    "awaiting-review": gt("Waiting for review"),
  };
  // Who acts next says the rest; a failed round shows why, when the AI said.
  const note =
    card.status === "declined" || card.status === "waiting-approval" ? null : card.summary;
  return (
    <CardFrame
      icon={<BotIcon />}
      title={gt("Task progress")}
      badge={<Badge variant={STATUS_BADGE[card.status]}>{statusLabel[card.status]}</Badge>}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h3 className="text-base font-semibold text-foreground">{task.title}</h3>
        <AssigneeLabel assignee={task.assignee} members={members} />
        <OriginNote task={task} members={members} />
      </div>
      {card.status === "declined" || card.status === "failed" ? null : (
        <ol className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          {PROGRESS_STEPS.map((step, index) => (
            <li key={step} className="flex items-center gap-2">
              {index > 0 ? <span className="h-px w-5 bg-border" aria-hidden /> : null}
              <span
                className={cn(
                  "flex items-center gap-1",
                  index < card.stepsReached ? "text-foreground" : "text-muted-foreground",
                  index === card.stepsReached - 1 &&
                    card.status !== "done" &&
                    "font-semibold text-primary",
                )}
              >
                {index < card.stepsReached ? <CheckIcon className="size-3" aria-hidden /> : null}
                {stepLabel[step]}
              </span>
            </li>
          ))}
        </ol>
      )}
      {card.returnReason !== null && card.status !== "done" ? (
        <p className="rounded-md bg-warning/8 px-2.5 py-1.5 text-xs text-warning-foreground">
          <T>
            Round <Var>{card.round + 1}</Var>, sent back: <Var>{card.returnReason}</Var>
          </T>
        </p>
      ) : null}
      {card.prUrl !== null ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <PullRequestGlyph.pullRequest
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden
          />
          <a
            href={card.prUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="min-w-0 truncate text-foreground underline-offset-4 hover:underline"
          >
            {card.prTitle ?? card.prUrl}
          </a>
          <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
          {card.checks === "passing" ? (
            <Badge variant="success" size="sm">
              {gt("Checks passed")}
            </Badge>
          ) : card.checks === "failing" ? (
            <Badge variant="error" size="sm">
              {gt("Checks failed")}
            </Badge>
          ) : card.checks === "pending" ? (
            <Badge variant="info" size="sm">
              {gt("Checks running")}
            </Badge>
          ) : null}
        </div>
      ) : null}
      {note ? <p className="text-sm whitespace-pre-wrap text-muted-foreground">{note}</p> : null}
      <NextStepNote step={step} members={members} me={snapshot.me} />
      <div className="flex flex-wrap items-end justify-between gap-2">
        <LanGroupTaskActions groupId={groupId} task={task} snapshot={snapshot} />
        <Button size="sm" variant="outline" className="ms-auto" onClick={() => onOpenTask(task.id)}>
          <T>View</T>
        </Button>
      </div>
    </CardFrame>
  );
}

function MemberEventLine({
  card,
  snapshot,
}: {
  readonly card: Extract<LanGroupMessageCard, { readonly type: "member-event" }>;
  readonly snapshot: LanGroupSnapshot;
}) {
  const gt = useGT();
  const line = memberEventLine(snapshot, card);
  const name = line !== null && "name" in line ? line.name : null;
  const text =
    line !== null && "text" in line
      ? line.text
      : card.event === "joined"
        ? name === null
          ? gt("Someone joined the group")
          : gt("{name} joined the group", { name })
        : card.event === "left"
          ? name === null
            ? gt("Someone left the group")
            : gt("{name} left the group", { name })
          : name === null
            ? gt("Someone was removed from the group")
            : gt("{name} was removed from the group", { name });
  return (
    <p className="flex items-center justify-center gap-1.5 py-1 text-xs text-muted-foreground">
      {card.event === "joined" ? (
        <UserPlusIcon className="size-3.5" aria-hidden />
      ) : (
        <UserMinusIcon className="size-3.5" aria-hidden />
      )}
      {text}
    </p>
  );
}

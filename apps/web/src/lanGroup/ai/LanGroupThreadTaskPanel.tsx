import {
  LAN_GROUP_RETURN_REASON_MAX_LENGTH,
  type LanGroupAiRequest,
  type LanGroupCommand,
  type LanGroupId,
  type LanGroupJob,
  type LanGroupMemberId,
  type LanGroupSnapshot,
  type LanGroupTask,
  type LanGroupTaskId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon, RotateCcwIcon, Undo2Icon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";
import { cn } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { sendLanGroupCommand, useLanGroupView, usePersonalAiState } from "../client/hooks";
import { canReturnReview, indexTasks } from "../board/lanGroupBoard.logic";
import { AssigneeLabel, ChecksMark, PullRequestLink, StageChip } from "../board/LanGroupTaskMarks";
import { memberName } from "./cards.logic";
import { canRetry, jobOfThread, myReviewOf } from "./jobRequests.logic";

/**
 * The board tab of a thread's right panel. When the thread works on a LAN group task on this
 * machine, it gets a "Group task" tab first: the task as the group has it now.
 */
export function LanGroupBoardPanelTabs({
  threadRef,
  board,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly board: ReactNode;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const personalAi = usePersonalAiState();
  // The personal AI state is this machine's; a thread of another environment is never its job.
  const job =
    personalAi === null || threadRef.environmentId !== primaryEnvironmentId
      ? null
      : jobOfThread(personalAi.requests, threadRef.threadId);
  if (job === null) return board;
  return <JobTabs key={job.job.id} job={job} board={board} />;
}

function JobTabs({ job, board }: { readonly job: LanGroupAiRequest; readonly board: ReactNode }) {
  const gt = useGT();
  const [tab, setTab] = useState<"task" | "board">("task");
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        className="flex items-center gap-3 border-b border-border px-3 pt-2 text-xs"
        role="tablist"
      >
        {(["task", "board"] as const).map((entry) => (
          <button
            key={entry}
            type="button"
            role="tab"
            aria-selected={tab === entry}
            onClick={() => setTab(entry)}
            className={cn(
              "-mb-px cursor-pointer border-b-2 border-transparent pb-2 font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground",
              tab === entry && "border-primary text-foreground",
            )}
          >
            {entry === "task"
              ? gt("Group task", {
                  $context: "panel tab with the LAN group task this thread works on",
                })
              : gt("Board", { $context: "board tab with the columns" })}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1">
        {tab === "task" ? (
          <LanGroupJobTask key={job.job.groupId} groupId={job.job.groupId} job={job.job} />
        ) : (
          board
        )}
      </div>
    </div>
  );
}

/** The group task a job's thread works on, live from the group, with what I can do on it. */
function LanGroupJobTask({
  groupId,
  job,
}: {
  readonly groupId: LanGroupId;
  readonly job: LanGroupJob;
}) {
  const gt = useGT();
  const view = useLanGroupView(groupId);
  const snapshot = view.snapshot;
  const task = snapshot?.tasks.find((entry) => entry.id === job.taskId) ?? null;
  if (snapshot === null) {
    return <p className="p-3 text-xs text-muted-foreground">{gt("Connecting to the group…")}</p>;
  }
  if (task === null) {
    return (
      <div className="flex flex-col gap-1 p-3 text-sm">
        <h2 className="font-semibold text-foreground">{job.task.title}</h2>
        <p className="text-xs text-muted-foreground">
          {gt("This task is no longer on the group board.")}
        </p>
      </div>
    );
  }
  return <TaskBody groupId={groupId} task={task} snapshot={snapshot} />;
}

function TaskBody({
  groupId,
  task,
  snapshot,
}: {
  readonly groupId: LanGroupId;
  readonly task: LanGroupTask;
  readonly snapshot: LanGroupSnapshot;
}) {
  const gt = useGT();
  const nameOf = (memberId: LanGroupMemberId) =>
    memberName(snapshot.members, memberId) ?? gt("A former member");
  const dispatchedBy = task.origin?.dispatchedBy ?? null;
  const askedBy =
    dispatchedBy === null
      ? gt("Asked by {name}", { name: nameOf(task.requestedBy) })
      : dispatchedBy.type === "group-ai"
        ? gt("Handed out by the group AI")
        : gt("Handed out by {name}'s AI", { name: nameOf(dispatchedBy.memberId) });
  const progress = task.progress?.round === task.round ? task.progress : null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <p className="truncate text-2xs text-muted-foreground">
          {task.requirement === null
            ? snapshot.group.name
            : `${snapshot.group.name} · ${task.requirement}`}
        </p>
        <h2 className="mt-1 text-base leading-6 font-semibold break-words text-foreground">
          {task.title}
        </h2>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <AssigneeLabel task={task} members={snapshot.members} me={snapshot.me} />
          <span>{askedBy}</span>
          {task.round > 0 ? (
            <span className="tabular-nums">{gt("Round {round}", { round: task.round + 1 })}</span>
          ) : null}
        </div>

        {task.returnReason !== null && task.round > 0 ? (
          <Section title={gt("Why it was sent back")}>
            <p className="rounded-md border border-warning/30 bg-warning/8 px-2.5 py-1.5 text-sm whitespace-pre-wrap">
              {task.returnReason}
            </p>
          </Section>
        ) : null}
        {task.details.trim().length > 0 ? (
          <Section title={gt("Details")}>
            <p className="text-sm leading-6 whitespace-pre-wrap">{task.details}</p>
          </Section>
        ) : null}
        {task.acceptanceCriteria.length > 0 ? (
          <Section title={gt("Done when")}>
            <ul className="list-disc pl-5 text-sm leading-6">
              {task.acceptanceCriteria.map((criterion) => (
                <li key={criterion}>{criterion}</li>
              ))}
            </ul>
          </Section>
        ) : null}
        <Section title={gt("What the AI did")}>
          {progress === null ? (
            <p className="text-xs text-muted-foreground">{gt("The AI has not started yet.")}</p>
          ) : (
            <div className="flex flex-col gap-1.5 text-xs">
              <span className="flex flex-wrap items-center gap-1.5">
                <StageChip stage={progress.stage} />
                <ChecksMark checks={progress.checks} withLabel />
              </span>
              {progress.prUrl !== null ? (
                <PullRequestLink url={progress.prUrl} title={progress.prTitle} />
              ) : null}
              {progress.summary !== null ? (
                <p className="text-sm leading-6 whitespace-pre-wrap">{progress.summary}</p>
              ) : null}
            </div>
          )}
        </Section>
      </div>
      <TaskActions groupId={groupId} task={task} snapshot={snapshot} />
    </div>
  );
}

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="mt-4">
      <h3 className="mb-1 text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

/** Pass or send back my review of this task, or try a failed round again, where I may. */
function TaskActions({
  groupId,
  task,
  snapshot,
}: {
  readonly groupId: LanGroupId;
  readonly task: LanGroupTask;
  readonly snapshot: LanGroupSnapshot;
}) {
  const gt = useGT();
  const [returning, setReturning] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const review = myReviewOf(task, snapshot);
  const retry = canRetry(task, snapshot);
  if (review === null && !retry) return null;

  const send = async (command: LanGroupCommand) => {
    setSaving(true);
    setFailure(null);
    try {
      await sendLanGroupCommand(groupId, command);
      setReturning(false);
      setReason("");
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };
  const sendBack = (reviewId: LanGroupTaskId) => {
    const text = reason.trim();
    if (text.length > 0) void send({ type: "review.return", taskId: reviewId, reason: text });
  };

  return (
    <footer className="flex flex-col gap-2 border-t border-border px-3 py-2.5">
      {review !== null && !returning ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            disabled={saving}
            onClick={() => void send({ type: "review.pass", taskId: review.id })}
          >
            <CheckIcon />
            {gt("Pass", { $context: "accept the work in a review" })}
          </Button>
          {canReturnReview(review, indexTasks(snapshot.tasks)) ? (
            <Button
              size="xs"
              variant="outline"
              disabled={saving}
              onClick={() => setReturning(true)}
            >
              <Undo2Icon />
              {gt("Send back with a reason…")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {review !== null && returning ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            sendBack(review.id);
          }}
        >
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            {gt("Why it goes back to the AI")}
            <Textarea
              autoFocus
              required
              rows={2}
              maxLength={LAN_GROUP_RETURN_REASON_MAX_LENGTH}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder={gt("Say which acceptance criterion it misses")}
            />
          </label>
          <div className="flex items-center gap-1.5">
            <Button type="submit" size="xs" disabled={saving || reason.trim().length === 0}>
              <Undo2Icon />
              {gt("Send back", { $context: "return reviewed work to the AI that did it" })}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={saving}
              onClick={() => setReturning(false)}
            >
              {gt("Cancel")}
            </Button>
          </div>
        </form>
      ) : null}
      {retry ? (
        <div>
          <Button
            size="xs"
            variant="outline"
            disabled={saving}
            onClick={() =>
              void send({ type: "task.retry", taskId: task.id, expectedRound: task.round })
            }
          >
            <RotateCcwIcon />
            {gt("Try again", { $context: "start a failed AI task's round again" })}
          </Button>
        </div>
      ) : null}
      {failure !== null ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {failure}
        </p>
      ) : null}
    </footer>
  );
}

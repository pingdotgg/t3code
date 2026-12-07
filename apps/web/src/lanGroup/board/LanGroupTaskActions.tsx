import {
  type LanGroupCommand,
  type LanGroupId,
  lanGroupJobId,
  type LanGroupSnapshot,
  type LanGroupTask,
  type LanGroupTaskId,
  LAN_GROUP_RETURN_REASON_MAX_LENGTH,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  BotIcon,
  CheckIcon,
  CornerDownRightIcon,
  RotateCcwIcon,
  Trash2Icon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";
import { cn } from "../../lib/utils";
import { isLanGroupBrowserPage } from "../browserPage";
import { getLanGroupClient, sendLanGroupCommand } from "../client/hooks";
import {
  canHandToMyAi,
  canRemove,
  canRetry,
  canReturnReview,
  indexTasks,
  isAiWork,
  isMyAi,
  myTaskAction,
  pendingWaitTitles,
  reviewOf,
} from "./lanGroupBoard.logic";
import { LanGroupHandToMyAiDialog } from "./LanGroupHandToMyAiDialog";
import { LanGroupNewTaskDialog } from "./LanGroupNewTaskDialog";
import { usePendingAiRequests } from "./localAi";

/**
 * What I can do on a task, where I see it: complete my own task, pass or send back my review,
 * accept or decline a job my AI waits on, retry or remove a failed round, hand my task to my AI,
 * and (in the detail) add the task that follows it. The host checks the same rules again.
 */
export function LanGroupTaskActions({
  groupId,
  task,
  snapshot,
  onSelectTask,
  className,
}: {
  readonly groupId: LanGroupId;
  readonly task: LanGroupTask;
  readonly snapshot: LanGroupSnapshot;
  /** Given in the task detail: offers "hand on when done" and opens the task it adds. */
  readonly onSelectTask?: (taskId: LanGroupTaskId) => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const pending = usePendingAiRequests();
  const [returning, setReturning] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"hand-on" | "my-ai" | null>(null);
  const { me, members } = snapshot;
  const ownerId = snapshot.group.ownerMemberId;
  const byId = indexTasks(snapshot.tasks);
  const action = myTaskAction(task, me, byId);
  // The review of AI work is acted on where the work is shown, too.
  const linkedReview = isAiWork(task) ? reviewOf(task, byId) : null;
  const review =
    action === "review"
      ? task
      : linkedReview !== null && myTaskAction(linkedReview, me, byId) === "review"
        ? linkedReview
        : null;
  const jobId = lanGroupJobId(task.id, task.round);
  const approval = isMyAi(task, me, ownerId) && pending.some((request) => request.job.id === jobId);
  const retry = canRetry(task, me, ownerId);
  const remove = canRemove(task, me, ownerId, byId);
  const toMyAi = !isLanGroupBrowserPage() && canHandToMyAi(task, me, members);
  const handOn = onSelectTask !== undefined && task.archivedAt == null;
  const mine = task.assignee.type === "member" && task.assignee.memberId === me;
  const blockedBy = mine && action === null ? pendingWaitTitles(task, byId) : [];
  const actionable =
    review !== null || action === "complete" || approval || retry || remove || toMyAi;
  // The note says what my last action did; once the task asks me again it no longer applies.
  const shownOutcome = actionable ? null : outcome;

  const run = async (work: () => Promise<unknown>, done: string) => {
    setSaving(true);
    setFailure(null);
    try {
      await work();
      setOutcome(done);
      setReturning(false);
      setReason("");
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };
  const send = (command: LanGroupCommand, done: string) =>
    run(() => sendLanGroupCommand(groupId, command), done);

  if (!actionable && !handOn && shownOutcome === null && blockedBy.length === 0) {
    return failure === null ? null : <ActionFailure text={failure} />;
  }
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      {review !== null && !returning ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            disabled={saving}
            onClick={() =>
              void send(
                { type: "review.pass", taskId: review.id },
                gt("Passed. The task and the work it checked are done."),
              )
            }
          >
            <CheckIcon />
            {gt("Pass", { $context: "accept the work in a review" })}
          </Button>
          {canReturnReview(review, byId) ? (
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
            const text = reason.trim();
            if (text.length === 0) return;
            void send(
              { type: "review.return", taskId: review.id, reason: text },
              gt("Sent back. The AI gets your reason and starts its next round."),
            );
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
      {approval || action === "complete" || retry || remove || toMyAi || handOn ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {approval ? (
            <>
              <Button
                size="xs"
                disabled={saving}
                onClick={() =>
                  void run(
                    () => getLanGroupClient().decidePersonalAi({ jobId, decision: "accept" }),
                    gt("Accepted. The AI starts once it has a project to work in."),
                  )
                }
              >
                <CheckIcon />
                {gt("Accept", { $context: "let the AI take a job" })}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={saving}
                onClick={() =>
                  void run(
                    () => getLanGroupClient().decidePersonalAi({ jobId, decision: "decline" }),
                    gt("Declined. The task stays in to-do."),
                  )
                }
              >
                <XIcon />
                {gt("Decline", { $context: "turn down a job for the AI" })}
              </Button>
            </>
          ) : null}
          {action === "complete" ? (
            <Button
              size="xs"
              disabled={saving}
              onClick={() =>
                void send(
                  { type: "task.complete", taskId: task.id },
                  gt("Done. Tasks waiting on it can start."),
                )
              }
            >
              <CheckIcon />
              {gt("Mark as done")}
            </Button>
          ) : null}
          {toMyAi ? (
            <Button
              size="xs"
              variant="outline"
              disabled={saving}
              onClick={() => setDialog("my-ai")}
            >
              <BotIcon />
              {gt("Hand to my AI…")}
            </Button>
          ) : null}
          {retry ? (
            <Button
              size="xs"
              disabled={saving}
              onClick={() =>
                void send(
                  { type: "task.retry", taskId: task.id, expectedRound: task.round },
                  gt("Trying again. The AI gets the task once more."),
                )
              }
            >
              <RotateCcwIcon />
              {gt("Retry", { $context: "try a failed AI task again" })}
            </Button>
          ) : null}
          {remove ? (
            <Button
              size="xs"
              variant="outline"
              disabled={saving}
              onClick={() =>
                void send({ type: "task.remove", taskId: task.id }, gt("Removed from the board."))
              }
            >
              <Trash2Icon />
              {gt("Remove", { $context: "take a failed task off the group board" })}
            </Button>
          ) : null}
          {handOn ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={saving}
              onClick={() => setDialog("hand-on")}
            >
              <CornerDownRightIcon />
              {gt("Hand on when done…")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {action === null && review === null && blockedBy.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          {blockedBy.length === 1
            ? gt("Yours once “{title}” is ready.", { title: blockedBy[0] })
            : gt("Yours once “{title}” and {count} more are ready.", {
                title: blockedBy[0],
                count: blockedBy.length - 1,
              })}
        </p>
      ) : null}
      {shownOutcome !== null ? (
        <p role="status" className="text-xs text-primary">
          {shownOutcome}
        </p>
      ) : null}
      {failure !== null ? <ActionFailure text={failure} /> : null}
      {dialog === "hand-on" && onSelectTask !== undefined ? (
        <LanGroupNewTaskDialog
          groupId={groupId}
          snapshot={snapshot}
          after={task}
          onClose={() => setDialog(null)}
          onCreated={onSelectTask}
        />
      ) : null}
      {dialog === "my-ai" ? (
        <LanGroupHandToMyAiDialog
          groupId={groupId}
          task={task}
          onClose={() => setDialog(null)}
          onDone={() => setOutcome(gt("Handed to your AI. It takes the task when it is ready."))}
        />
      ) : null}
    </div>
  );
}

function ActionFailure({ text }: { readonly text: string }) {
  return (
    <p role="alert" className="text-xs text-destructive-foreground">
      {text}
    </p>
  );
}

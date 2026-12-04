import {
  type LanGroupAttachment,
  type LanGroupCommand,
  type LanGroupId,
  type LanGroupMember,
  type LanGroupMemberId,
  type LanGroupMessage,
  type LanGroupTask,
  type LanGroupTaskId,
  LAN_GROUP_RETURN_REASON_MAX_LENGTH,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CheckIcon,
  ChevronRightIcon,
  ClipboardCheckIcon,
  ImageIcon,
  ListTodoIcon,
  MessageSquareIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import {
  BOARD_COLUMN_DOT,
  useBoardColumnLabels,
} from "../../components/board/useBoardColumnLabels";
import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";
import { cn } from "../../lib/utils";
import { isLanGroupBrowserPage } from "../browserPage";
import { sendLanGroupCommand } from "../client/hooks";
import {
  attachmentUrl,
  assigneeView,
  canReturnReview,
  isAiWork,
  myTaskAction,
  pendingWaitTitles,
  type TaskById,
} from "./lanGroupBoard.logic";
import { AssigneeLabel, ChecksMark, PullRequestLink, StageChip } from "./LanGroupTaskMarks";

interface DetailContext {
  readonly byId: TaskById;
  readonly numbers: ReadonlyMap<string, number>;
  readonly members: ReadonlyArray<LanGroupMember>;
  readonly me: LanGroupMemberId;
}

/**
 * A group task's detail beside the board: what it is, what it waits on, the AI's work (summary,
 * pull request, checks, screenshots), its acceptance criteria, and what I can do on it: complete
 * my own task, or pass a review or send it back with a reason.
 */
export function LanGroupTaskDetail({
  groupId,
  task,
  context,
  messages,
  onSelectTask,
}: {
  readonly groupId: LanGroupId;
  readonly task: LanGroupTask;
  readonly context: DetailContext;
  readonly messages: ReadonlyArray<LanGroupMessage>;
  readonly onSelectTask: (taskId: LanGroupTaskId | null) => void;
}) {
  const gt = useGT();
  const columnLabels = useBoardColumnLabels();
  const { byId, numbers, members, me } = context;
  const KindIcon = task.kind === "review" ? ClipboardCheckIcon : ListTodoIcon;
  const number = numbers.get(task.id) ?? 0;
  const waits = task.waitsOn.flatMap((id) => byId.get(id) ?? []);
  const reviewed = task.reviews.flatMap((id) => byId.get(id) ?? []);
  const source =
    task.sourceMessageId === null
      ? null
      : (messages.find((message) => message.id === task.sourceMessageId) ?? null);
  const myReview =
    task.kind === "review" && task.assignee.type === "member" && task.assignee.memberId === me;
  const columnLabel =
    myReview && task.column === "review"
      ? gt("Waiting for your check", { $context: "a review task ready for its reviewer" })
      : columnLabels[task.column];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        <KindIcon aria-hidden className="ml-1 size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate px-1 text-xs text-muted-foreground">
          {gt("Task details")}
        </span>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={gt("Close the task")}
          onClick={() => onSelectTask(null)}
        >
          <XIcon />
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <p className="flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
          {task.requirement !== null ? (
            <>
              <span className="min-w-0 truncate">{task.requirement}</span>
              <ChevronRightIcon aria-hidden className="size-3 shrink-0" />
            </>
          ) : null}
          <span className="shrink-0 tabular-nums">
            {gt("Task {number}", { number, $context: "a group board task's number" })}
          </span>
        </p>
        <h2 className="mt-1 text-base leading-6 font-semibold break-words text-foreground">
          {task.title}
        </h2>
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
          <span className="flex items-center gap-1.5 rounded-full bg-secondary px-2 py-0.5 text-muted-foreground">
            <span
              aria-hidden
              className={cn("size-2 rounded-full", BOARD_COLUMN_DOT[task.column])}
            />
            {columnLabel}
          </span>
          <AssigneeLabel task={task} members={members} me={me} className="text-muted-foreground" />
          {task.round > 0 ? (
            <span className="rounded-full bg-secondary px-2 py-0.5 text-muted-foreground tabular-nums">
              {gt("Round {round}", { round: task.round + 1 })}
            </span>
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

        {source !== null ? (
          <Section title={gt("Asked in the chat")}>
            <SourceMessage message={source} members={members} me={me} />
          </Section>
        ) : null}

        {waits.length > 0 ? (
          <Section title={gt("Waits for")}>
            <ul className="flex flex-col gap-0.5">
              {waits.map((other) => (
                <li key={other.id}>
                  <button
                    type="button"
                    onClick={() => onSelectTask(other.id)}
                    className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-sm py-0.5 text-left text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  >
                    <span
                      aria-hidden
                      className={cn("size-2 shrink-0 rounded-full", BOARD_COLUMN_DOT[other.column])}
                    />
                    <span className="min-w-0 flex-1 truncate">{other.title}</span>
                    <span className="shrink-0 text-muted-foreground">
                      {columnLabels[other.column]}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </Section>
        ) : null}

        {isAiWork(task) ? <AiWork task={task} /> : null}
        {reviewed.map((other) => (
          <AiWork
            key={other.id}
            task={other}
            heading={
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="min-w-0 truncate text-sm font-medium text-foreground">
                  {other.title}
                </span>
                <AssigneeLabel
                  task={other}
                  members={members}
                  me={me}
                  className="text-xs text-muted-foreground"
                />
              </span>
            }
          />
        ))}

        {task.acceptanceCriteria.length > 0 ? (
          <Section title={gt("Done when")}>
            <ul className="list-disc pl-5 text-sm leading-6">
              {task.acceptanceCriteria.map((criterion) => (
                <li key={criterion}>{criterion}</li>
              ))}
            </ul>
          </Section>
        ) : null}
      </div>

      <TaskActions groupId={groupId} task={task} byId={byId} me={me} />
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

function SourceMessage({
  message,
  members,
  me,
}: {
  readonly message: LanGroupMessage;
  readonly members: ReadonlyArray<LanGroupMember>;
  readonly me: LanGroupMemberId;
}) {
  const gt = useGT();
  const author = message.author;
  const view = author.type === "system" ? null : assigneeView(author, members, me);
  const someone = gt("someone who left", { $context: "a group member no longer in the group" });
  const name =
    view === null
      ? gt("System", { $context: "author of an automatic group chat message" })
      : view.kind === "group-ai"
        ? gt("Group AI", { $context: "the AI that belongs to a LAN group" })
        : view.kind === "member-ai"
          ? gt("{name}'s AI", { name: view.name ?? someone, $context: "a group member's own AI" })
          : (view.name ?? someone);
  return (
    <blockquote className="flex gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs">
      <MessageSquareIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0">
        <span className="font-medium">{name}</span>
        <span className="line-clamp-3 whitespace-pre-wrap text-muted-foreground">
          {message.text}
        </span>
      </span>
    </blockquote>
  );
}

/** What an AI did in its current round: stage, summary, pull request, checks, screenshots. */
function AiWork({ task, heading }: { readonly task: LanGroupTask; readonly heading?: ReactNode }) {
  const gt = useGT();
  const progress = task.progress;
  if (!isAiWork(task)) return null;
  return (
    <section className="mt-4 flex flex-col gap-1.5">
      {heading ?? (
        <h3 className="text-xs font-medium text-muted-foreground">{gt("What the AI did")}</h3>
      )}
      {progress === null ? (
        <p className="text-xs text-muted-foreground">{gt("The AI has not started yet.")}</p>
      ) : (
        <>
          <span className="flex flex-wrap items-center gap-1.5 text-xs">
            <StageChip stage={progress.stage} />
            {progress.branch !== null ? (
              <code className="truncate rounded bg-secondary px-1 text-2xs text-muted-foreground">
                {progress.branch}
              </code>
            ) : null}
          </span>
          {progress.summary !== null ? (
            <p className="text-sm leading-6 whitespace-pre-wrap">{progress.summary}</p>
          ) : null}
          {heading !== undefined && task.returnReason !== null && task.round > 0 ? (
            <p className="text-xs whitespace-pre-wrap text-muted-foreground">
              {gt("Sent back last time: {reason}", { reason: task.returnReason })}
            </p>
          ) : null}
          {progress.prUrl !== null ? (
            <PullRequestLink url={progress.prUrl} title={progress.prTitle} className="text-xs" />
          ) : null}
          <span className="text-xs">
            <ChecksMark checks={progress.checks} withLabel />
          </span>
          {progress.screenshots.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                <ImageIcon aria-hidden className="size-3.5" />
                {gt("Screenshots")}
              </span>
              {progress.screenshots.map((attachment) => (
                <Screenshot key={attachment.id} attachment={attachment} />
              ))}
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

/** A screenshot where this page can reach the group's files, else its name. */
function Screenshot({ attachment }: { readonly attachment: LanGroupAttachment }) {
  const [broken, setBroken] = useState(false);
  const url = attachmentUrl(attachment.id, isLanGroupBrowserPage());
  if (url === null || broken) {
    return (
      <span className="flex min-w-0 items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground">
        <ImageIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">{attachment.name}</span>
      </span>
    );
  }
  return (
    <a href={url} target="_blank" rel="noreferrer">
      <img
        src={url}
        alt={attachment.name}
        onError={() => setBroken(true)}
        className="block w-full rounded-md border border-input"
      />
    </a>
  );
}

/**
 * The footer: "complete" for the person a work task is for, "pass" and "send back with a
 * reason" for the reviewer. The host checks the same rules again.
 */
function TaskActions({
  groupId,
  task,
  byId,
  me,
}: {
  readonly groupId: LanGroupId;
  readonly task: LanGroupTask;
  readonly byId: TaskById;
  readonly me: LanGroupMemberId;
}) {
  const gt = useGT();
  const [returning, setReturning] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const action = myTaskAction(task, me, byId);
  const mine = task.assignee.type === "member" && task.assignee.memberId === me;
  const blockedBy = mine ? pendingWaitTitles(task, byId) : [];
  // The note says what my last action did; once the task asks me again, e.g. the next round
  // is ready for review, it no longer applies.
  const shownOutcome = action === null ? outcome : null;

  const send = async (command: LanGroupCommand, done: string) => {
    setSaving(true);
    setFailure(null);
    try {
      await sendLanGroupCommand(groupId, command);
      setOutcome(done);
      setReturning(false);
      setReason("");
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  if (action === null && shownOutcome === null && blockedBy.length === 0) return null;
  return (
    <footer className="flex flex-col gap-2 border-t border-border px-3 py-2.5">
      {action === "review" && !returning ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            disabled={saving}
            onClick={() =>
              void send(
                { type: "review.pass", taskId: task.id },
                gt("Passed. The task and the work it checked are done."),
              )
            }
          >
            <CheckIcon />
            {gt("Pass", { $context: "accept the work in a review" })}
          </Button>
          {canReturnReview(task, byId) ? (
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
      {action === "review" && returning ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const text = reason.trim();
            if (text.length === 0) return;
            void send(
              { type: "review.return", taskId: task.id, reason: text },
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
      {action === "complete" ? (
        <div className="flex items-center gap-1.5">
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
        </div>
      ) : null}
      {action === null && blockedBy.length > 0 ? (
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
      {failure !== null ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {failure}
        </p>
      ) : null}
    </footer>
  );
}

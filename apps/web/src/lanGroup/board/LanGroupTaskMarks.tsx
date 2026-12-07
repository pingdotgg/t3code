import type {
  LanGroupChecksState,
  LanGroupJobStage,
  LanGroupMember,
  LanGroupMemberId,
  LanGroupTask,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  BotIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleXIcon,
  UserRoundIcon,
} from "lucide-react";

import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";
import { cn } from "../../lib/utils";
import { assigneeView, type NextStep, pullRequestNumber } from "./lanGroupBoard.logic";

/** Who a task is for, with its icon: a person, someone's AI, or the group AI. */
export function AssigneeLabel({
  task,
  members,
  me,
  className,
}: {
  readonly task: LanGroupTask;
  readonly members: ReadonlyArray<LanGroupMember>;
  readonly me: LanGroupMemberId;
  readonly className?: string;
}) {
  const gt = useGT();
  const view = assigneeView(task.assignee, members, me);
  const someone = gt("someone who left", { $context: "a group member no longer in the group" });
  const label =
    view.kind === "group-ai"
      ? gt("Group AI", { $context: "the AI that belongs to a LAN group" })
      : view.kind === "member-ai"
        ? gt("{name}'s AI", { name: view.name ?? someone, $context: "a group member's own AI" })
        : (view.name ?? someone);
  const Icon = view.kind === "person" ? UserRoundIcon : BotIcon;
  return (
    <span className={cn("flex min-w-0 items-center gap-1", className)}>
      <Icon
        aria-hidden
        className={cn(
          "size-3.5 shrink-0",
          view.kind === "person" && view.isMe ? "text-warning-foreground" : "text-muted-foreground",
        )}
      />
      <span className="truncate">{label}</span>
    </span>
  );
}

function useStageLabels(): Record<LanGroupJobStage, string> {
  const gt = useGT();
  return {
    offered: gt("Waiting for the AI", { $context: "a group task offered to an AI" }),
    "waiting-approval": gt("Waiting for approval", {
      $context: "the AI's owner has not yet agreed to take the task",
    }),
    declined: gt("Declined", { $context: "the AI's owner turned the task down" }),
    started: gt("Started", { $context: "the AI began the task" }),
    "pr-opened": gt("Pull request open", { $context: "the AI opened a pull request" }),
    "awaiting-review": gt("Finished, waiting for review", {
      $context: "the AI finished its round of the task",
    }),
    failed: gt("Failed", { $context: "the AI could not finish the task" }),
  };
}

/** Where an AI's round stands, as a small chip. */
export function StageChip({ stage }: { readonly stage: LanGroupJobStage }) {
  const labels = useStageLabels();
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-full px-1.5 text-2xs leading-4.5 whitespace-nowrap",
        stage === "failed" || stage === "declined"
          ? "bg-destructive/12 text-destructive-foreground"
          : stage === "waiting-approval"
            ? "bg-warning/16 text-warning-foreground"
            : "bg-info/14 text-info-foreground",
      )}
    >
      {labels[stage]}
    </span>
  );
}

/** Who acts on a task next, in a sentence: "Waiting for 张三 to accept it", "Waiting for task X". */
export function NextStepNote({
  step,
  members,
  me,
  className,
}: {
  readonly step: NextStep;
  readonly members: ReadonlyArray<LanGroupMember>;
  readonly me: LanGroupMemberId;
  readonly className?: string;
}) {
  const gt = useGT();
  const nameOf = (memberId: LanGroupMemberId | null) =>
    (memberId === null ? undefined : members.find((member) => member.id === memberId)?.name) ??
    gt("someone who left", { $context: "a group member no longer in the group" });
  let text: string | null;
  switch (step.kind) {
    case "done":
      text = null;
      break;
    case "removed":
      text = gt("Taken off the board. It never counts as done.");
      break;
    case "waits":
      text =
        step.titles.length === 0
          ? null
          : step.titles.length === 1
            ? gt("Waiting for task “{title}”", { title: step.titles[0] })
            : gt("Waiting for task “{title}” and {count} more", {
                title: step.titles[0],
                count: step.titles.length - 1,
              });
      break;
    case "approve":
      text =
        step.approver === me
          ? gt("Waiting for you to accept it")
          : gt("Waiting for {name} to accept it", { name: nameOf(step.approver) });
      break;
    case "ai":
      text = gt("The AI is on it");
      break;
    case "review":
      text =
        step.reviewer === me
          ? gt("Waiting for your review")
          : gt("Waiting for {name} to review it", { name: nameOf(step.reviewer) });
      break;
    case "person":
      text =
        step.memberId === me
          ? gt("Waiting for you", { $context: "a group task the user does themselves" })
          : gt("Waiting for {name}", { name: nameOf(step.memberId) });
      break;
    case "failed":
      text = gt("The AI could not finish this round. It waits for a retry or to be removed.");
      break;
    case "declined":
      text = gt("The AI's owner declined it.");
      break;
  }
  if (text === null) return null;
  return (
    <p
      className={cn(
        "text-xs",
        step.kind === "failed" || step.kind === "declined"
          ? "text-destructive-foreground"
          : "text-muted-foreground",
        className,
      )}
    >
      {text}
    </p>
  );
}

/** "Handed out by 李四's AI": an AI gave this task out while working on another one. */
export function OriginNote({
  task,
  members,
  className,
}: {
  readonly task: LanGroupTask;
  readonly members: ReadonlyArray<LanGroupMember>;
  readonly className?: string;
}) {
  const gt = useGT();
  const origin = task.origin;
  if (origin == null) return null;
  const by = origin.dispatchedBy;
  const name = by.type === "member-ai" ? members.find((m) => m.id === by.memberId)?.name : null;
  return (
    <p className={cn("flex items-center gap-1 text-xs text-muted-foreground", className)}>
      <BotIcon aria-hidden className="size-3.5 shrink-0" />
      {by.type === "group-ai"
        ? gt("Handed out by the group AI")
        : gt("Handed out by {name}'s AI", {
            name:
              name ?? gt("someone who left", { $context: "a group member no longer in the group" }),
          })}
    </p>
  );
}

/** The pull request's checks: passed, failed, or still running. Nothing when there are none. */
export function ChecksMark({
  checks,
  withLabel = false,
}: {
  readonly checks: LanGroupChecksState;
  readonly withLabel?: boolean;
}) {
  const gt = useGT();
  if (checks === "none") return null;
  const label =
    checks === "passing"
      ? gt("Checks passed")
      : checks === "failing"
        ? gt("Checks failed")
        : gt("Checks running");
  const Icon =
    checks === "passing" ? CircleCheckIcon : checks === "failing" ? CircleXIcon : CircleDashedIcon;
  return (
    <span
      role={withLabel ? undefined : "img"}
      aria-label={withLabel ? undefined : label}
      className={cn(
        "inline-flex shrink-0 items-center gap-1",
        checks === "passing"
          ? "text-success-foreground"
          : checks === "failing"
            ? "text-destructive-foreground"
            : "text-muted-foreground",
      )}
    >
      <Icon aria-hidden className="size-3.5" />
      {withLabel ? <span>{label}</span> : null}
    </span>
  );
}

/** A pull request as "#42 · title", opening in the browser. */
export function PullRequestLink({
  url,
  title,
  className,
}: {
  readonly url: string;
  readonly title: string | null;
  readonly className?: string;
}) {
  const gt = useGT();
  const number = pullRequestNumber(url);
  const label =
    number !== null && title !== null
      ? gt("{number} · {title}", { number, title, $context: "a pull request's number and title" })
      : (number ?? title ?? gt("Pull request"));
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => event.stopPropagation()}
      className={cn(
        "inline-flex min-w-0 items-center gap-1 text-primary underline-offset-3 outline-none hover:underline focus-visible:underline",
        className,
      )}
    >
      <PullRequestGlyph.pullRequest aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate">{label}</span>
    </a>
  );
}

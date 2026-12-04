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
import { assigneeView, pullRequestNumber } from "./lanGroupBoard.logic";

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

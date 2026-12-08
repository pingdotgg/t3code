import type { IssueDetail, IssuePlanSummary } from "@t3tools/contracts";
import {
  parseIssuePlan,
  resolveIssueWorkflowStage,
  unresolvedOpenQuestions,
  type IssueReadiness,
  type IssueWorkflowStage,
} from "@t3tools/shared/issuePlanning";
import {
  CircleCheckIcon,
  CircleDotIcon,
  CircleHelpIcon,
  LightbulbIcon,
  PlayCircleIcon,
} from "lucide-react";
import { msg, type Msg } from "gt-react";
import type { ComponentType } from "react";

import { m, type MessageResolver } from "~/i18n/messages";

interface IssueStagePresentation {
  readonly label: string;
  readonly description: string;
  readonly Icon: ComponentType<{ className?: string }>;
  readonly toneClassName: string;
  readonly dotClassName: string;
}

const STAGE_META: Record<
  IssueWorkflowStage,
  {
    readonly label: string | Msg;
    readonly description: string | Msg;
    readonly Icon: ComponentType<{ className?: string }>;
    readonly toneClassName: string;
    readonly dotClassName: string;
  }
> = {
  idea: {
    label: msg({ context: "issue workflow stage" })`Idea`,
    description: msg("Raw thoughts and unshaped proposals"),
    Icon: LightbulbIcon,
    toneClassName: "text-info",
    dotClassName: "bg-info",
  },
  discussing: {
    label: msg({ context: "issue workflow stage" })`Discussing`,
    description: msg("Needs discussion or has unresolved questions"),
    Icon: CircleHelpIcon,
    toneClassName: "text-warning",
    dotClassName: "bg-warning",
  },
  ready: {
    label: msg({ context: "issue workflow stage" })`Ready`,
    description: msg("Clarified and ready to implement"),
    Icon: CircleDotIcon,
    toneClassName: "text-success",
    dotClassName: "bg-success",
  },
  doing: {
    label: msg({ context: "issue workflow stage" })`In progress`,
    description: msg("Currently being implemented or reviewed"),
    Icon: PlayCircleIcon,
    toneClassName: "text-primary",
    dotClassName: "bg-primary",
  },
  done: {
    label: msg({ context: "issue workflow stage" })`Done`,
    description: msg("Implemented and closed"),
    Icon: CircleCheckIcon,
    toneClassName: "text-muted-foreground",
    dotClassName: "bg-muted-foreground",
  },
};

export function issueStagePresentation(
  stage: IssueWorkflowStage,
  resolve: MessageResolver = m,
): IssueStagePresentation {
  const entry = STAGE_META[stage];
  return {
    label: resolve(entry.label),
    description: resolve(entry.description),
    Icon: entry.Icon,
    toneClassName: entry.toneClassName,
    dotClassName: entry.dotClassName,
  };
}

const READINESS_META: Record<
  IssueReadiness,
  {
    readonly label: string | Msg;
    readonly dotClassName: string;
    readonly toneClassName: string;
  }
> = {
  ready: {
    label: msg({ context: "issue readiness" })`Ready`,
    dotClassName: "bg-success",
    toneClassName: "text-success",
  },
  active: {
    label: msg({ context: "issue readiness" })`Active`,
    dotClassName: "bg-primary",
    toneClassName: "text-primary",
  },
  blocked: {
    label: msg({ context: "issue readiness" })`Blocked`,
    dotClassName: "bg-destructive",
    toneClassName: "text-destructive",
  },
  done: {
    label: msg({ context: "issue readiness" })`Done`,
    dotClassName: "bg-muted-foreground/60",
    toneClassName: "text-muted-foreground",
  },
};

export function issueReadinessPresentation(
  readiness: IssueReadiness,
  resolve: MessageResolver = m,
): {
  readonly label: string;
  readonly dotClassName: string;
  readonly toneClassName: string;
} {
  const entry = READINESS_META[readiness];
  return {
    label: resolve(entry.label),
    dotClassName: entry.dotClassName,
    toneClassName: entry.toneClassName,
  };
}

/** Builds an agent-facing starter prompt for discussing or implementing an issue in a new thread. */
export function buildIssueThreadPrompt(
  issue: Pick<IssueDetail, "displayKey" | "title" | "url" | "state" | "labels" | "body"> & {
    readonly plan?: IssuePlanSummary | undefined;
  },
): string {
  const parsed = parseIssuePlan(issue.body);
  const stage = resolveIssueWorkflowStage({
    state: issue.state,
    labels: issue.labels,
    plan: parsed.summary,
  });
  const openQuestions = parsed.openQuestions.filter((item) => !item.checked);
  const pendingTasks = parsed.tasks.filter((item) => !item.checked);
  const needsDiscussion =
    stage === "idea" || stage === "discussing" || unresolvedOpenQuestions(parsed.summary) > 0;

  const lines: Array<string> = [
    needsDiscussion
      ? `Let's discuss and clarify issue ${issue.displayKey}: ${issue.title}`
      : `Let's implement issue ${issue.displayKey}: ${issue.title}`,
    `Issue URL: ${issue.url}`,
    "",
  ];

  if (needsDiscussion) {
    lines.push(
      "Please read and link this issue (`read_issue` and `link_issue`), help me think through the open questions and design trade-offs, and once we align, update the issue (`update_issue`) to check off resolved questions, write concrete tasks under `## Tasks`, and move its label to `status::ready`.",
    );
    if (openQuestions.length > 0) {
      lines.push("", "Current open questions:");
      for (const question of openQuestions.slice(0, 8)) {
        lines.push(`- ${question.text}`);
      }
    }
  } else {
    lines.push(
      "Please read and link this issue (`read_issue` and `link_issue`), move its label to `status::doing` via `update_issue` when starting, and work through the tasks below.",
    );
    if (pendingTasks.length > 0) {
      lines.push("", "Remaining tasks:");
      for (const task of pendingTasks.slice(0, 10)) {
        lines.push(`- ${task.text}`);
      }
    }
  }

  return lines.join("\n");
}

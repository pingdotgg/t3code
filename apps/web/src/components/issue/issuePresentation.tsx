import type { IssueState, IssueTrackerKind } from "@t3tools/contracts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleIcon,
  CircleSlashIcon,
  TicketIcon,
} from "lucide-react";
import type { SVGProps } from "react";

import { cn } from "~/lib/utils";
import { JiraIcon, LinearIcon, type Icon } from "~/components/Icons";
import { getSourceControlPresentationForKind } from "~/sourceControlPresentation";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { PULL_REQUEST_STATE_PRESENTATION } from "../pullRequest/pullRequestIcons";

export const IssueGlyph = { issue: CircleDotIcon } as const;

/** Name and mark per standalone tracker kind; one missing here falls back to its kind and a ticket. */
const STANDALONE_TRACKERS: Partial<Record<string, { providerName: string; Icon: Icon }>> = {
  linear: { providerName: "Linear", Icon: LinearIcon },
  jira: { providerName: "Jira", Icon: JiraIcon },
};

/** A git host's tracker wears the host's own icon and name; a standalone tracker wears its kind. */
export function issueTrackerPresentation(tracker: IssueTrackerKind | string) {
  if (sourceControlClients.find(tracker) !== undefined) {
    return getSourceControlPresentationForKind(tracker);
  }
  return STANDALONE_TRACKERS[tracker] ?? { providerName: tracker, Icon: TicketIcon };
}

/**
 * Open and completed borrow the ink the pull-request states use for open and merged, so green
 * and violet mean the same thing on both pages; closed any other way than completed wears a
 * draft's grey, because work that stopped must not look like work that finished. The tracker's own state name is the label,
 * so a workflow tracker's "In Review" reads as itself.
 */
export function issueStatePresentation(state: IssueState) {
  if (state.category === "open") {
    return {
      ...PULL_REQUEST_STATE_PRESENTATION.open,
      label: state.name,
      Icon: CircleDotIcon,
    };
  }
  if (state.closeReason !== undefined && state.closeReason !== "completed") {
    return {
      ...PULL_REQUEST_STATE_PRESENTATION.draft,
      label: state.name,
      Icon: CircleSlashIcon,
    };
  }
  return {
    ...PULL_REQUEST_STATE_PRESENTATION.merged,
    label: state.name,
    Icon: CircleCheckIcon,
  };
}

export function IssueStateGlyph({ state, className }: { state: IssueState; className?: string }) {
  const presentation = issueStatePresentation(state);
  return (
    <Tooltip>
      {/* The list row is itself a button, so the trigger stays a span. */}
      <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
        <presentation.Icon
          role="img"
          aria-label={presentation.label}
          className={cn("size-4 shrink-0", presentation.toneClassName, className)}
        />
      </TooltipTrigger>
      <TooltipPopup>{presentation.label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * Where a workflow state sits in Capy's status order: triage and backlog, to do, plain open,
 * in progress, in review, then done and canceled. Trackers name their states freely, so the
 * name is read for the usual words; anything unrecognised is plain open.
 */
export function issueStatusRank(state: IssueState): number {
  if (state.category === "closed") {
    return state.closeReason !== undefined && state.closeReason !== "completed" ? 7 : 6;
  }
  const name = state.name.toLowerCase();
  if (name.includes("triage")) return 0;
  if (name.includes("backlog") || name.includes("icebox")) return 1;
  if (/\b(todo|to do|unstarted|planned|selected)\b/.test(name)) return 2;
  if (/\b(progress|started|doing|active|working)\b/.test(name)) return 4;
  if (/\b(review|testing|qa|verify)\b/.test(name)) return 5;
  return 3;
}

function CircleHalfIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.25} {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 6.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" stroke="none" />
    </svg>
  );
}

const STATUS_GLYPHS = [
  { Icon: CircleDashedIcon, tone: "text-muted-foreground" },
  { Icon: CircleDashedIcon, tone: "text-muted-foreground" },
  { Icon: CircleIcon, tone: "text-muted-foreground" },
  { Icon: CircleDotIcon, tone: PULL_REQUEST_STATE_PRESENTATION.open.toneClassName },
  { Icon: CircleHalfIcon, tone: "text-warning" },
  { Icon: CircleDotIcon, tone: PULL_REQUEST_STATE_PRESENTATION.open.toneClassName },
  { Icon: CircleCheckIcon, tone: PULL_REQUEST_STATE_PRESENTATION.merged.toneClassName },
  { Icon: CircleSlashIcon, tone: "text-muted-foreground" },
] as const;

/** A list row's status circle in Capy's workflow shapes, named by the tracker's own state. */
export function IssueStatusGlyph({ state, className }: { state: IssueState; className?: string }) {
  const glyph = STATUS_GLYPHS[issueStatusRank(state)] ?? STATUS_GLYPHS[3];
  return (
    <SharedTooltipTrigger render={<span className="inline-flex shrink-0" />} label={state.name}>
      <glyph.Icon
        role="img"
        aria-label={state.name}
        className={cn("size-3.5 shrink-0", glyph.tone, className)}
      />
    </SharedTooltipTrigger>
  );
}

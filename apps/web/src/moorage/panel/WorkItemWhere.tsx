/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { MoorageWorkThreadTie } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useMessages } from "gt-react";
import { Link2OffIcon, MessageSquareIcon, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { pullRequestChecksStatePresentation } from "~/components/pullRequest/pullRequestPresentation";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentThread } from "~/state/threads";
import { goalOfItem, type GoalView } from "../goals/goal";
import { workOf, type MilestoneView, type WorkRowView } from "../products/model";
import { useProducts } from "../products/store";
import { KIND_ICON, STATUS_LOOK } from "../shared/look";
import { pretend } from "./pretend";
import { useOpenTiedThread } from "./threadTies";
import { untieThread, useMayChangeWork } from "./workActions";
import { itemName, projectItem } from "./workItem";

interface Place {
  readonly key: string;
  readonly icon: LucideIcon | (typeof PullRequestGlyph)["pullRequest"];
  readonly label: string;
  readonly title: string;
  readonly aside?: ReactNode;
  /** Absent for a place that is gone, which is only named. */
  readonly onOpen?: (() => void) | undefined;
  /** A thread the item is tied to, which says itself what it is. */
  readonly thread?: { readonly tie: MoorageWorkThreadTie; readonly onTakeOff?: () => void };
}

/** Each place takes one line, so the column reads as a short list however long the titles are. */
function PlaceRow({
  place: { icon: Icon, label, title, aside, onOpen },
}: {
  readonly place: Place;
}) {
  return (
    <div className="grid min-h-8 min-w-0 grid-cols-[1rem_5.25rem_minmax(0,1fr)_auto] items-center gap-x-2 text-sm pointer-coarse:min-h-11">
      <Icon aria-hidden className="size-4 text-muted-foreground" />
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0">
        <SharedTooltipTrigger
          label={title}
          render={
            onOpen === undefined ? (
              <span className="min-w-0 truncate py-1 text-muted-foreground" />
            ) : (
              <button
                type="button"
                onClick={onOpen}
                className="min-w-0 cursor-pointer truncate rounded-sm py-1 text-left text-info-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11"
              />
            )
          }
        >
          {title}
        </SharedTooltipTrigger>
      </dd>
      {aside ? <dd className="flex shrink-0 text-xs">{aside}</dd> : null}
    </div>
  );
}

/**
 * A tied thread as this app knows it: listed, a draft not sent yet, or read on its own like the
 * thread's page does, which also tells a deleted one.
 */
function ThreadPlace({ tie, onTakeOff }: NonNullable<Place["thread"]>) {
  const ref = scopeThreadRef(tie.environmentId, tie.threadId);
  const openThread = useOpenTiedThread();
  const shell = useQuietThreadShell(ref);
  const draft = useComposerDraftStore((store) => store.getDraftThreadByRef(ref));
  const unlisted = shell === null && draft === null;
  const detail = useEnvironmentThread(
    unlisted ? tie.environmentId : null,
    unlisted ? tie.threadId : null,
  );
  const deleted = unlisted && detail.status === "deleted";
  const read = Option.getOrNull(Option.map(detail.data, ({ thread }) => thread.title));
  const title = deleted
    ? "Deleted thread"
    : (shell?.title ?? read ?? (draft === null ? "Thread" : "New thread"));
  return (
    <PlaceRow
      place={{
        key: "",
        icon: MessageSquareIcon,
        label: "Thread",
        title,
        onOpen: deleted ? undefined : () => openThread(tie),
        aside: onTakeOff ? (
          <SharedTooltipTrigger
            label="Take off this thread"
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Take off this thread"
                onClick={onTakeOff}
              />
            }
          >
            <Link2OffIcon aria-hidden className="size-3.5" />
          </SharedTooltipTrigger>
        ) : undefined,
      }}
    />
  );
}

export interface WhereActions {
  readonly onOpen: (row: WorkRowView) => void;
  readonly onOpenMilestone: (milestone: MilestoneView) => void;
  readonly onOpenGoal: (goal: GoalView) => void;
}

/** The one part of an item that says where its thread, pull request, Feature, Milestone and Goal are. */
export function usePlaces(
  row: WorkRowView,
  { onOpen, onOpenMilestone, onOpenGoal }: WhereActions,
): ReadonlyArray<Place> {
  const resolve = useMessages();
  const products = useProducts();
  const mayChange = useMayChangeWork();
  const { record, project } = row;
  const goal = goalOfItem(products, row);
  const item = (label: string, number: number | undefined): ReadonlyArray<Place> => {
    const found = projectItem(project, number);
    return found
      ? [
          {
            key: `${label}:${found.number}`,
            icon: KIND_ICON[found.kind],
            label,
            title: found.title,
            onOpen: () => onOpen(found),
          },
        ]
      : [];
  };
  return [
    ...(row.threads ?? []).map((tie) => ({
      key: `thread:${tie.environmentId}:${tie.threadId}`,
      icon: MessageSquareIcon,
      label: "Thread",
      title: "",
      thread: {
        tie,
        ...(mayChange
          ? {
              onTakeOff: () =>
                void untieThread(row, tie).then((problem) => {
                  if (problem)
                    toastManager.add({
                      type: "error",
                      title: `${itemName(row)} was not taken off the thread`,
                      description: problem.problem,
                    });
                }),
            }
          : {}),
      },
    })),
    ...(record.pullRequests ?? []).map((pullRequest) => {
      const checks = pullRequestChecksStatePresentation(pullRequest.checks ?? "pending", resolve);
      const merged = pullRequest.state === "merged";
      // Checks that run look like any other work in progress here.
      const running = pullRequest.checks === "pending" ? STATUS_LOOK["in-progress"] : null;
      const ChecksIcon = running?.icon ?? checks.Icon;
      const tone = running?.text ?? checks.toneClassName;
      return {
        key: `pull-request:${pullRequest.number}`,
        icon: merged ? PullRequestGlyph.merged : PullRequestGlyph.pullRequest,
        label: "Pull request",
        title: `${pullRequest.number} ${pullRequest.title}`.trim(),
        aside: merged ? (
          <span className="text-muted-foreground">Merged</span>
        ) : pullRequest.checks === undefined ? undefined : (
          <SharedTooltipTrigger label={checks.label} render={<span className="flex" />}>
            <ChecksIcon aria-hidden className={cn("size-4", tone)} />
            <span className="sr-only">{checks.label}</span>
          </SharedTooltipTrigger>
        ),
        onOpen: () =>
          pullRequest.url
            ? void window.open(pullRequest.url, "_blank", "noopener")
            : pretend(`Pull request ${pullRequest.number}`),
      };
    }),
    ...item("Feature", record.feature),
    ...item("Found in", record.foundIn),
    ...workOf([project])
      .milestones.filter((entry) => entry.numbers.includes(row.number))
      .map((milestone) => ({
        key: `milestone:${milestone.key}`,
        icon: KIND_ICON.milestone,
        label: "Milestone",
        title: milestone.title,
        onOpen: () => onOpenMilestone(milestone),
      })),
    ...(goal
      ? [
          {
            key: "goal",
            icon: KIND_ICON.goal,
            label: "Goal",
            title: goal.goal.name,
            onOpen: () => onOpenGoal(goal),
          },
        ]
      : []),
  ];
}

export function WorkItemWhere({ places }: { readonly places: ReadonlyArray<Place> }) {
  return (
    <section aria-label="Where it is">
      <h3 className="mb-1 text-sm font-semibold">Where it is</h3>
      <dl>
        {places.map((place) =>
          place.thread ? (
            <ThreadPlace key={place.key} {...place.thread} />
          ) : (
            <PlaceRow key={place.key} place={place} />
          ),
        )}
      </dl>
    </section>
  );
}

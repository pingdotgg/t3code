import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowRightLeftIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  MessageSquareIcon,
} from "lucide-react";

import { useState } from "react";

import { cn } from "~/lib/utils";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { RelativeTime } from "../RelativeTime";
import { HandleFeedbackButton } from "./HandleFeedbackButton";
import { activityRecap } from "./kanbanActivityRecap.logic";
import { Button } from "../ui/button";
import { type KanbanActivityKind, useKanbanStore } from "./kanbanStore";

const KIND_ICON = {
  feedback: MessageSquareIcon,
  done: CircleCheckIcon,
  "needs-you": MessageCircleQuestionIcon,
  failed: CircleAlertIcon,
  moved: ArrowRightLeftIcon,
  merged: PullRequestGlyph.merged,
} satisfies Record<KanbanActivityKind, unknown>;

const KIND_TONE: Record<KanbanActivityKind, string> = {
  feedback: "text-info-foreground",
  done: "text-success-foreground",
  "needs-you": "text-warning-foreground",
  failed: "text-destructive-foreground",
  moved: "text-muted-foreground",
  merged: "text-success-foreground",
};

/** Count of entries the user has not seen on the Activity tab. */
export function useUnseenActivityCount(): number {
  return useKanbanStore((state) => {
    const seenAt = state.activitySeenAt;
    if (seenAt === null) return state.activity.length;
    return state.activity.filter((entry) => entry.at > seenAt).length;
  });
}

const RECAP_LABEL = {
  feedback: msg("Feedback on"),
  failed: msg("Failed"),
  "needs-you": msg("Waiting for you"),
  done: msg("Finished"),
  merged: msg("Merged"),
} as const;

/** What moved since the last visit on an earlier day; the user can fold it away. */
function ActivityRecap() {
  const m = useMessages();
  const activity = useKanbanStore((state) => state.activity);
  const recapSince = useKanbanStore((state) => state.activityRecapSince);
  // Read once per mount: the recap is about this visit.
  const [now] = useState(() => Date.now());
  const recap = activityRecap(activity, recapSince, now);
  if (recap === null) return null;
  return (
    <details open className="mx-3 mt-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
      <summary className="cursor-pointer font-medium">
        <T>
          Since{" "}
          <Var>
            <RelativeTime timestamp={recap.since} />
          </Var>
        </T>
      </summary>
      <ul className="mt-1.5 flex flex-col gap-1">
        {recap.groups.map((group) => {
          const Icon = KIND_ICON[group.kind];
          return (
            <li key={group.kind} className="flex items-start gap-2">
              <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", KIND_TONE[group.kind])} />
              <span className="min-w-0">
                <span className="text-muted-foreground">{m(RECAP_LABEL[group.kind])}</span>{" "}
                {group.titles.join(", ")}
              </span>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/** Everything that happened to the user's work, newest first; each entry opens what it is about. */
export function KanbanActivity() {
  const gt = useGT();
  const navigate = useNavigate();
  const activity = useKanbanStore((state) => state.activity);
  const clearActivity = useKanbanStore((state) => state.clearActivity);
  const open = (entry: (typeof activity)[number]) => {
    const threadRef = entry.threadKey === undefined ? null : parseScopedThreadKey(entry.threadKey);
    if (threadRef !== null) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: threadRef.environmentId, threadId: threadRef.threadId },
      });
      return;
    }
    if (entry.url !== undefined) window.open(entry.url, "_blank", "noopener,noreferrer");
  };
  if (activity.length === 0) {
    return (
      <p className="p-6 text-sm text-muted-foreground">
        <T>
          Nothing yet. Feedback on your merge requests, finished runs, threads waiting for you and
          cards you move show up here.
        </T>
      </p>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ActivityRecap />
      <div className="flex justify-end px-3 pt-2">
        <Button size="xs" variant="ghost" onClick={clearActivity}>
          <T>Clear</T>
        </Button>
      </div>
      <ol className="min-h-0 flex-1 overflow-y-auto px-3 pb-3" aria-label={gt`Activity`}>
        {activity.map((entry) => {
          const Icon = KIND_ICON[entry.kind];
          const clickable = entry.threadKey !== undefined || entry.url !== undefined;
          return (
            <li key={entry.id} className="flex items-center gap-2 border-b last:border-b-0">
              <button
                type="button"
                disabled={!clickable}
                onClick={() => open(entry)}
                className="flex min-w-0 flex-1 items-start gap-3 px-1 py-2.5 text-left enabled:hover:bg-accent/50"
              >
                <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", KIND_TONE[entry.kind])} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm text-foreground">{entry.title}</span>
                  <span className="text-xs text-muted-foreground">{entry.text}</span>
                </span>
                <span className="shrink-0 font-mono text-xs text-muted-foreground">
                  <RelativeTime timestamp={entry.at} />
                </span>
              </button>
              {entry.kind === "feedback" && entry.request !== undefined ? (
                <HandleFeedbackButton request={entry.request} />
              ) : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

import { ForkQuestionSnooze } from "./ForkInboxSnooze";
import { snoozedQuestionUntil } from "./ForkInboxSnooze.logic";
import { lazy, Suspense, useState } from "react";
import { forkInboxLabel } from "@t3tools/client-runtime/state/thread-requests";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import type { RuntimeRequestId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { PendingUserInput } from "../../session-logic";
import { ComposerBanner } from "./ComposerBanner";
import { Button } from "../ui/button";

const BotDecisions = lazy(() =>
  import("../ForkBotQuestions").then((module) => ({ default: module.ForkThreadDecisions })),
);
export function ForkInboxBar(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  now: string;
  botAsks: number;
  requests: readonly PendingUserInput[];
  selected: RuntimeRequestId | null;
  select: (id: RuntimeRequestId | null) => void;
}) {
  const gt = useGT();
  const [review, setReview] = useState(false);
  if (!props.requests.length && !props.botAsks) return null;
  const nowMs = Date.parse(props.now);
  const activeRequest = props.requests.find((r) => r.requestId === props.selected);
  const count = props.requests.filter((r) => !snoozedQuestionUntil(r.questions[0], nowMs)).length;
  const bar = (
    <>
      {review && props.botAsks > 0 && !props.selected && (
        <Suspense fallback={<span>{gt`Loading questions…`}</span>}>
          <BotDecisions environmentId={props.environmentId} threadId={props.threadId} />
        </Suspense>
      )}
      <div className="flex w-full min-w-0 items-center gap-2 px-3 py-1 text-xs">
        <Link
          to="/bots/questions"
          className="shrink-0 font-medium text-muted-foreground hover:text-foreground"
        >
          {gt`Inbox`}
          {count > 0 && " · " + count}
        </Link>
        <div className="flex min-w-0 gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {props.botAsks > 0 && (
            <Button
              size="xs"
              variant={review ? "secondary" : "ghost"}
              aria-expanded={review && !props.selected}
              onClick={() => {
                props.select(null);
                setReview(!review || !!props.selected);
              }}
            >
              {gt`Questions`} · {props.botAsks}
            </Button>
          )}
          {props.requests.map((request) => {
            const active = props.selected === request.requestId;
            const q = request.questions[0];
            const until = snoozedQuestionUntil(q, nowMs);
            if (until)
              return (
                <ForkQuestionSnooze
                  key={request.requestId}
                  environmentId={props.environmentId}
                  threadId={props.threadId}
                  request={request}
                  wake={{ now: props.now, until, label: forkInboxLabel(request) }}
                />
              );
            if (active && props.requests.length === 1) return null;
            return (
              <Button
                key={request.requestId}
                size="xs"
                variant={active ? "secondary" : "ghost"}
                aria-pressed={active}
                title={q?.question}
                aria-label={q?.question}
                onClick={() => {
                  setReview(false);
                  props.select(active ? null : request.requestId);
                }}
              >
                <span className="max-w-48 truncate">
                  {props.requests.length === 1 && !q?.forkRevision
                    ? q?.question
                    : forkInboxLabel(request)}
                </span>
              </Button>
            );
          })}
        </div>
        {activeRequest?.questions[0]?.forkRevision && (
          <ForkQuestionSnooze
            environmentId={props.environmentId}
            threadId={props.threadId}
            request={activeRequest}
          />
        )}
        {props.selected && (
          <Button
            variant="outline"
            size="xs"
            onClick={() => props.select(null)}
          >{gt`Back to chat`}</Button>
        )}
      </div>
    </>
  );
  return props.selected || review ? (
    <ComposerBanner.Surface detached className="mb-1">
      {bar}
    </ComposerBanner.Surface>
  ) : (
    bar
  );
}

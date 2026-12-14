import {
  ClockIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  InboxIcon,
  MessageCircleIcon,
  MessageCircleQuestionIcon,
} from "lucide-react";
import { ForkQuestionSnooze } from "./ForkInboxSnooze";
import { snoozedQuestionUntil } from "./ForkInboxSnooze.logic";
import { lazy, Suspense, useState } from "react";
import { forkInboxLabel } from "@t3tools/client-runtime/state/thread-requests";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import type { RuntimeRequestId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { PendingUserInput } from "../../session-logic";
import { ComposerBanner } from "./ComposerBanner";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { Button } from "../ui/button";

const BotDecisions = lazy(() =>
  import("../ForkBotQuestions").then((module) => ({ default: module.ForkThreadDecisions })),
);
export function ForkInboxBar(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  now: string;
  botAsks: number;
  dismiss: (id: RuntimeRequestId) => void;
  requests: readonly PendingUserInput[];
  selected: RuntimeRequestId | null;
  ready: readonly PendingUserInput[];
  index: number;
  move: (index: number, review: boolean) => void;
}) {
  const gt = useGT();
  const [review, setReview] = useState(false);
  const { ready, index, move, selected } = props;
  if (!props.requests.length && !props.botAsks) return null;
  const current = ready[index];
  const reviewing = !!selected;
  const botOpen = review && props.botAsks > 0 && !reviewing;
  const count = ready.length;
  const nowMs = Date.parse(props.now);
  const sleeping = props.requests.filter((r) => snoozedQuestionUntil(r.questions[0], nowMs));
  const switchTo = (i: number, answer: boolean) => {
    setReview(false);
    move(i, answer);
  };
  const bar = (
    <>
      {botOpen && (
        <Suspense fallback={<span>{gt`Loading questions…`}</span>}>
          <BotDecisions environmentId={props.environmentId} threadId={props.threadId} />
        </Suspense>
      )}
      <div className="@container flex w-full min-w-0 items-center gap-1 px-2 py-1.5 text-xs text-muted-foreground">
        {current && (
          <>
            <Button
              size="xs"
              variant={reviewing || botOpen ? "ghost" : "secondary"}
              aria-pressed={!reviewing && !botOpen}
              onClick={() => switchTo(index, false)}
            >
              <MessageCircleIcon className="hidden @min-[25rem]:block" />
              {gt`Chat`}
            </Button>
            <Button
              size="xs"
              variant={reviewing ? "secondary" : "ghost"}
              aria-pressed={reviewing}
              onClick={() => switchTo(index, true)}
            >
              <MessageCircleQuestionIcon className="hidden @min-[23rem]:block" />
              <span className="max-w-[clamp(4rem,calc(100cqw-16rem),12rem)] truncate">
                {reviewing ? gt`Questions` : forkInboxLabel(current)}
              </span>
            </Button>
          </>
        )}
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {props.botAsks > 0 && (
            <Button
              size="xs"
              variant={botOpen ? "secondary" : "ghost"}
              aria-expanded={botOpen}
              onClick={() => {
                move(index, false);
                setReview(!botOpen);
              }}
            >
              {gt`Tasks`} · {props.botAsks}
            </Button>
          )}
          {sleeping.length > 0 && (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={gt({ context: "sidebar section" })`Snoozed`}
                  />
                }
              >
                <ClockIcon />
                {sleeping.length}
              </MenuTrigger>
              <MenuPopup align="end" side="top">
                {sleeping.map((request) => (
                  <ForkQuestionSnooze
                    key={request.requestId}
                    environmentId={props.environmentId}
                    threadId={props.threadId}
                    request={request}
                    wake={{
                      now: props.now,
                      until: request.questions[0]!.forkSnoozedUntil!,
                      label: forkInboxLabel(request),
                    }}
                  />
                ))}
              </MenuPopup>
            </Menu>
          )}
        </div>
        {count > 1 && (
          <>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Previous question`}
              onClick={() => switchTo((index + count - 1) % count, reviewing)}
            >
              <ChevronLeftIcon />
            </Button>
            <span aria-live="polite" className="shrink-0 tabular-nums">
              {index + 1} / {count}
            </span>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Next question`}
              onClick={() => switchTo((index + 1) % count, reviewing)}
            >
              <ChevronRightIcon />
            </Button>
          </>
        )}
        {reviewing && current?.questions[0]?.forkRevision && (
          <ForkQuestionSnooze
            compact
            dismiss={current.dismissible ? () => props.dismiss(current.requestId) : undefined}
            environmentId={props.environmentId}
            threadId={props.threadId}
            request={current}
          />
        )}
        {!reviewing && (
          <Link
            to="/bots/questions"
            aria-label={gt`Inbox`}
            className="grid size-7 shrink-0 place-items-center rounded-md hover:bg-muted hover:text-foreground"
          >
            <InboxIcon className="size-4" />
          </Link>
        )}
      </div>
    </>
  );
  return botOpen ? (
    <ComposerBanner.Surface detached className="mb-1">
      {bar}
    </ComposerBanner.Surface>
  ) : (
    bar
  );
}

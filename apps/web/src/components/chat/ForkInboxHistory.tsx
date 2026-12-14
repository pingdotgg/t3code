import { CircleCheckIcon, CircleMinusIcon, MessageCircleQuestionIcon } from "lucide-react";
import { forkInboxHistory, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { use } from "react";
import { useGT } from "gt-react";
import ChatMarkdown from "../ChatMarkdown";
import { TimelineRowCtx } from "./timelineRowContext";
import { ThreadFindTimelineContext } from "./ThreadFindProvider";

export function ForkInboxHistory({
  item,
  children,
}: {
  item: OrchestrationV2TurnItem;
  children: React.ReactNode;
}) {
  const gt = useGT();
  const { threadRef, workspaceRoot } = use(TimelineRowCtx);
  const find = use(ThreadFindTimelineContext);
  const record = forkInboxHistory(item);
  if (!record) return null;
  const status =
    item.status === "waiting"
      ? gt`Open`
      : item.status === "cancelled"
        ? record.reason
          ? gt`Withdrawn`
          : gt`Dismissed`
        : gt`Answered`;
  const hasAnswer = Boolean(record.answer);
  const { topic } = record;
  const Icon = hasAnswer
    ? CircleCheckIcon
    : item.status === "waiting"
      ? MessageCircleQuestionIcon
      : CircleMinusIcon;
  return (
    <details
      key={find?.activeFindMatch?.entryId === item.id ? "match" : "normal"}
      open={find?.activeFindMatch?.entryId === item.id}
      className="group/decision my-1 text-sm"
    >
      <summary
        className="-mx-1.5 flex w-fit max-w-full cursor-pointer list-none items-center gap-2 rounded-lg px-1.5 py-1.5 text-muted-foreground hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden"
        aria-label={[status, record.question, record.answer].filter(Boolean).join(". ")}
      >
        <Icon
          aria-hidden
          className={
            hasAnswer
              ? "size-4 shrink-0 text-success"
              : item.status === "waiting"
                ? "size-4 shrink-0 text-primary"
                : "size-4 shrink-0"
          }
        />
        {topic ? (
          <span
            className="max-w-[50%] truncate group-open/decision:whitespace-normal group-open/decision:wrap-anywhere"
            data-thread-find-text="true"
          >
            {topic}
          </span>
        ) : (
          <span
            className="line-clamp-2 break-words group-open/decision:line-clamp-none"
            data-thread-find-text="true"
          >
            {record.question}
          </span>
        )}
        {hasAnswer ? (
          <span
            className="line-clamp-1 min-w-0 break-words font-medium text-foreground group-open/decision:line-clamp-none group-open/decision:whitespace-pre-wrap"
            data-thread-find-text="true"
          >
            {record.answer}
          </span>
        ) : item.status === "cancelled" ? (
          <span className="shrink-0 text-xs">{status}</span>
        ) : null}
      </summary>
      <div className="ms-3 mb-3 mt-1 space-y-2 border-s-2 ps-4 text-muted-foreground">
        {topic && (
          <p className="font-medium text-foreground" data-thread-find-text="true">
            {record.question}
          </p>
        )}
        <div data-thread-find-text="true">
          <ChatMarkdown
            text={record.context}
            cwd={workspaceRoot}
            threadRef={threadRef ?? undefined}
          />
        </div>
        {record.options.map((option) => (
          <p key={option} data-thread-find-text="true">
            {option}
          </p>
        ))}
        {record.reason && <p data-thread-find-text="true">{record.reason}</p>}
        {record.revisions.map(({ lines, id, version }) => (
          <section key={id} className="space-y-1 border-t pt-2">
            <span className="text-xs">v{version}</span>
            <p className="whitespace-pre-wrap wrap-anywhere" data-thread-find-text="true">
              {lines.join("\n")}
            </p>
          </section>
        ))}
        {children}
      </div>
    </details>
  );
}

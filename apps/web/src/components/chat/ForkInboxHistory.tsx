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
  return (
    <details
      key={find?.activeFindMatch?.entryId === item.id ? "match" : "normal"}
      open={find?.activeFindMatch?.entryId === item.id}
      className="my-2 rounded-lg border bg-muted/20 px-3 py-2 text-sm"
    >
      <summary className="cursor-pointer break-words">
        <span className="text-xs font-medium text-muted-foreground">{status} · </span>
        <span data-thread-find-text="true">{record.question}</span>
        {record.answer && (
          <span className="mt-1 block whitespace-pre-wrap font-medium" data-thread-find-text="true">
            {record.answer}
          </span>
        )}
      </summary>
      <div className="mt-2 space-y-2 border-t pt-2 text-muted-foreground">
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

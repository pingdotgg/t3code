import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import { OrchestratorMcpThreadSendInput, type ThreadId } from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import { T, Var, useGT } from "gt-react";
import { ChevronDownIcon, MessagesSquareIcon } from "lucide-react";
import { useState } from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { formatShortTimestamp, formatFullTimestamp } from "../../timestampFormat";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

const isSend = Schema.is(OrchestratorMcpThreadSendInput);

interface Exchange {
  id: string;
  peer: string;
  incoming: boolean;
  text: string;
  at: number;
}

// Use only the open thread's loaded history. Opening Lineage must not subscribe to every child.
export function threadExchanges(projection: ThreadStructure, title: (id: ThreadId) => string) {
  const rows: Exchange[] = [];
  for (const message of projection.messages) {
    if (
      message.threadId !== projection.thread.id ||
      message.role !== "user" ||
      (!message.linkedSender && !message.senderThreadId) ||
      !message.text.trim()
    )
      continue;
    const peer =
      message.linkedSender?.title || (message.senderThreadId && title(message.senderThreadId));
    if (peer)
      rows.push({
        id: "in:" + message.id,
        peer,
        incoming: true,
        text: message.text,
        at: DateTime.toEpochMillis(message.createdAt),
      });
  }
  for (const agent of projection.subagents) {
    const id = agent.childThreadId ?? agent.remoteChild?.threadId;
    if (!id || agent.threadId !== projection.thread.id) continue;
    const peer = agent.title || agent.remoteChild?.title || (agent.remoteChild ? id : title(id));
    if (agent.prompt.trim())
      rows.push({
        id: "task:" + agent.id,
        peer,
        incoming: false,
        text: agent.prompt,
        at: DateTime.toEpochMillis(agent.startedAt ?? agent.updatedAt),
      });
    if (agent.result?.trim() && agent.completedAt)
      rows.push({
        id: "result:" + agent.id,
        peer,
        incoming: true,
        text: agent.result,
        at: DateTime.toEpochMillis(agent.completedAt),
      });
  }
  for (const { item, visibility } of projection.visibleTurnItems) {
    if (
      visibility !== "local" ||
      item.type !== "dynamic_tool" ||
      item.status !== "completed" ||
      resolveT3McpToolId(item.toolName) !== "t3_thread_send"
    )
      continue;
    const input = item.input;
    if (!isSend(input)) continue;
    const peer = input.environmentId ? input.threadId : title(input.threadId);
    rows.push({
      id: "out:" + item.id,
      peer,
      incoming: false,
      text: input.message,
      at: DateTime.toEpochMillis(item.completedAt ?? item.updatedAt),
    });
  }
  return rows.sort((a, b) => b.at - a.at || Number(b.incoming) - Number(a.incoming));
}

export function ThreadMessages({ rows, current }: { rows: readonly Exchange[]; current: string }) {
  const gt = useGT();
  const format = useClientSettings((s) => s.timestampFormat);
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(10);
  const more = Math.min(10, rows.length - limit);
  return (
    <div>
      <ThreadDetailsControl aria-expanded={open} onClick={() => setOpen(!open)}>
        <MessagesSquareIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className="min-w-0 flex-1 truncate">{gt`Thread messages`}</span>
        <span className="text-xs font-normal tabular-nums text-muted-foreground">
          {rows.length}
        </span>
        <ChevronDownIcon aria-hidden className={open ? "size-4" : "size-4 -rotate-90"} />
      </ThreadDetailsControl>
      {open && (
        <div className="max-h-64 overflow-y-auto px-2">
          {rows.slice(0, limit).map(({ id, peer, incoming, text, at }, index) => {
            const time = new Date(at).toISOString();
            return (
              <details key={id} className="group/exchange border-t border-border/60 text-xs">
                <summary className="cursor-pointer list-none rounded-md px-1 py-2 hover:bg-foreground/5">
                  <span className="flex items-center gap-1.5 font-medium" dir="ltr">
                    <span className="min-w-0 flex-1 truncate group-open/exchange:whitespace-normal group-open/exchange:[overflow-wrap:anywhere]">
                      {current}
                    </span>
                    <svg
                      aria-label={incoming ? gt`Received` : gt`Sent`}
                      role="img"
                      width="42"
                      height="14"
                      viewBox="0 0 42 14"
                      className={
                        incoming ? "shrink-0 rotate-180 text-success" : "shrink-0 text-info"
                      }
                    >
                      <path
                        d="M1 7H40 M35 2L40 7L35 12"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                      {index === 0 && (
                        <circle
                          cx="3"
                          cy="7"
                          r="3"
                          fill="currentColor"
                          className="motion-safe:animate-thread-packet motion-reduce:hidden"
                        />
                      )}
                    </svg>
                    <span className="min-w-0 flex-1 truncate group-open/exchange:whitespace-normal group-open/exchange:[overflow-wrap:anywhere]">
                      {peer}
                    </span>
                    <time
                      className="text-2xs font-normal tabular-nums text-muted-foreground"
                      dateTime={time}
                      aria-label={formatFullTimestamp(time, format)}
                    >
                      {formatShortTimestamp(time, format)}
                    </time>
                  </span>
                  <span className="mt-1 line-clamp-2 text-muted-foreground group-open/exchange:hidden [overflow-wrap:anywhere]">
                    {text.slice(0, 240)}
                  </span>
                </summary>
                <p className="select-text px-1 pb-2 whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {text}
                </p>
              </details>
            );
          })}
          {more > 0 && (
            <ThreadDetailsControl onClick={() => setLimit(limit + more)}>
              <T>
                Show <Var>{more}</Var> more
              </T>
            </ThreadDetailsControl>
          )}
        </div>
      )}
    </div>
  );
}

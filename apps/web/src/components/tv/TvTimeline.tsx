import type { OrchestrationV2ProjectedTurnItem, ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { T, useGT } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useThreadHistory, useThreadVisibleTurnItems } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useClientSettings } from "~/hooks/useSettings";
import { formatShortTimestamp } from "~/timestampFormat";
import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { TV_GLASS, TV_MUTED, TvButton } from "./TvControls";

export function TvTimeline({
  thread,
  cwd,
}: {
  thread: ScopedThreadRef | null;
  cwd?: string | undefined;
}) {
  const gt = useGT();
  const entries = useThreadVisibleTurnItems(thread);
  const history = useThreadHistory(thread);
  const loadEarlier = useAtomCommand(threadEnvironment.loadEarlierHistory);
  const [limit, setLimit] = useState(100);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the conversation pinned to the last message unless the viewer scrolled back
  useLayoutEffect(() => {
    const element = scroller.current;
    if (entries.length > 0 && element && pinned.current) element.scrollTop = element.scrollHeight;
  }, [entries]);
  const visible = entries.filter(
    ({ item }) =>
      item.type === "user_message" ||
      item.type === "assistant_message" ||
      item.type === "file_change" ||
      item.type === "command_execution" ||
      item.type === "proposed_plan",
  );
  return (
    <div
      ref={scroller}
      onScroll={(event) => {
        const el = event.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
      }}
      aria-label={gt("Conversation")}
      className={`${TV_GLASS} min-h-20 min-w-0 flex-1 overflow-auto overscroll-contain p-3`}
    >
      {visible.length === 0 ? (
        <p className={`${TV_MUTED} p-3`}>
          <T>Messages will appear here.</T>
        </p>
      ) : null}
      <div className="grid gap-3">
        {thread && (history.hasMoreHistory || visible.length > limit) ? (
          <TvButton
            disabled={history.loading}
            onClick={() => {
              pinned.current = false;
              setLimit(limit + 100);
              if (visible.length <= limit)
                void loadEarlier({
                  environmentId: thread.environmentId,
                  input: { threadId: thread.threadId },
                });
            }}
          >
            {history.loading ? <T>Loading earlier messages…</T> : <T>Show earlier messages</T>}
          </TvButton>
        ) : null}
        {history.error ? (
          <p role="alert" className="text-(--silk-rose)">
            {history.error}
          </p>
        ) : null}
        {visible.slice(-limit).map((row) => (
          <TvTimelineRow key={row.item.id} row={row} thread={thread} cwd={cwd} />
        ))}
      </div>
    </div>
  );
}

function TvTimelineRow({
  row,
  thread,
  cwd,
}: {
  row: OrchestrationV2ProjectedTurnItem;
  thread: ScopedThreadRef | null;
  cwd?: string | undefined;
}) {
  const { item } = row;
  const [expanded, setExpanded] = useState(false);
  const format = useClientSettings((settings) => settings.timestampFormat);
  if (
    item.type === "user_message" ||
    item.type === "assistant_message" ||
    item.type === "proposed_plan"
  ) {
    return (
      <article
        className={cn(
          "min-w-0 rounded-xl border border-(--silk-soft-edge) bg-(--silk-surface-glass) p-3",
          item.type === "user_message" && "bg-(--silk-surface-well)",
        )}
      >
        <header className="mb-1 flex items-center justify-between gap-2">
          <h3 className="font-semibold text-(--silk-violet)">
            {item.type === "user_message" ? (
              <T>You</T>
            ) : item.type === "proposed_plan" ? (
              <T>Proposed plan</T>
            ) : (
              <T>Agent</T>
            )}
          </h3>
          <time className={`${TV_MUTED} font-mono text-tv-small`}>
            {formatShortTimestamp(DateTime.formatIso(item.updatedAt), format)}
          </time>
        </header>
        {item.type === "user_message" ? (
          <p className="break-words whitespace-pre-wrap">{item.text}</p>
        ) : (
          <ChatMarkdown
            appearance="dark"
            text={item.type === "proposed_plan" ? item.markdown : item.text}
            cwd={cwd}
            threadRef={thread ?? undefined}
            environmentId={thread?.environmentId}
            isStreaming={item.streaming}
            className="text-tv-base leading-relaxed"
          />
        )}
      </article>
    );
  }
  if (item.type === "command_execution") {
    return (
      <details className="min-w-0 rounded-xl border border-(--silk-soft-edge) bg-(--silk-surface-glass) px-3">
        <summary className="min-h-12 cursor-pointer truncate py-2.5 font-mono text-tv-small text-(--silk-cyan)">
          {item.input}
        </summary>
        {item.output ? (
          <pre className="mb-3 max-h-64 overflow-auto whitespace-pre-wrap">{item.output}</pre>
        ) : null}
      </details>
    );
  }
  if (item.type !== "file_change") return null;
  return (
    <details
      onToggle={(event) => setExpanded(event.currentTarget.open)}
      className="min-w-0 rounded-xl border border-(--silk-soft-edge) bg-(--silk-surface-deep) px-3"
    >
      <summary className="min-h-12 cursor-pointer truncate py-2.5 font-mono text-tv-small">
        {item.fileName} <span className="text-(--silk-green)">+{item.additions ?? "–"}</span>{" "}
        <span className="text-(--silk-rose)">−{item.deletions ?? "–"}</span>
      </summary>
      {expanded && thread ? <TvFileChange thread={thread} row={row} cwd={cwd} /> : null}
    </details>
  );
}

function TvFileChange({
  thread,
  row,
  cwd,
}: {
  thread: ScopedThreadRef;
  row: OrchestrationV2ProjectedTurnItem;
  cwd: string | undefined;
}) {
  const gt = useGT();
  const inline = row.item.type === "file_change" && row.item.diffStr;
  const query = useEnvironmentQuery(
    inline
      ? null
      : orchestrationEnvironment.turnItem({
          environmentId: thread.environmentId,
          input: {
            threadId: row.sourceThreadId,
            itemId: row.sourceItemId,
            revision: DateTime.formatIso(row.item.updatedAt),
          },
        }),
  );
  const item = query.data?.item;
  const patch = inline || (item?.type === "file_change" ? item.diffStr : null);
  const previous = item?.type === "file_change" ? item.oldStr : undefined;
  const next = item?.type === "file_change" ? item.newStr : undefined;
  if (!patch && !previous && !next) {
    return (
      <p className={`${TV_MUTED} pb-3`}>
        {query.isPending
          ? gt("Loading changes…")
          : (query.error ?? gt("No inline patch was reported."))}
      </p>
    );
  }
  return (
    <div className="mb-3 max-h-64 overflow-auto">
      {patch ? (
        <ChatMarkdown
          appearance="dark"
          text={"~~~diff\n" + patch.slice(0, 16_000) + "\n~~~"}
          cwd={cwd}
          className="text-tv-small"
        />
      ) : (
        <div className="grid gap-2 font-mono text-tv-small">
          {previous ? (
            <pre className="overflow-x-auto text-(--silk-rose)">{previous.slice(0, 8_000)}</pre>
          ) : null}
          {next ? (
            <pre className="overflow-x-auto text-(--silk-green)">{next.slice(0, 8_000)}</pre>
          ) : null}
        </div>
      )}
    </div>
  );
}

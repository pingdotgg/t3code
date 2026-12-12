import { useGT, useMessages, plural, part } from "gt-react";

import { useOpenLink } from "~/browser/useOpenLink";
import { InlineButton } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { PluginCardShell } from "../../core/PluginCardShell";
import type { PluginCardRendererProps } from "../../core/types";
import { PluginCardActionButton } from "../shared/PluginCardActionButton";
import { withUniqueKeys } from "../shared/cardFormat.logic";
import { hiddenRowCount, queueTitle, readAgeLabel, rowMeta } from "./reviewdeskQueueCard.logic";

export function ReviewdeskQueueCard({
  card,
  threadRef,
}: PluginCardRendererProps<"reviewdesk.queue">) {
  const gt = useGT();
  const messages = useMessages();
  const openLink = useOpenLink(threadRef);
  const data = card.data;
  // oxlint-disable-next-line react/purity -- Sample the clock on render so settled cards need no timer.
  const now = Date.now();
  const readAge = readAgeLabel(data.readAt, now, messages);
  const hidden = hiddenRowCount(data);
  const actions = card.actions.map((action) =>
    action.id === "refresh"
      ? { ...action, label: gt({ context: "verb, reload the reviewdesk queue" })`Refresh` }
      : action,
  );

  const openMergeRequest = (url: string) => {
    openLink(url).catch((error: unknown) => {
      toastManager.add({
        type: "error",
        title: gt`Could not open the merge request`,
        description: error instanceof Error ? error.message : undefined,
      });
    });
  };

  return (
    <div className="@container/reviewdesk-queue">
      <PluginCardShell
        label={gt`Whose turn`}
        title={
          <>
            <span>{queueTitle(data, messages)}</span>
            {readAge === "" ? null : (
              <time dateTime={data.readAt} className="font-normal text-muted-foreground">
                {readAge}
              </time>
            )}
          </>
        }
        actions={
          <PluginCardActionButton
            card={{ ...card, actions }}
            actionId="refresh"
            threadRef={threadRef}
          />
        }
      >
        {data.status === "failed" ? (
          <p className="px-3 pb-2 text-xs text-muted-foreground">
            {gt`reviewdesk did not answer. Refresh to try again.`}
          </p>
        ) : (
          <>
            {data.rows.length === 0 ? null : (
              <ul className="px-3 pb-1">
                {withUniqueKeys(data.rows, (row) => row.ref).map(({ key, item: row }) => (
                  <li
                    key={key}
                    className="border-t border-border/60 py-2.5 first:border-t-0 first:pt-0.5"
                  >
                    <p className="text-sm [--inline-button-text-align:start] [--inline-button-white-space:normal] [&_[data-slot=inline-button]]:max-w-full">
                      <InlineButton
                        type="button"
                        aria-label={`${row.ref} · ${row.title}`}
                        onClick={() => openMergeRequest(row.url)}
                      >
                        <span className="wrap-anywhere">{row.title}</span>
                      </InlineButton>
                    </p>
                    <p className="mt-1 text-xs wrap-anywhere whitespace-pre-wrap text-secondary-label">
                      {rowMeta(row, now, messages)}
                    </p>
                  </li>
                ))}
              </ul>
            )}
            {hidden > 0 ? (
              <p className="px-3 pb-2 text-xs text-muted-foreground">
                {gt`${plural({ count: hidden }, { one: part`${{ count: hidden }} more in reviewdesk`, other: part`${{ count: hidden }} more in reviewdesk` })}`}
              </p>
            ) : null}
          </>
        )}
      </PluginCardShell>
    </div>
  );
}

import { T, useGT, useMessages } from "gt-react";
import { CloudCheckIcon, CloudOffIcon, CloudSyncIcon, CloudAlertIcon } from "lucide-react";

import { formatRelativeTimeLabel } from "~/timestampFormat";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { actionKey, useInbox } from "./useInbox";

export function InboxSyncStatus() {
  const gt = useGT();
  const messages = useMessages();
  const {
    sync,
    loading,
    offline,
    error,
    canRefresh,
    rateLimited,
    acting,
    outboxAction,
    onDevice,
    refresh,
  } = useInbox();
  const count = sync.reduce((total, source) => total + source.outbox.length, 0);
  const failed = sync.some((source) => source.stale || source.outbox.some((entry) => entry.reason));
  const Icon = offline
    ? CloudOffIcon
    : error || failed
      ? CloudAlertIcon
      : loading || count
        ? CloudSyncIcon
        : CloudCheckIcon;
  const syncedAt = sync.reduce<number | undefined>(
    (latest, source) =>
      source.syncedAt !== undefined && (latest === undefined || source.syncedAt > latest)
        ? source.syncedAt
        : latest,
    undefined,
  );
  const statusLabel = offline
    ? gt`Offline`
    : error || failed
      ? gt`Sync issue`
      : loading || count
        ? gt`Syncing…`
        : syncedAt !== undefined
          ? gt`Synced ${{
              time: formatRelativeTimeLabel(new Date(syncedAt).toISOString(), undefined, messages),
            }}`
          : gt`Synced`;
  return (
    <Popover>
      <SharedTooltipTrigger
        label={statusLabel}
        render={
          <PopoverTrigger
            render={<Button variant="ghost-muted" size="icon-sm" aria-label={statusLabel} />}
          />
        }
      >
        <Icon className={failed || error ? "text-warning-foreground" : undefined} />
      </SharedTooltipTrigger>
      <PopoverPopup align="end" width="md">
        <div className="flex items-center justify-between gap-2">
          <PopoverTitle>
            <T>Sync status</T>
          </PopoverTitle>
          <Button variant="outline" size="sm" onClick={refresh} disabled={!canRefresh}>
            <T>Refresh</T>
          </Button>
        </div>
        <section className="mt-3 space-y-2 text-xs">
          <h3 className="font-medium">
            <T>From GitHub</T>
          </h3>
          {sync.map((source) => (
            <div
              key={source.environmentId}
              className="flex items-center justify-between gap-3 text-muted-foreground"
            >
              <span className="truncate">
                {source.label} · @{source.viewer}
              </span>
              <span className="shrink-0">
                {source.rateLimited
                  ? gt`Rate limited`
                  : source.offline
                    ? gt`Offline`
                    : source.stale
                      ? gt`Out of date`
                      : null}
                {source.syncedAt !== undefined ? (
                  <>
                    {source.rateLimited || source.offline || source.stale ? " · " : null}
                    <time dateTime={new Date(source.syncedAt).toISOString()}>
                      {formatRelativeTimeLabel(
                        new Date(source.syncedAt).toISOString(),
                        undefined,
                        messages,
                      )}
                    </time>
                  </>
                ) : source.rateLimited || source.offline || source.stale ? null : (
                  gt`Connected`
                )}
              </span>
            </div>
          ))}
          {loading && !rateLimited ? (
            <p className="text-muted-foreground">
              <T>Syncing…</T>
            </p>
          ) : null}
          {error ? (
            <p role={rateLimited ? "status" : "alert"} className="text-warning-foreground">
              {error}
            </p>
          ) : null}
        </section>
        <section className="mt-3 max-h-64 space-y-2 overflow-y-auto border-t pt-3 text-xs">
          <div className="flex justify-between gap-2">
            <h3 className="font-medium">
              <T>Outbox</T>
            </h3>
            <span className="text-muted-foreground tabular-nums">{count}</span>
          </div>
          {!count ? (
            <p className="text-muted-foreground">
              <T>No pending actions</T>
            </p>
          ) : null}
          {sync.map((source) =>
            source.outbox.map((entry) => (
              <div
                className="space-y-1.5 rounded-md border p-2"
                key={actionKey(source.environmentId, source.accountId, entry)}
              >
                <p className="truncate font-medium">
                  <T>Mark as done</T> · {entry.repository ?? source.viewer} #
                  {entry.number || entry.threadId}
                </p>
                {entry.reason ? (
                  <p className="text-muted-foreground">
                    {entry.reason === "rate-limited"
                      ? gt`GitHub has paused requests.`
                      : entry.reason === "denied"
                        ? gt`GitHub denied access to notifications.`
                        : entry.reason === "account-changed" || entry.reason === "unavailable"
                          ? gt`Reconnect the original GitHub account.`
                          : gt`GitHub request failed.`}
                  </p>
                ) : null}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    {onDevice(source.environmentId, source.accountId, entry) && source.offline
                      ? gt`Waiting for connection`
                      : entry.retryAt === null
                        ? gt`Failed`
                        : entry.reason
                          ? gt`Retry scheduled`
                          : gt`Pending`}
                  </span>
                  <div className="flex items-center gap-1">
                    {entry.reason &&
                    !(entry.reason === "rate-limited" && entry.retryAt !== null) ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={source.offline || acting}
                        onClick={() =>
                          void outboxAction(source.environmentId, source.accountId, entry, "retry")
                        }
                      >
                        <T>Retry</T>
                      </Button>
                    ) : null}
                    {entry.reason || entry.attempts === 0 ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={
                          (source.offline &&
                            !onDevice(source.environmentId, source.accountId, entry)) ||
                          acting
                        }
                        onClick={() =>
                          void outboxAction(
                            source.environmentId,
                            source.accountId,
                            entry,
                            "discard",
                          )
                        }
                      >
                        <T>Discard</T>
                      </Button>
                    ) : null}
                  </div>
                </div>
              </div>
            )),
          )}
        </section>
      </PopoverPopup>
    </Popover>
  );
}

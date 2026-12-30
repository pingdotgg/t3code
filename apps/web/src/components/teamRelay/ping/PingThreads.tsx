import { useAtomValue } from "@effect/atom-react";
import {
  type InboxPage,
  firstThreadVisit,
  threadRows,
  threadReadMark,
} from "@t3tools/client-runtime/state/ping-inbox";
import {
  pingActivity,
  pingScope,
  type PingActivity,
} from "@t3tools/client-runtime/state/ping-sidebar";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect } from "react";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useInboxUpdate } from "./PingActivityUpdate";
import { Button } from "../../ui/button";
import { Skeleton } from "../../ui/skeleton";
import { TeamRelayAvatar } from "../TeamRelayAvatar";
import { channelTitle, displayName } from "../teamRelayChat.logic";

const imported = new WeakSet<PingActivity>();

export function PingThreads({
  environmentId,
  inbox,
  overview,
  loadOlder,
}: {
  environmentId: EnvironmentId;
  inbox: InboxPage;
  loadOlder: () => Promise<void>;
  overview: TeamRelayChatOverview;
}) {
  const gt = useGT();
  const entries = useAtomValue(teamRelayEnvironment.pingDocument(environmentId, "threads"));
  const activity = useAtomValue(pingActivity(pingScope(environmentId, overview.me)));
  const update = useInboxUpdate(environmentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Import the previous session shortcut once after the synced document arrives.
  useEffect(() => {
    if (!entries || imported.has(activity)) return;
    imported.add(activity);
    const initial = firstThreadVisit(activity.read().threads, entries, Date.now());
    if (initial.changes.length)
      void update(initial).then((result) => {
        if (result === "failed") imported.delete(activity);
      });
  }, [activity, entries, update]);
  if (!entries) return <Skeleton className="h-20 w-full" />;
  const rows = threadRows(inbox, overview, entries);
  if (!rows.length && !inbox.hasMore)
    return (
      <p role="status" className="py-10 text-center text-sm text-muted-foreground">
        {gt`No followed threads yet. Choose Follow thread on a message or join a thread by replying.`}
      </p>
    );
  return (
    <>
      <Button
        className="self-end"
        variant="outline"
        size="sm"
        onClick={() =>
          void update({
            doc: "threads",
            changes: threadReadMark(entries, Date.now()),
          })
        }
      >{gt`Mark all read`}</Button>
      <ul className="divide-y divide-border">
        {rows.map(({ thread, key, unread, unreadCount, at }) => {
          const group = overview.channels.find((c) => c.groupId === thread.groupId)!;
          return (
            <li key={key} className="py-1">
              <Link
                to="/ping/chat"
                search={{ c: "g:" + thread.groupId, m: thread.id, thread: true }}
                className="flex gap-3 rounded-md px-2 py-3 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <TeamRelayAvatar pubkey={thread.author} people={overview.people} size={36} />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
                    <span className="truncate font-semibold">{channelTitle(group, overview)}</span>
                    {unreadCount ? (
                      <span className="font-semibold text-info-foreground">{gt`${{ count: unreadCount }} unread`}</span>
                    ) : null}
                    <time className="ms-auto text-xs text-muted-foreground">
                      {new Date(at).toLocaleString([], {
                        month: "short",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                      })}
                    </time>
                  </div>
                  <p className="line-clamp-2 text-sm">
                    <bdi className="font-medium">{displayName(thread.author, overview.people)}</bdi>
                    {" · "}
                    {thread.text || gt`Attachment`}
                  </p>
                  {unread.length ? (
                    <div className="mt-1 space-y-1 border-s-2 border-primary/50 ps-3">
                      {unread.map((reply) => (
                        <p key={reply.id} dir="auto" className="line-clamp-2 text-sm">
                          <bdi className="font-medium">
                            {displayName(reply.author, overview.people)}
                          </bdi>
                          {" · "}
                          {reply.text || gt`Attachment`}
                        </p>
                      ))}
                    </div>
                  ) : null}
                  <span className="text-xs text-info-foreground">
                    {group.archived ? gt`Open thread` : gt`Open and reply`}
                  </span>
                </div>
              </Link>
            </li>
          );
        })}
      </ul>
      {inbox.hasMore ? (
        <Button variant="outline" onClick={() => void loadOlder()}>{gt`Load older`}</Button>
      ) : null}
    </>
  );
}

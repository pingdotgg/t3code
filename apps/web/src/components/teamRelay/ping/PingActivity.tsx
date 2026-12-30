import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../../ui/toast";
import { useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import {
  activityRows,
  type ActivityFilter,
  type InboxPage,
  type ActivityRow,
} from "@t3tools/client-runtime/state/ping-inbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  activityRead,
  readAll,
  inboxPageSize,
  type PingInboxInput,
} from "@t3tools/contracts/pingInbox";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { Link, Navigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { AlarmClockIcon, MailIcon, MailOpenIcon } from "lucide-react";
import { useState } from "react";
import { useNowAfterDeadlines } from "~/hooks/useDeadline";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useInboxUpdate } from "./PingActivityUpdate";
import { useComms } from "../../comms/CommsPage";
import { Button } from "../../ui/button";
import { Skeleton } from "../../ui/skeleton";
import { TeamRelayAvatar } from "../TeamRelayAvatar";
import { channelTitle, displayName } from "../teamRelayChat.logic";
import { PingThreads } from "./PingThreads";

export function PingActivityPage({ view }: PingInboxInput) {
  const { environmentId } = useComms();
  const config = useServerConfigs().get(environmentId);
  if (!config) return <Skeleton className="h-10 w-full" />;
  if (!isPingFeatureOn(config, view)) return <Navigate to="/ping/chat" replace />;
  return <Inbox key={environmentId} environmentId={environmentId} view={view} />;
}

function Inbox({ view, environmentId }: PingInboxInput & { environmentId: EnvironmentId }) {
  const gt = useGT();
  const allowed = useAtomValue(teamRelayEnvironment.updatePingState.permissionAtom(environmentId));
  const overview = useEnvironmentQuery(
    allowed ? teamRelayEnvironment.chatOverview({ environmentId, input: {} }) : null,
  );
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const people = overview.data;
  const input = {
    view,
    filter,
    ...(filter === "apps"
      ? { bots: people?.people.filter((p) => p.bot).map((p) => p.pubkey) ?? [] }
      : {}),
  };
  const inbox = useEnvironmentQuery(
    allowed ? teamRelayEnvironment.pingInbox({ environmentId, input }) : null,
  );
  const data = inbox.data && !("error" in inbox.data) ? inbox.data : null;
  const error =
    overview.error ??
    inbox.error ??
    (inbox.data && "error" in inbox.data ? inbox.data.error : null);
  const older = useAtomCommand(teamRelayEnvironment.pingInboxOlder, { reportFailure: false });
  const loadOlder = async () => {
    if (!data?.hasMore) return;
    const result = await older({ environmentId, input: { subscriptionId: data.subscriptionId } });
    if (result._tag === "Failure")
      toastManager.add({
        type: "error",
        title: teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`,
      });
  };
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-gutter-both">
      <div className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-5 sm:px-6">
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-xl font-semibold">
            {view === "activity" ? gt`Activity` : gt`Threads`}
          </h1>
          <Button render={<Link to="/ping/chat" />} size="sm" variant="ghost">
            {gt`Back to chat`}
          </Button>
        </div>
        <p className="text-sm text-muted-foreground">
          {view === "activity"
            ? gt`Activity from the last 30 days. Confidential messages are excluded.`
            : gt`Threads from the last 30 days. Confidential messages are excluded.`}
        </p>
        {!allowed ? (
          <p role="alert">{gt`You don't have access to this inbox.`}</p>
        ) : error ? (
          <div role="alert">
            {error}{" "}
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                overview.refresh();
                inbox.refresh();
              }}
            >{gt`Retry`}</Button>
          </div>
        ) : !people || (data && data.me !== people.me) ? (
          <Skeleton className="h-20 w-full" />
        ) : view === "threads" ? (
          !data ? (
            <Skeleton className="h-20 w-full" />
          ) : (
            <PingThreads
              environmentId={environmentId}
              inbox={data}
              overview={people}
              loadOlder={loadOlder}
            />
          )
        ) : (
          <Activity
            filter={filter}
            setFilter={setFilter}
            environmentId={environmentId}
            inbox={data}
            overview={people}
            loadOlder={loadOlder}
          />
        )}
      </div>
    </div>
  );
}

function Activity({
  filter,
  setFilter,
  loadOlder,
  environmentId,
  inbox,
  overview,
}: {
  environmentId: EnvironmentId;
  inbox: InboxPage | null;
  filter: ActivityFilter;
  setFilter: (filter: ActivityFilter) => void;
  loadOlder: () => Promise<void>;
  overview: TeamRelayChatOverview;
}) {
  const gt = useGT();
  const [localLimit, setLocalLimit] = useState(inboxPageSize("activity"));
  const limit = Math.max(localLimit, inbox?.activity.length ?? 0);
  const entries = useAtomValue(teamRelayEnvironment.pingDocument(environmentId, "activity"));
  const later = useAtomValue(teamRelayEnvironment.pingDocument(environmentId, "later"));
  const update = useInboxUpdate(environmentId);
  const now = useNowAfterDeadlines(
    Object.values(later ?? {}).flatMap(({ value }) =>
      value?.state === "in_progress" && value.remindAt !== undefined ? [value.remindAt] : [],
    ),
  );
  const rows = inbox ? activityRows(inbox, overview, filter, later, now) : [];
  const filters = {
    all: gt`All`,
    mentions: gt`Mentions`,
    threads: gt`Threads`,
    reactions: gt`Reactions`,
    apps: gt`Apps`,
  };
  const mark = (id: string, read: boolean) =>
    void update({ doc: "activity", changes: [{ id, value: { read } }] });
  if (!entries) return <Skeleton className="h-20 w-full" />;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1" role="group" aria-label={gt`Filter activity`}>
          {(Object.keys(filters) as ActivityFilter[]).map((key) => (
            <Button
              key={key}
              size="sm"
              variant={filter === key ? "secondary" : "ghost"}
              aria-pressed={filter === key}
              onClick={() => {
                setFilter(key);
                setLocalLimit(inboxPageSize("activity"));
              }}
            >
              {filters[key]}
            </Button>
          ))}
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void update(readAll(entries, Date.now()))}
        >
          {gt`Mark all read`}
        </Button>
      </div>
      {!inbox ? (
        <Skeleton className="h-20 w-full" />
      ) : !rows.length ? (
        <p role="status" className="py-10 text-center text-sm text-muted-foreground">
          {gt`No recent activity here.`}
        </p>
      ) : null}
      <ul className="divide-y divide-border">
        {rows.slice(0, limit).map((row) => (
          <ActivityItem
            key={row.id}
            row={row}
            overview={overview}
            read={activityRead(entries, row)}
            mark={mark}
          />
        ))}
      </ul>
      {inbox && (inbox.hasMore || rows.length > limit) ? (
        <Button
          variant="outline"
          onClick={() =>
            inbox.hasMore ? void loadOlder() : setLocalLimit(limit + inboxPageSize("activity"))
          }
        >{gt`Load older`}</Button>
      ) : null}
    </>
  );
}

function ActivityItem({
  row,
  overview,
  read,
  mark,
}: {
  row: ActivityRow;
  overview: TeamRelayChatOverview;
  read: boolean;
  mark: (id: string, read: boolean) => void;
}) {
  const gt = useGT();
  const who = row.kind === "reminder" ? "" : displayName(row.author, overview.people);
  const key = row.kind === "reminder" ? row.conversationKey : "g:" + row.groupId;
  const group = overview.channels.find((c) => c.groupId === key?.slice(2));
  const where = group ? channelTitle(group, overview) : "";
  const label =
    row.kind === "reminder"
      ? gt`Reminder`
      : row.kind === "reaction"
        ? gt`${{ name: who }} reacted ${{ emoji: row.reaction ?? "" }}`
        : row.kind === "mention"
          ? gt`${{ name: who }} mentioned you`
          : row.kind === "invite"
            ? gt`${{ name: who }} added you`
            : gt`${{ name: who }} replied`;
  const action = read ? gt`Mark unread` : gt`Mark read`;
  const content = (
    <>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {!read ? (
          <span className="size-2 shrink-0 rounded-full bg-primary">
            <span className="sr-only">{gt`Unread`}</span>
          </span>
        ) : null}
        <span className="truncate">{where}</span>
        <time className="shrink-0">
          {new Date(row.at).toLocaleString([], {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          })}
        </time>
      </div>
      <p className={read ? "text-sm" : "text-sm font-semibold"}>{label}</p>
      {row.text ? (
        <p dir="auto" className="line-clamp-2 text-sm text-muted-foreground">
          {row.text}
        </p>
      ) : null}
    </>
  );
  return (
    <li className="flex items-start gap-3 rounded-md px-2 py-3 hover:bg-muted/50">
      {row.kind === "reminder" ? (
        <AlarmClockIcon aria-hidden className="size-8 p-1 text-muted-foreground" />
      ) : (
        <TeamRelayAvatar size={32} pubkey={row.author} people={overview.people} />
      )}
      {key ? (
        <Link
          className="min-w-0 flex-1 rounded-sm focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          to="/ping/chat"
          search={{ c: key, ...(row.target ? { m: row.target } : {}) }}
          onClick={() => {
            if (!read) mark(row.id, true);
          }}
        >
          {content}
        </Link>
      ) : (
        <div className="min-w-0 flex-1">{content}</div>
      )}
      <Button
        size="icon-sm"
        variant="ghost"
        title={action}
        aria-label={action + ", " + label}
        onClick={() => mark(row.id, !read)}
      >
        {read ? <MailIcon /> : <MailOpenIcon />}
      </Button>
    </li>
  );
}

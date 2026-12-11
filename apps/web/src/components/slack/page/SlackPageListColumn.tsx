import {
  SlackError,
  type EnvironmentId,
  type SlackConversationList,
  type SlackListTab,
  type SlackRow,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import * as Schema from "effect/Schema";
import { InboxIcon, SearchIcon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useEnvironmentQuery, type EnvironmentQueryView } from "~/state/query";
import { slackEnvironment } from "~/state/slack";

import { Button } from "../../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../../ui/input-group";
import { Skeleton } from "../../ui/skeleton";
import { Toggle, ToggleGroup } from "../../ui/toggle-group";
import { SlackReconnectingBanner } from "../SlackConnectionStates";
import { SlackRowList } from "../SlackRowList";
import { useSlackLoadDeadline } from "../useSlackLoadDeadline";
import { SlackPageSearchStatus } from "./SlackPageSearchStatus";
import {
  groupSlackActivityRows,
  slackHoldFreshRows,
  slackKnownUnread,
  slackPageListTab,
  slackRateLimit,
  slackSearchQuery,
  type SlackPageSearch,
  type SlackPageTab,
} from "./slackPage.logic";

interface SlackPageListColumnProps {
  readonly environmentId: EnvironmentId;
  readonly search: SlackPageSearch;
  readonly activityRows: ReadonlyArray<SlackRow>;
  readonly activityCount: number;
  readonly reconnecting: boolean;
  readonly selectedConversationKey: string | null;
  readonly onOpenRow: (row: SlackRow) => void;
  readonly onNavigate: (patch: SlackPageSearch) => void;
  /** Shown in place of the tab's list while `search.q` is set. */
  readonly searchResults: ReactNode;
}

const isSlackError = Schema.is(SlackError);

/** A failure the page already explains elsewhere: Slack is signed out or its tool is missing. */
function slackNotConnectedFailure(failure: unknown): boolean {
  return (
    isSlackError(failure) &&
    (failure.reason === "unauthenticated" || failure.reason === "missing-tool")
  );
}

const PAGE_TABS: ReadonlyArray<SlackPageTab> = ["activity", "dms", "threads", "channels"];

function isPageTab(value: unknown): value is SlackPageTab {
  return PAGE_TABS.some((tab) => tab === value);
}

export function SlackPageSection({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <section aria-label={label} className="pb-1">
      <h3 className="select-none px-3 pt-2 pb-1 text-xs font-medium text-muted-foreground">
        {label}
      </h3>
      {children}
    </section>
  );
}

function SkeletonRow({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex h-15 items-center gap-2.5 px-2.5">
      <Skeleton shape="pill" className="size-6 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <Skeleton className="h-3 w-32" />
        {children}
      </div>
    </div>
  );
}

export function SlackPageRowsSkeleton() {
  return (
    <div aria-hidden className="flex flex-col pt-1">
      <SkeletonRow>
        <Skeleton className="h-3 w-11/12" />
      </SkeletonRow>
      <SkeletonRow>
        <Skeleton className="h-3 w-3/4" />
      </SkeletonRow>
      <SkeletonRow>
        <Skeleton className="h-3 w-4/5" />
      </SkeletonRow>
      <SkeletonRow>
        <Skeleton className="h-3 w-2/3" />
      </SkeletonRow>
    </div>
  );
}

function SlackPageEmpty({
  icon,
  title,
  description,
  action,
}: {
  readonly icon?: ReactNode;
  readonly title: string;
  readonly description?: string;
  readonly action?: ReactNode;
}) {
  return (
    <Empty size="compact">
      <EmptyHeader>
        {icon === undefined ? null : <EmptyMedia>{icon}</EmptyMedia>}
        <EmptyTitle>{title}</EmptyTitle>
        {description === undefined ? null : <EmptyDescription>{description}</EmptyDescription>}
      </EmptyHeader>
      {action === undefined ? null : <EmptyContent>{action}</EmptyContent>}
    </Empty>
  );
}

function SlackPageQueryRetry({
  title,
  disabled = false,
  onRetry,
}: {
  readonly title: string;
  readonly disabled?: boolean;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  return (
    <SlackPageEmpty
      title={title}
      action={
        <Button size="sm" variant="outline" disabled={disabled} onClick={onRetry}>
          {gt("Try again")}
        </Button>
      }
    />
  );
}

function slackBusyTitle(gt: ReturnType<typeof useGT>, retryAfterSeconds: number | undefined) {
  return retryAfterSeconds === undefined
    ? gt("Slack is busy. Try again in a moment.")
    : gt("Slack is busy. Try again in {count, plural, one {# second} other {# seconds}}.", {
        count: retryAfterSeconds,
      });
}

export function SlackPageQueryBody<A>({
  query,
  failedTitle,
  children,
}: {
  readonly query: EnvironmentQueryView<A>;
  readonly failedTitle: string;
  readonly children: (data: A) => ReactNode;
}) {
  const gt = useGT();
  const { expired, retry } = useSlackLoadDeadline({
    waiting: query.data === null && query.isPending,
    refresh: query.refresh,
  });
  const busy = slackRateLimit(query.failure);
  if (query.data !== null) {
    // The rows stay; a failed refresh only adds a way to try again.
    const noticeTitle =
      query.failure === null || slackNotConnectedFailure(query.failure)
        ? null
        : busy === null
          ? failedTitle
          : slackBusyTitle(gt, busy.retryAfterSeconds);
    return (
      <>
        {noticeTitle === null ? null : (
          <div role="status" className="flex items-center gap-2 px-3 py-2">
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">{noticeTitle}</p>
            <Button size="xs" variant="outline" disabled={query.isPending} onClick={retry}>
              {gt("Try again")}
            </Button>
          </div>
        )}
        {children(query.data)}
      </>
    );
  }
  if (query.error === null && query.isPending) {
    return expired ? (
      <SlackPageQueryRetry title={gt("Slack is busy. Try again in a moment.")} onRetry={retry} />
    ) : (
      <SlackPageRowsSkeleton />
    );
  }
  return (
    <SlackPageQueryRetry
      title={busy === null ? failedTitle : slackBusyTitle(gt, busy.retryAfterSeconds)}
      disabled={query.isPending && !expired}
      onRetry={retry}
    />
  );
}

function conversationsQuery(environmentId: EnvironmentId, tab: SlackListTab) {
  return slackEnvironment.conversations({ environmentId, input: { tab } });
}

function SlackPageList({
  environmentId,
  tab,
  query,
  selectedConversationKey,
  onOpenRow,
}: {
  readonly environmentId: EnvironmentId;
  readonly tab: SlackListTab;
  readonly query: EnvironmentQueryView<SlackConversationList>;
  readonly selectedConversationKey: string | null;
  readonly onOpenRow: (row: SlackRow) => void;
}) {
  const gt = useGT();
  const empty =
    tab === "dms" ? (
      <SlackPageEmpty title={gt("No direct messages yet")} />
    ) : tab === "threads" ? (
      <SlackPageEmpty
        title={gt("No threads yet")}
        description={gt("Threads you've replied in show up here")}
      />
    ) : (
      <SlackPageEmpty
        title={gt("No recent channels")}
        description={gt("Channels you've posted or been mentioned in show up here")}
      />
    );
  return (
    <SlackPageQueryBody query={query} failedTitle={gt("Couldn't load conversations")}>
      {(list) => (
        <>
          {list.stale && list.rows.length > 0 ? (
            <p className="px-3 pt-2 pb-1 text-xs text-muted-foreground">
              {gt("Slack's search limit was reached, so this list may be out of date.")}
            </p>
          ) : null}
          {tab === "channels" && list.rows.length > 0 ? (
            <h3 className="select-none px-3 pt-2 pb-1 text-xs font-medium text-muted-foreground">
              {gt("Recent")}
            </h3>
          ) : null}
          <SlackRowList
            environmentId={environmentId}
            rows={list.rows}
            grouping="flat"
            dismissible={false}
            selectedConversationKey={selectedConversationKey}
            onOpenRow={onOpenRow}
            empty={empty}
          />
          {tab === "channels" && list.rows.length > 0 ? (
            <p className="px-3 pt-2 text-xs text-muted-foreground">
              {gt("Showing channels you've been active in recently.")}
            </p>
          ) : null}
        </>
      )}
    </SlackPageQueryBody>
  );
}

export function SlackPageListColumn({
  environmentId,
  search,
  activityRows,
  activityCount,
  reconnecting,
  selectedConversationKey,
  onOpenRow,
  onNavigate,
  searchResults,
}: SlackPageListColumnProps) {
  const gt = useGT();
  const tab = search.tab ?? "activity";
  const query = search.q;
  const [draft, setDraft] = useState(query ?? "");
  const [draftFor, setDraftFor] = useState(query);
  if (draftFor !== query) {
    setDraftFor(query);
    setDraft(query ?? "");
  }

  const [held, setHeld] = useState(() =>
    slackHoldFreshRows(
      { conversationKey: selectedConversationKey, rowKeys: new Set() },
      activityRows,
      selectedConversationKey,
    ),
  );
  const nextHeld = slackHoldFreshRows(held, activityRows, selectedConversationKey);
  if (nextHeld !== held) setHeld(nextHeld);

  const listTab = slackPageListTab(tab, query);
  const listQuery = useEnvironmentQuery(
    listTab === null ? null : conversationsQuery(environmentId, listTab),
  );
  const [knownUnread, setKnownUnread] = useState<Readonly<Partial<Record<SlackListTab, number>>>>(
    {},
  );
  if (listTab !== null && listQuery.data !== null) {
    const nextKnownUnread = slackKnownUnread(knownUnread, listTab, listQuery.data.rows);
    if (nextKnownUnread !== knownUnread) setKnownUnread(nextKnownUnread);
  }

  const [lastLists, setLastLists] = useState<
    Readonly<Partial<Record<SlackListTab, SlackConversationList>>>
  >({});
  if (listTab !== null && listQuery.data !== null && lastLists[listTab] !== listQuery.data) {
    setLastLists({ ...lastLists, [listTab]: listQuery.data });
  }
  const shownListQuery =
    listTab === null || listQuery.data !== null
      ? listQuery
      : { ...listQuery, data: lastLists[listTab] ?? null };

  const counts: Readonly<Record<SlackPageTab, number>> = {
    activity: activityCount,
    dms: knownUnread.dms ?? 0,
    threads: knownUnread.threads ?? 0,
    channels: 0,
  };
  const labels: Readonly<Record<SlackPageTab, string>> = {
    activity: gt("Activity"),
    dms: gt("DMs"),
    threads: gt("Threads"),
    channels: gt("Channels"),
  };

  const submit = () => {
    const next = slackSearchQuery(draft);
    onNavigate({ q: next ?? undefined });
  };
  const clear = () => {
    setDraft("");
    onNavigate({ q: undefined });
  };

  let body: ReactNode;
  if (query !== undefined) {
    body = searchResults;
  } else if (tab === "activity") {
    const groups = groupSlackActivityRows(activityRows, held.rowKeys);
    const section = (label: string, rows: ReadonlyArray<SlackRow>) =>
      rows.length === 0 ? null : (
        <SlackPageSection label={label}>
          <SlackRowList
            environmentId={environmentId}
            rows={rows}
            grouping="flat"
            dismissible
            selectedConversationKey={selectedConversationKey}
            onOpenRow={onOpenRow}
            empty={null}
          />
        </SlackPageSection>
      );
    body =
      activityRows.length === 0 ? (
        <SlackPageEmpty
          icon={<InboxIcon aria-hidden className="size-6 text-muted-foreground" />}
          title={gt("You're all caught up")}
          description={gt("Mentions, replies in your threads and direct messages show up here")}
        />
      ) : (
        <>
          {section(gt("New"), groups.fresh)}
          {section(gt("Earlier"), groups.earlier)}
        </>
      );
  } else {
    body = (
      <SlackPageList
        key={tab}
        environmentId={environmentId}
        tab={tab}
        query={shownListQuery}
        selectedConversationKey={selectedConversationKey}
        onOpenRow={onOpenRow}
      />
    );
  }

  return (
    <>
      <div className="flex shrink-0 flex-col gap-2 px-3 pb-2">
        {reconnecting ? <SlackReconnectingBanner /> : null}
        <InputGroup>
          <InputGroupAddon>
            <SearchIcon aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            value={draft}
            placeholder={gt("Search Slack")}
            aria-label={gt("Search Slack")}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") {
                event.preventDefault();
                submit();
              } else if (event.key === "Escape") {
                event.preventDefault();
                clear();
              }
            }}
          />
          {draft === "" ? null : (
            <InputGroupAddon align="inline-end">
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Clear search")}
                onClick={clear}
              >
                <XIcon aria-hidden />
              </Button>
            </InputGroupAddon>
          )}
        </InputGroup>
        <SlackPageSearchStatus environmentId={environmentId} query={query} />
        <ToggleGroup
          aria-label={gt("Slack lists")}
          value={query === undefined ? [tab] : []}
          onValueChange={(value) => {
            const next = value[0];
            if (!isPageTab(next)) return;
            setDraft("");
            onNavigate({ tab: next, q: undefined });
          }}
        >
          {PAGE_TABS.map((pageTab) => (
            <Toggle key={pageTab} value={pageTab}>
              <span className="flex items-center gap-1">
                {labels[pageTab]}
                {counts[pageTab] > 0 ? (
                  <span className="text-muted-foreground tabular-nums">{counts[pageTab]}</span>
                ) : null}
              </span>
            </Toggle>
          ))}
        </ToggleGroup>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-1.5 pb-3">
        {body}
      </div>
    </>
  );
}

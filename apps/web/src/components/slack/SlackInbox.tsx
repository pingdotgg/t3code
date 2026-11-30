import {
  slackConversationKey,
  type EnvironmentId,
  type SlackConversationRef,
  type SlackRow,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ExternalLinkIcon, InboxIcon, MoreHorizontalIcon, SettingsIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  SlackNotConnectedState,
  SlackReconnectingBanner,
  SlackUnavailableState,
} from "./SlackConnectionStates";
import { SlackConversationReader } from "./SlackConversationReader";
import { SlackRowList } from "./SlackRowList";
import { filterSlackActivity, type SlackActivityFilter } from "./slackPresentation.logic";
import { useSlackActivity } from "./useSlackActivity";

interface SlackInboxProps {
  readonly environmentId: EnvironmentId | null;
  readonly conversation: SlackConversationRef | null;
  readonly onOpenConversation: (conversation: SlackConversationRef) => void;
  readonly onBack: () => void;
}

function SkeletonRow({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex gap-2.5 px-3 py-2.5">
      <Skeleton shape="pill" className="mt-px size-6 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 pt-1">
        <Skeleton className="h-3 w-32" />
        {children}
        <Skeleton className="h-2.5 w-24" />
      </div>
    </div>
  );
}

function SlackRowsSkeleton() {
  return (
    <div aria-hidden className="flex flex-col px-1.5 pt-2">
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

function FilterToggle({
  value,
  label,
  tooltip,
}: {
  readonly value: SlackActivityFilter;
  readonly label: string;
  readonly tooltip: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Toggle value={value} />}>{label}</TooltipTrigger>
      <TooltipPopup>{tooltip}</TooltipPopup>
    </Tooltip>
  );
}

export function SlackInbox({
  environmentId,
  conversation,
  onOpenConversation,
  onBack,
}: SlackInboxProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const { state, failed, retry } = useSlackActivity(environmentId);
  const [filter, setFilter] = useState<SlackActivityFilter>("needs-you");
  const [openedRowKey, setOpenedRowKey] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const readerRef = useRef<HTMLDivElement>(null);

  const status = state?.status;
  const live = status?._tag === "connected" || status?._tag === "reconnecting";
  const teamId = live ? status.teamId : undefined;
  const rows = state?.rows ?? [];
  const reading = conversation !== null && environmentId !== null;
  const readerRow: SlackRow | undefined =
    conversation === null
      ? undefined
      : (rows.find(
          (row) =>
            row.key === openedRowKey &&
            slackConversationKey(row.ref) === slackConversationKey(conversation),
        ) ??
        rows.find((row) => slackConversationKey(row.ref) === slackConversationKey(conversation)));

  const openRow = (row: SlackRow) => {
    setOpenedRowKey(row.key);
    flushSync(() => onOpenConversation(row.ref));
    readerRef.current?.querySelector<HTMLElement>("button")?.focus();
  };
  const back = () => {
    flushSync(() => onBack());
    if (openedRowKey === null) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-slack-row-key="${CSS.escape(openedRowKey)}"] > button`)
      ?.focus();
  };

  const emptyView = (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyMedia>
          <InboxIcon aria-hidden className="size-6 text-muted-foreground" />
        </EmptyMedia>
        <EmptyTitle>
          {filter === "needs-you" ? gt("Nothing needs you") : gt("Nothing here")}
        </EmptyTitle>
        <EmptyDescription>
          {filter === "needs-you"
            ? gt("Mentions and direct messages show up here")
            : gt("Mentions, direct messages and replies in your threads show up here")}
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );

  let body: ReactNode;
  if (environmentId === null || failed) {
    body = <SlackUnavailableState onRetry={retry} />;
  } else if (
    status === undefined ||
    (status._tag === "reconnecting" && status.userId === undefined)
  ) {
    body = <SlackRowsSkeleton />;
  } else if (status._tag === "not-connected") {
    body = <SlackNotConnectedState status={status} environmentId={environmentId} />;
  } else {
    body = (
      <>
        {status._tag === "reconnecting" ? (
          <div className="shrink-0 px-2 pb-1.5">
            <SlackReconnectingBanner />
          </div>
        ) : null}
        <div
          ref={listRef}
          className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-1.5 pb-3"
        >
          <SlackRowList
            environmentId={environmentId}
            rows={filterSlackActivity(rows, filter)}
            grouping="new-earlier"
            dismissible
            onOpenRow={openRow}
            empty={emptyView}
          />
        </div>
      </>
    );
  }

  const controls = environmentId !== null && !failed && live;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {conversation !== null && environmentId !== null ? (
        <div ref={readerRef} className="flex min-h-0 flex-1 flex-col">
          <SlackConversationReader
            key={`${environmentId}|${slackConversationKey(conversation)}`}
            environmentId={environmentId}
            conversation={conversation}
            placement="panel"
            row={readerRow}
            onBack={back}
          />
        </div>
      ) : null}
      <div hidden={reading} className="flex min-h-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center gap-2 ps-4 pe-2">
          <h2 className="text-sm font-medium text-foreground">{gt("Slack")}</h2>
          {controls ? (
            <>
              <ToggleGroup
                aria-label={gt("Filter")}
                className="ms-auto"
                value={[filter]}
                onValueChange={(value) => {
                  const next = value[0];
                  if (next === "needs-you" || next === "all") setFilter(next);
                }}
              >
                <FilterToggle
                  value="needs-you"
                  label={gt("Needs you")}
                  tooltip={gt("Mentions and direct messages")}
                />
                <FilterToggle
                  value="all"
                  label={gt("All")}
                  tooltip={gt("Also replies in threads you're in")}
                />
              </ToggleGroup>
              <Menu>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <MenuTrigger
                        render={
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            aria-label={gt("Slack options")}
                          />
                        }
                      >
                        <MoreHorizontalIcon aria-hidden className="size-3.5" />
                      </MenuTrigger>
                    }
                  />
                  <TooltipPopup>{gt("Slack options")}</TooltipPopup>
                </Tooltip>
                <MenuPopup align="end" side="bottom">
                  {teamId === undefined ? null : (
                    <MenuItem
                      onClick={() =>
                        window.open(
                          `https://app.slack.com/client/${teamId}`,
                          "_blank",
                          "noopener,noreferrer",
                        )
                      }
                    >
                      <ExternalLinkIcon aria-hidden />
                      {gt("Open Slack")}
                    </MenuItem>
                  )}
                  <MenuItem
                    onClick={() => void navigate({ to: "/settings/source-control", hash: "slack" })}
                  >
                    <SettingsIcon aria-hidden />
                    {gt("Slack settings")}
                  </MenuItem>
                </MenuPopup>
              </Menu>
            </>
          ) : null}
        </div>
        {body}
      </div>
    </div>
  );
}

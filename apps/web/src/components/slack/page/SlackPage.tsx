import { slackConversationKey, slackUnseenCount, type SlackRow } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowLeftIcon,
  ExternalLinkIcon,
  MessagesSquareIcon,
  MoreHorizontalIcon,
  SettingsIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { RightPanelResizeHandle } from "~/components/preview/RightPanelResizeHandle";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { RESIZABLE_WIDTH_PROPERTY, useResizableWidth } from "~/hooks/useResizableWidth";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useEnvironment } from "~/state/environments";

import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../../ui/empty";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../ui/menu";
import { SidebarInset } from "../../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { SlackNotConnectedState, SlackUnavailableState } from "../SlackConnectionStates";
import { SlackConversationReader } from "../SlackConversationReader";
import { useSlackActivity } from "../useSlackActivity";
import { SlackPageListColumn, SlackPageRowsSkeleton } from "./SlackPageListColumn";
import { SlackPageSearchResults } from "./SlackPageSearchResults";
import { slackPageConversation, slackSettingsLink, type SlackPageSearch } from "./slackPage.logic";
import {
  SLACK_LIST_DEFAULT_WIDTH,
  SLACK_LIST_MAX_WIDTH,
  SLACK_LIST_MIN_WIDTH,
  SLACK_LIST_WIDTH_STORAGE_KEY,
  slackListMaxWidth,
} from "./slackListWidth";
import { useSlackPageEnvironment } from "./useSlackPageEnvironmentId";

export function SlackPage() {
  const gt = useGT();
  const navigate = useNavigate({ from: "/slack" });
  const search = useSearch({ from: "/_chat/slack" });
  const { environmentId, unavailable } = useSlackPageEnvironment();
  const environmentLabel = useEnvironment(environmentId)?.label;
  const { state, failed, retry } = useSlackActivity(environmentId);
  const [openedRow, setOpenedRow] = useState<SlackRow | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [listMaxWidth, setListMaxWidth] = useState(SLACK_LIST_MAX_WIDTH);
  const {
    width: listWidth,
    setWidth: setListWidth,
    handlers: listResizeHandlers,
  } = useResizableWidth({
    storageKey: SLACK_LIST_WIDTH_STORAGE_KEY,
    defaultWidth: SLACK_LIST_DEFAULT_WIDTH,
    minWidth: SLACK_LIST_MIN_WIDTH,
    maxWidth: listMaxWidth,
    edge: "right",
  });
  // The shared handle spreads its handlers onto the separator, the only way to give it a double-click.
  const listHandleHandlers = {
    ...listResizeHandlers,
    onDoubleClick: () => setListWidth(SLACK_LIST_DEFAULT_WIDTH),
  };
  const backRef = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef<{
    readonly whenSelected: string | null;
    readonly focus: "back" | { readonly rowKey: string | undefined };
  } | null>(null);

  const conversation = slackPageConversation(search);
  const selectedKey = conversation === null ? null : slackConversationKey(conversation);
  const status = state?.status;
  const live =
    environmentId !== null &&
    !unavailable &&
    !failed &&
    (status?._tag === "connected" ||
      (status?._tag === "reconnecting" && status.userId !== undefined));
  const teamId = live ? status.teamId : undefined;
  const rows = state?.rows ?? [];
  const readerRow =
    selectedKey === null
      ? undefined
      : openedRow !== null && slackConversationKey(openedRow.ref) === selectedKey
        ? openedRow
        : rows.find((row) => slackConversationKey(row.ref) === selectedKey);

  const updateSearch = (patch: SlackPageSearch) =>
    void navigate({ search: (previous) => ({ ...previous, ...patch }), replace: true });
  const openRow = (row: SlackRow) => {
    setOpenedRow(row);
    pendingFocus.current = { whenSelected: slackConversationKey(row.ref), focus: "back" };
    updateSearch({ channel: row.ref.channelId, thread: row.ref.threadTs });
  };
  const closeConversation = () => {
    pendingFocus.current = { whenSelected: null, focus: { rowKey: readerRow?.key } };
    updateSearch({ channel: undefined, thread: undefined });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus once the URL change has swapped the narrow panes
  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null || target.whenSelected !== selectedKey) return;
    pendingFocus.current = null;
    if (target.focus === "back") {
      backRef.current?.focus();
      return;
    }
    const { rowKey } = target.focus;
    const rowButton =
      rowKey === undefined
        ? null
        : listRef.current?.querySelector<HTMLElement>(
            `[data-slack-row-key="${CSS.escape(rowKey)}"] button`,
          );
    (rowButton ?? listRef.current?.querySelector<HTMLElement>("input[type=search]"))?.focus();
  }, [selectedKey]);

  let centred: ReactNode = null;
  if (environmentId === null || unavailable || failed) {
    centred = <SlackUnavailableState onRetry={retry} />;
  } else if (status?._tag === "not-connected") {
    centred = <SlackNotConnectedState status={status} environmentId={environmentId} />;
  }

  const header = (
    <WorkspacePageHeader
      electron={isElectron}
      reserveNativeControls={centred !== null}
      className={cn(
        "bg-background",
        centred === null && "wco:@max-3xl/slack-page:pr-(--workspace-native-controls-inset)",
      )}
    >
      <WorkspaceBreadcrumb ariaLabel={gt("Slack breadcrumb")}>
        <WorkspaceBreadcrumbItem current>
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product name */}
          <h1 className="truncate">Slack</h1>
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      {environmentLabel === undefined ? null : (
        <div className="flex min-w-0 overflow-hidden">
          <Badge variant="outline" size="sm">
            {environmentLabel}
          </Badge>
        </div>
      )}
      <div className="min-w-0 flex-1" />
      {live ? (
        <Menu>
          <Tooltip>
            <TooltipTrigger
              render={
                <MenuTrigger
                  render={
                    <Button size="icon-sm" variant="ghost-muted" aria-label={gt("Slack options")} />
                  }
                >
                  <MoreHorizontalIcon aria-hidden />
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
            <MenuItem onClick={() => void navigate(slackSettingsLink(environmentId))}>
              <SettingsIcon aria-hidden />
              {gt("Slack settings")}
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : null}
    </WorkspacePageHeader>
  );

  if (centred !== null) {
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
        <div className="flex min-h-0 flex-1 flex-col bg-background">
          {header}
          <div className="flex min-h-0 flex-1 flex-col">{centred}</div>
        </div>
      </SidebarInset>
    );
  }

  const reader =
    conversation !== null && environmentId !== null ? (
      <SlackConversationReader
        key={slackConversationKey(conversation)}
        environmentId={environmentId}
        placement="page"
        conversation={conversation}
        row={readerRow}
      />
    ) : live ? (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyMedia>
            <MessagesSquareIcon aria-hidden className="size-6 text-muted-foreground" />
          </EmptyMedia>
          <EmptyTitle>{gt("Pick a conversation to read it here")}</EmptyTitle>
        </EmptyHeader>
      </Empty>
    ) : null;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div
        ref={(page) => {
          if (page === null) return;
          const measure = () => setListMaxWidth(slackListMaxWidth(page.clientWidth));
          measure();
          return observeResize(page, measure);
        }}
        className="@container/slack-page flex min-h-0 flex-1 bg-background"
      >
        <div
          ref={listRef}
          style={{ [RESIZABLE_WIDTH_PROPERTY]: `${listWidth}px` } as CSSProperties}
          className={cn(
            "relative flex min-h-0 w-full min-w-0 flex-col border-r border-border @3xl/slack-page:w-(--resizable-width) @3xl/slack-page:shrink-0",
            conversation !== null && "@max-3xl/slack-page:hidden",
          )}
        >
          <RightPanelResizeHandle
            handlers={listHandleHandlers}
            label={gt("Resize list")}
            className="left-auto -right-1 hidden @3xl/slack-page:block"
            tabIndex={0}
            aria-valuenow={listWidth}
            aria-valuemin={SLACK_LIST_MIN_WIDTH}
            aria-valuemax={listMaxWidth}
            onKeyDown={(event) => {
              if (event.altKey || event.ctrlKey || event.metaKey) return;
              let nextWidth: number;
              switch (event.key) {
                case "ArrowRight":
                  nextWidth = listWidth + 16;
                  break;
                case "ArrowLeft":
                  nextWidth = listWidth - 16;
                  break;
                case "Home":
                  nextWidth = SLACK_LIST_MIN_WIDTH;
                  break;
                case "End":
                  nextWidth = listMaxWidth;
                  break;
                default:
                  return;
              }
              event.preventDefault();
              event.stopPropagation();
              setListWidth(nextWidth);
            }}
          />
          {header}
          {live && environmentId !== null ? (
            <SlackPageListColumn
              key={environmentId}
              environmentId={environmentId}
              search={search}
              activityRows={rows}
              activityCount={slackUnseenCount(state ?? undefined)}
              reconnecting={status?._tag === "reconnecting"}
              selectedConversationKey={selectedKey}
              onOpenRow={openRow}
              onNavigate={updateSearch}
              searchResults={
                search.q === undefined ? null : (
                  <SlackPageSearchResults
                    key={search.q}
                    environmentId={environmentId}
                    query={search.q}
                    selectedConversationKey={selectedKey}
                    onOpenRow={openRow}
                  />
                )
              }
            />
          ) : (
            <div className="px-1.5">
              <SlackPageRowsSkeleton />
            </div>
          )}
        </div>
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col @3xl/slack-page:pt-1",
            conversation === null && "@max-3xl/slack-page:hidden",
          )}
        >
          {/* The window's own controls overlay this strip on Windows and Linux. */}
          <div
            aria-hidden
            className="hidden h-(--workspace-topbar-height) shrink-0 drag-region wco:@3xl/slack-page:block"
          />
          {conversation === null ? null : (
            <WorkspacePageHeader electron={isElectron} className="@3xl/slack-page:hidden">
              <Button ref={backRef} size="sm" variant="ghost" onClick={closeConversation}>
                <ArrowLeftIcon aria-hidden />
                {gt("Back")}
              </Button>
            </WorkspacePageHeader>
          )}
          {reader}
        </div>
      </div>
    </SidebarInset>
  );
}

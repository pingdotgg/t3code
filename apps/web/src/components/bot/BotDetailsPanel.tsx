import {
  DEFAULT_BOT_ACTIVITY_WINDOW,
  type BotRouterOverviewSnapshot,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { reconcileBotRouterOverviewWithShells } from "@t3tools/client-runtime/bot-inbox";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { SlidersHorizontalIcon } from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import type { TaskListPlan } from "../../session-logic";
import { useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ThreadDetailsBlocks } from "../chat/ThreadDetailsBlocks";
import { ThreadDetailsCard } from "../chat/ThreadDetailsCard";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsMachineLoad } from "../chat/ThreadDetailsMachineLoad";
import { ThreadDetailsTasks } from "../chat/ThreadDetailsTasks";
import { ThreadRelationshipsPanel } from "../chat/ThreadRelationshipsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { Menu, MenuPopup } from "../ui/menu";
import { BotDetailsItemsMenuItems } from "./BotDetailsItemsMenu";
import { BotInboxPanel } from "./BotInboxPanel";
import { BotInstructionsPanel } from "./BotInstructionsPanel";
import { BotMemoryPanel } from "./BotMemoryPanel";
import {
  BotSupervisedThreadsPanel,
  type BotPanelBackgroundWork,
} from "./BotSupervisedThreadsPanel";
import {
  BOT_DETAILS_BLOCKS,
  BOT_DETAILS_ITEMS,
  moveBotDetailsBlock,
  resolveBotDetailsOrder,
  resolveBotDetailsVisibility,
  type BotDetailsItemId,
} from "./botDetailsItems";
import { useBotInboxActions, type BotInboxActions } from "./useBotInboxActions";

export interface BotDetailsPanelRuntime {
  readonly overview: BotRouterOverviewSnapshot | null;
  readonly overviewLoading: boolean;
  readonly overviewError: string | null;
  readonly inbox: BotInboxActions;
  readonly highlightedItemId?: string | null | undefined;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
  readonly onOpenLedger: () => void;
  readonly onRetryOverview: () => void;
}

interface BotDetailsPanelProps extends Pick<
  ComponentProps<typeof ThreadDetailsCard>,
  "anchor" | "handle"
> {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly taskList: TaskListPlan | null;
  readonly botRuntime?: BotDetailsPanelRuntime | undefined;
  readonly backgroundWork?: BotPanelBackgroundWork | null | undefined;
}

/** Mounted only when a Bot thread opens outside `/bot`, so `/bot` never duplicates its overview query. */
function StandaloneBotInboxSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const navigate = useNavigate();
  const overviewQuery = useEnvironmentQuery(
    serverEnvironment.botRouterOverview({ environmentId, input: {} }),
  );
  const threadShells = useQuietThreadShells();
  const reconciledOverview = reconcileBotRouterOverviewWithShells(
    overviewQuery.data,
    environmentId,
    threadShells,
  );
  const inbox = useBotInboxActions({
    environmentId,
    overview: reconciledOverview,
    onRefresh: () => overviewQuery.refresh(),
  });
  return (
    <BotInboxPanel
      environmentId={environmentId}
      inbox={inbox}
      isLoading={reconciledOverview === null && overviewQuery.isPending}
      error={reconciledOverview === null ? overviewQuery.error : null}
      onRetry={() => overviewQuery.refresh()}
      onOpenLane={(laneThreadId) =>
        void navigate({
          to: "/bot",
          search: { env: environmentId, view: "lanes", lane: laneThreadId },
        })
      }
      onOpenLedger={() =>
        void navigate({ to: "/bot", search: { env: environmentId, view: "ledger" } })
      }
    />
  );
}

export function BotDetailsPanel(props: BotDetailsPanelProps) {
  const gt = useGT();
  const visible = useClientSettings(resolveBotDetailsVisibility);
  const order = useClientSettings(resolveBotDetailsOrder);
  const serverConfig = useServerConfigs().get(props.environmentId);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);

  return (
    <ThreadDetailsCard
      threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
      anchor={props.anchor}
      handle={props.handle}
      wide
      contentKey={`bot:${order.join()}:${BOT_DETAILS_ITEMS.filter((item) => visible[item.id])
        .map((item) => item.id)
        .join()}`}
      onContextMenu={(event) => {
        const target = event.target;
        const selection = window.getSelection();
        if (
          !(target instanceof Element) ||
          !event.currentTarget.contains(target) ||
          target.closest("input, textarea, [contenteditable], a[href]") ||
          (selection &&
            !selection.isCollapsed &&
            (event.currentTarget.contains(selection.anchorNode) ||
              event.currentTarget.contains(selection.focusNode)))
        ) {
          return;
        }
        event.preventDefault();
        setMenuPosition({ x: event.clientX, y: event.clientY });
      }}
    >
      {(density) => {
        const blocks: Record<BotDetailsItemId, ReactNode> = {
          instructions: visible.instructions ? (
            <BotInstructionsPanel environmentId={props.environmentId} />
          ) : null,
          inbox: visible.inbox ? (
            props.botRuntime !== undefined ? (
              <BotInboxPanel
                environmentId={props.environmentId}
                inbox={props.botRuntime.inbox}
                isLoading={props.botRuntime.overview === null && props.botRuntime.overviewLoading}
                error={props.botRuntime.overview === null ? props.botRuntime.overviewError : null}
                onRetry={props.botRuntime.onRetryOverview}
                highlightedItemId={props.botRuntime.highlightedItemId}
                onOpenLane={props.botRuntime.onOpenLane}
                onOpenLedger={props.botRuntime.onOpenLedger}
              />
            ) : (
              <StandaloneBotInboxSection environmentId={props.environmentId} />
            )
          ) : null,
          supervisedThreads: visible.supervisedThreads ? (
            <BotSupervisedThreadsPanel
              environmentId={props.environmentId}
              {...(props.botRuntime !== undefined ? { lanes: props.botRuntime.inbox.lanes } : {})}
              backgroundWork={props.backgroundWork}
            />
          ) : null,
          lineage: visible.lineage ? (
            <ThreadRelationshipsPanel
              environmentId={props.environmentId}
              threadId={props.threadId}
              showLineage
              showSideChats={false}
              isBotThread
              botActivityWindow={
                serverConfig?.settings.botActivityWindow ?? DEFAULT_BOT_ACTIVITY_WINDOW
              }
            />
          ) : null,
          memory: visible.memory ? <BotMemoryPanel environmentId={props.environmentId} /> : null,
          tasks:
            visible.tasks && props.taskList ? (
              <ThreadDetailsTasks plan={props.taskList} compact={density !== "full"} />
            ) : null,
          machineLoad: visible.machineLoad ? (
            <ThreadDetailsMachineLoad environmentId={props.environmentId} />
          ) : null,
        };
        return (
          <>
            <div className="group/details-items">
              <ThreadDetailsBlocks
                order={order}
                blocks={blocks}
                density={density}
                definitions={BOT_DETAILS_BLOCKS}
                onMoveBlock={(activeId, overId) =>
                  updateClientSettings({
                    botDetailsOrder: moveBotDetailsBlock(order, activeId, overId),
                  })
                }
              />

              <div className="p-2 group-has-[[data-thread-details-block]:not(:empty)]/details-items:border-t group-has-[[data-thread-details-block]:not(:empty)]/details-items:border-border/60">
                <ThreadDetailsControl
                  size="xs"
                  variant="ghost"
                  part="row"
                  panel
                  onClick={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    setMenuPosition({ x: rect.left, y: rect.bottom });
                  }}
                >
                  <SlidersHorizontalIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                  <span className={cn("ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    {gt`Customize`}
                  </span>
                </ThreadDetailsControl>
              </div>
            </div>

            <Menu
              open={menuPosition !== null}
              onOpenChange={(open) => !open && setMenuPosition(null)}
            >
              <MenuPopup
                anchor={
                  menuPosition
                    ? {
                        getBoundingClientRect: () =>
                          new DOMRect(menuPosition.x, menuPosition.y, 0, 0),
                      }
                    : undefined
                }
                align="start"
                side="bottom"
              >
                <BotDetailsItemsMenuItems />
              </MenuPopup>
            </Menu>
          </>
        );
      }}
    </ThreadDetailsCard>
  );
}

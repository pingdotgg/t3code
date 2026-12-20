import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { T } from "gt-react";
import { BellRingIcon } from "lucide-react";
import {
  createContext,
  type ComponentProps,
  type RefObject,
  use,
  useLayoutEffect,
  useRef,
} from "react";

import { finishBotMessageJump, useBotMessageJumpStore } from "../../botMessageJump";
import { updateClientSettings } from "../../hooks/useSettings";
import { NO_FLOATING_BOT_FEED_FADE } from "../../lib/floatingBotSpring";
import { useTimelineVisibleTurnItems } from "../../state/entities";
import type { ChatMessage } from "../../types";
import { FloatingBotFeed } from "../floatingBot/FloatingBotFeed";
import type { FloatingBotOptimisticMessage } from "../floatingBot/floatingBotTimeline";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { ThreadTimeline } from "./ThreadTimeline";
import { PendingApprovalCard } from "./TimelinePendingApprovalRow";

const ignore = () => {};

/** Registers the clean feed's jump-to-latest callback for the bottom status bar. */
export const BotCleanFeedScrollToEndRefContext = createContext<RefObject<
  (() => void) | null
> | null>(null);

/** A request the user answers on its own card in the timeline, which this view does not draw. */
function turnItemAwaitsAnswerOnItsCard(item: OrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "secret_request":
      return item.secretStatus === "pending";
    case "link_request":
      return item.linkStatus === "pending";
    case "handoff_request":
      return item.handoffStatus === "pending";
    case "feedback_request":
      return item.feedbackStatus === "pending";
    default:
      return false;
  }
}

/** A queued message waits in the footer's queue, so it is no bubble yet. */
function sendingBubbles(
  messages: ReadonlyArray<ChatMessage>,
): ReadonlyArray<FloatingBotOptimisticMessage> {
  return messages.flatMap((message) =>
    message.inputIntent === "queued_turn"
      ? []
      : [
          {
            id: message.id,
            text: message.text,
            attachments: message.attachments ?? [],
            ...(message.context !== undefined ? { context: message.context } : {}),
            createdAt: message.createdAt,
          },
        ],
  );
}

/**
 * The bot's conversation as the floating bot shows it, in ThreadTimeline's place: what the user
 * wrote and what the bot sent them. The composer below still asks for approvals and answers, and
 * the timeline's footer still holds the queue and what the thread waits for.
 */
export function BotCleanFeed({
  threadDetailRef,
  entriesInput,
  syncing,
  detailLoading,
  isWorking,
  awaitingRequestId = null,
  pendingApprovals = [],
  heldApprovalRequestIds,
  respondingRequestIds = [],
  canOperateThread = false,
  onRespondToApproval,
  activeThreadEnvironmentId,
  contentInsetEndAdjustment,
  footer,
  footerStatus,
  onImageExpand,
  onFileOpen,
}: ComponentProps<typeof ThreadTimeline>) {
  const fadeRef = useRef(NO_FLOATING_BOT_FEED_FADE);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollToEndRef = use(BotCleanFeedScrollToEndRefContext);
  const sending = sendingBubbles(entriesInput.optimisticMessages);
  const lastSubmittedId = entriesInput.optimisticMessages.at(-1)?.id;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the feed to the message the user just sent or queued; by itself the feed follows new bubbles only for a reader already at its end
  useLayoutEffect(() => {
    if (lastSubmittedId === undefined) return;
    const scroller = rootRef.current?.querySelector('[data-slot="floating-bot-feed"]');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }, [lastSubmittedId]);
  const threadKey = threadDetailRef === null ? null : scopedThreadKey(threadDetailRef);
  const jump = useBotMessageJumpStore((state) =>
    state.jump?.threadKey === threadKey ? state.jump : null,
  );
  const visibleTurnItems = useTimelineVisibleTurnItems(threadDetailRef);
  const awaitsAnswerOnCard = visibleTurnItems.some(({ item }) =>
    turnItemAwaitsAnswerOnItsCard(item),
  );
  // Until the conversation arrives, an empty feed would read as a conversation not yet begun.
  const initializing = (syncing || detailLoading) && visibleTurnItems.length === 0;
  const visibleApprovals = pendingApprovals.filter(
    (approval) => !heldApprovalRequestIds?.has(approval.requestId),
  );
  const hasFooterLaneContent =
    visibleApprovals.length > 0 || awaitsAnswerOnCard || footerStatus != null;
  const footerLane = hasFooterLaneContent ? (
    <div className="chat-composer-lane scrollbar-gutter-both min-h-0 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-2 pb-3 sm:pb-4">
        {/* The timeline is where an approval is answered, so its cards are drawn here too. */}
        {visibleApprovals.map((approval) => (
          <PendingApprovalCard
            key={approval.requestId}
            approval={approval}
            respondingRequestIds={respondingRequestIds}
            canOperateThread={canOperateThread}
            onRespondToApproval={onRespondToApproval}
            activeThreadEnvironmentId={activeThreadEnvironmentId}
          />
        ))}
        {awaitsAnswerOnCard ? (
          <div
            role="status"
            className="mt-2 flex items-center gap-2 rounded-xl border border-warning/36 bg-warning/8 px-3 py-2 text-sm text-foreground"
          >
            <BellRingIcon aria-hidden className="size-4 shrink-0 text-warning" />
            <span className="min-w-0 flex-1">
              <T>The bot is waiting for you. Its request is among the steps.</T>
            </span>
            <Button
              size="xs"
              variant="outline"
              onClick={() => void updateClientSettings({ botCleanView: false })}
            >
              <T>Show every step</T>
            </Button>
          </div>
        ) : null}
        {footerStatus}
      </div>
    </div>
  ) : null;
  return (
    <div ref={rootRef} data-slot="bot-clean-feed" className="flex min-h-0 flex-1 flex-col">
      {threadDetailRef === null || initializing ? (
        <>
          <div className="flex flex-1 items-center justify-center">
            <Spinner size="md" tone="muted" />
          </div>
          {footerLane}
          {/* ChatView's composer floats over the bottom of the pane. */}
          <div aria-hidden className="shrink-0" style={{ height: contentInsetEndAdjustment }} />
        </>
      ) : (
        <FloatingBotFeed
          threadRef={threadDetailRef}
          open
          desktopPanel={false}
          pane
          optimisticMessages={sending}
          // A run that waits for the user is not working. The dots go in the render that shows
          // the request, in the composer or as the notice below.
          working={isWorking && awaitingRequestId === null && !awaitsAnswerOnCard}
          onPruneOptimisticMessages={ignore}
          onExpandImage={onImageExpand}
          onOpenFile={onFileOpen ?? ignore}
          fadeRef={fadeRef}
          onGeometryChange={ignore}
          onGeometryFrame={ignore}
          tail={footer}
          footer={footerLane}
          {...(scrollToEndRef ? { scrollToEndRef } : {})}
          endInset={contentInsetEndAdjustment}
          jump={jump}
          onJumped={() => {
            if (jump !== null) finishBotMessageJump(jump);
          }}
        />
      )}
    </div>
  );
}

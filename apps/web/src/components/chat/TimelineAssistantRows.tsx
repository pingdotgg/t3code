import { htmlRenderCitation } from "@t3tools/client-runtime/html-render-citation";
import { ReadAloudButton, toastReadAloudError } from "./ReadAloudButton";
import {
  clearReadAloudHover,
  hoverReadAloudWord,
  jumpReadAloudOnClick,
  readAloudHighlightRoot,
} from "../../speech/readAloudHighlight";
import { shouldPreserveAssistantLineBreaks } from "@t3tools/shared/assistantInsights";
import { MessageId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  requestedReplySelection,
  resolveReplyModel,
} from "@t3tools/client-runtime/state/reply-model";
import { canForkProjectedAssistantItem } from "@t3tools/client-runtime/state/thread-workflows";
import {
  agentDelegateWorktrees,
  agentGitDirectories,
  agentWorkingDirectories,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import { T, useGT, useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { use, useState } from "react";
import { type ChatMessage } from "../../types";
import ChatMarkdown from "../ChatMarkdown";
import { GitForkIcon, LayoutGridIcon, ReplyIcon } from "lucide-react";
import {
  captureAssistantMessageOpening,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { responseContextRecord } from "~/lib/composerContextRecords";
import { Button } from "../ui/button";
import { ProposedPlanCard } from "./ProposedPlanCard";
import { ThreadFindTimelineContext } from "./ThreadFindProvider";
import { HtmlRenderFrame } from "./HtmlRenderFrame";
import { McpAppFrame } from "./McpAppFrame";
import { readResponseSubagents, useAssistantMessageText } from "../../state/entities";
import { MessageCopyButton } from "./MessageCopyButton";
import { AssistantCitationSource } from "./AssistantCitationSource";
import { resolveAssistantMessageCopyState } from "./MessagesTimeline.logic";
import { cn } from "~/lib/utils";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import { readEnvironmentThreadsWithFamily, readThreadTurnItems } from "../../state/entities";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { useV2ItemSupport } from "../../state/v2ItemSupport";
import { TimelineRowCtx, TimelineRowActivityCtx, type TimelineRow } from "./timelineRowContext";
import {
  MESSAGE_HEADING_LEVEL,
  MessageAuthorHeading,
  CaptainTimelineContext,
} from "./TimelineRowParts";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function AssistantTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  // The timeline holds a streaming message's row while only its text grows.
  const liveText = useAssistantMessageText(
    row.message.streaming ? ctx.threadRef : null,
    row.projectedItem?.item.id,
  );
  const text = liveText ?? row.message.text;
  const readAloudId = `${ctx.routeThreadKey}:${row.message.id}`;
  const emptyResponse = !row.message.streaming && text.trim().length === 0;
  const messageText = emptyResponse && !row.suppressEmptyResponse ? gt`(empty response)` : text;

  return (
    <>
      <div className="relative min-w-0 px-1 py-0.5">
        <MessageAuthorHeading>T3 Code</MessageAuthorHeading>
        <div
          data-thread-find-text="true"
          ref={readAloudHighlightRoot(readAloudId)}
          onMouseMove={(event) => hoverReadAloudWord(readAloudId, event.nativeEvent)}
          onMouseLeave={() => clearReadAloudHover(readAloudId)}
          onClick={(event) => {
            const reading = jumpReadAloudOnClick(readAloudId, text, event.nativeEvent);
            if (reading)
              void reading.then(() => toastReadAloudError(readAloudId, gt`Could not read aloud`));
          }}
        >
          <AssistantCitationSource
            messageId={row.message.id}
            {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
            itemKey={row.id}
            request={ctx.citationRequest}
            listRef={ctx.listRef}
          >
            <ChatMarkdown
              text={messageText}
              // Adding offsets only at completion replaces static list HTML and clears selections.
              speechOffsets={ctx.readAloudEnabled && !emptyResponse}
              renderInsights
              previewMarkdownFences
              cwd={ctx.markdownCwd}
              agentDirectories={() => {
                const { threadRef, markdownCwd } = ctx;
                const reply = row.projectedItem;
                if (!threadRef || !reply || !markdownCwd) return { worked: [] };
                const items = readThreadTurnItems(threadRef);
                const visited = agentWorkingDirectories(items, reply, markdownCwd);
                return {
                  git: () =>
                    agentGitDirectories(items, reply, markdownCwd, [markdownCwd, ...visited]),
                  worked: [
                    () => visited,
                    async () =>
                      agentDelegateWorktrees(
                        items,
                        reply,
                        [markdownCwd, ...visited],
                        await readEnvironmentThreadsWithFamily(
                          threadRef.environmentId,
                          reply.sourceThreadId,
                        ),
                      ),
                  ],
                };
              }}
              threadRef={ctx.threadRef ?? undefined}
              isStreaming={Boolean(row.message.streaming)}
              streamingId={row.message.id}
              lineBreaks={shouldPreserveAssistantLineBreaks(messageText)}
              skills={ctx.skills}
              headingLevelOffset={MESSAGE_HEADING_LEVEL}
              onUseArtifactTemplate={ctx.onUseArtifactTemplate}
              onRunShellCommand={ctx.onRunShellCommand}
              onImageExpand={ctx.onImageExpand}
              mediaSizes={row.message.mediaSizes}
            />
          </AssistantCitationSource>
        </div>
        {!row.showAssistantMeta &&
        !row.assistantMetaBelow &&
        row.projectedItem?.item.status === "interrupted" ? (
          <div className="mt-1.5 flex">
            <AssistantStatusBadge status="interrupted" />
          </div>
        ) : null}
        {row.showAssistantMeta ? (
          <AssistantMessageMeta
            className="mt-1.5"
            projectedItem={row.projectedItem}
            message={row.message}
            showCopyButton={row.showAssistantCopyButton}
            copyStreaming={row.assistantCopyStreaming}
          />
        ) : null}
      </div>
    </>
  );
}

/** A phone Home Screen widget an agent saved; only the mobile app can place it. */
export function HomeWidgetTimelineRow() {
  return (
    <div className="mx-1 flex items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-sm">
      <LayoutGridIcon className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <p className="font-medium">
          <T>Home Screen widget</T>
        </p>
        <p className="text-muted-foreground text-xs">
          <T>
            Home Screen widgets aren't supported on this platform. The next version of the T3 Code
            phone app can add this widget.
          </T>
        </p>
      </div>
    </div>
  );
}

/** Text an agent sent with `send_to_user`, shown as its own words. */
export function SentMessageTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "sent-message" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const isReply = use(CaptainTimelineContext);

  return (
    <div className={cn("min-w-0 px-1 py-0.5", isReply && "group/assistant pb-2.5")}>
      <MessageAuthorHeading>T3 Code</MessageAuthorHeading>
      <div data-thread-find-text="true">
        {/* Sent messages have no message id; citations name their turn item instead. */}
        <AssistantCitationSource
          messageId={MessageId.make(row.id)}
          {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
          itemKey={row.id}
          request={ctx.citationRequest}
          listRef={ctx.listRef}
        >
          <ChatMarkdown
            text={row.text}
            previewMarkdownFences
            cwd={ctx.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            lineBreaks={shouldPreserveAssistantLineBreaks(row.text)}
            skills={ctx.skills}
            headingLevelOffset={MESSAGE_HEADING_LEVEL}
            onUseArtifactTemplate={ctx.onUseArtifactTemplate}
            onRunShellCommand={ctx.onRunShellCommand}
            onImageExpand={ctx.onImageExpand}
          />
        </AssistantCitationSource>
      </div>
      {isReply ? (
        <AssistantMessageMeta
          className="mt-1.5"
          message={{
            id: MessageId.make(row.id),
            role: "assistant",
            text: row.text,
            runId: null,
            streaming: false,
            createdAt: row.createdAt,
            updatedAt: row.createdAt,
          }}
          showCopyButton
          copyStreaming={false}
        />
      ) : null}
    </div>
  );
}

function AssistantForkButton({
  projectedItem,
}: {
  readonly projectedItem: NonNullable<Extract<TimelineRow, { kind: "message" }>["projectedItem"]>;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const support = useV2ItemSupport({
    environmentId: ctx.activeThreadEnvironmentId,
    sourceThreadId: projectedItem.sourceThreadId,
    sourceItemId: projectedItem.sourceItemId,
  });
  const canFork = canForkProjectedAssistantItem({
    projectedItem,
    capabilities: support.providerSession?.capabilities,
  });

  const onForkFromRun = ctx.onForkFromRun;
  if (!canFork || onForkFromRun === undefined || projectedItem.item.runId === null) return null;
  const runId = projectedItem.item.runId;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onForkFromRun({ sourceThreadId: projectedItem.sourceThreadId, runId }).finally(
              () => setBusy(false),
            );
          }}
          aria-label={gt`Fork from this response`}
        />
      }
      label={
        <>
          <T>Fork from this response</T>
        </>
      }
    >
      <GitForkIcon className={cn("size-3", busy && "motion-safe:animate-pulse")} />
    </SharedTooltipTrigger>
  );
}

/** The model that wrote the reply. It stays in view where routing changed it. */
function AssistantReplyModel({
  projectedItem,
  hiddenClassName,
}: {
  readonly projectedItem: NonNullable<Extract<TimelineRow, { kind: "message" }>["projectedItem"]>;
  readonly hiddenClassName: string;
}) {
  const { activeThreadEnvironmentId } = use(TimelineRowCtx);
  const m = useMessages();
  const support = useV2ItemSupport({
    environmentId: activeThreadEnvironmentId,
    sourceThreadId: projectedItem.sourceThreadId,
    sourceItemId: projectedItem.sourceItemId,
  });
  const instanceId =
    requestedReplySelection(support)?.instanceId ?? support.providerThread?.providerInstanceId;
  const provider = useAtomValue(
    providersIgnoringCheckedAtAtom(activeThreadEnvironmentId),
    (providers) => providers.find((candidate) => candidate.instanceId === instanceId),
  );
  const replyModel = resolveReplyModel(support, provider, m);
  if (replyModel === null) return null;

  return (
    <SharedTooltipTrigger
      render={
        <p
          tabIndex={0}
          className={cn(
            "min-w-0 truncate rounded-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            replyModel.rerouted ? "order-first" : hiddenClassName,
          )}
        />
      }
      label={replyModel.details.map((detail) => (
        <p key={detail}>{detail}</p>
      ))}
    >
      {replyModel.label}
    </SharedTooltipTrigger>
  );
}

export function AssistantMetaTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "assistant-meta" }>;
}) {
  return (
    <div className="px-1">
      <AssistantMessageMeta
        className="mt-0.5"
        projectedItem={row.projectedItem}
        message={row.message}
        showCopyButton={row.showAssistantCopyButton}
        copyStreaming={row.assistantCopyStreaming}
        alwaysVisible
      />
    </div>
  );
}

function AssistantMessageMeta({
  className,
  projectedItem,
  message,
  showCopyButton,
  copyStreaming,
  alwaysVisible = false,
}: {
  className?: string;
  projectedItem?: Extract<TimelineRow, { kind: "message" }>["projectedItem"];
  message: ChatMessage;
  showCopyButton: boolean;
  copyStreaming: boolean;
  alwaysVisible?: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  const m = useMessages();

  const hiddenClassName =
    "opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/assistant:opacity-100 has-[[aria-describedby]]:opacity-100";

  return (
    <div className={cn("flex items-center gap-2 text-xs tabular-nums", className)}>
      <div className={cn("flex shrink-0 items-center gap-2", !alwaysVisible && hiddenClassName)}>
        {projectedItem && projectedItem.item.status !== "completed" ? (
          <AssistantStatusBadge status={projectedItem.item.status} />
        ) : null}
        <AssistantCopyButton
          message={message}
          showCopyButton={showCopyButton}
          streaming={copyStreaming}
        />
        {projectedItem?.item.type === "assistant_message" ? (
          <AssistantForkButton projectedItem={projectedItem} />
        ) : null}
        {!message.streaming && projectedItem ? (
          <AssistantReplyButton message={message} itemId={projectedItem.sourceItemId} />
        ) : null}
        {!copyStreaming && message.text?.trim() && (
          <ReadAloudButton
            id={`${ctx.routeThreadKey}:${message.id}`}
            text={message.text}
            environmentId={ctx.activeThreadEnvironmentId}
            windowsDrivePaths={ctx.windowsDrivePaths}
          />
        )}
        {!message.streaming && (
          <SharedTooltipTrigger
            render={<p className="text-muted-foreground text-xs tabular-nums" />}
            label={formatChatTimestampTooltip(message.updatedAt, ctx.timestampFormat, m)}
          >
            {formatDayAwareTimestamp(
              message.updatedAt,
              ctx.timestampFormat,
              undefined,
              undefined,
              m,
            )}
          </SharedTooltipTrigger>
        )}
      </div>
      {!message.streaming && projectedItem?.item.type === "assistant_message" ? (
        <AssistantReplyModel projectedItem={projectedItem} hiddenClassName={hiddenClassName} />
      ) : null}
    </div>
  );
}

function AssistantReplyButton({ message, itemId }: { message: ChatMessage; itemId: TurnItemId }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const { threadRef, onReplyToResponse } = ctx;
  if (!threadRef || !onReplyToResponse || !message.text.trim()) return null;

  const reply = (ownerDocument: Document) => {
    // The meta row can sit below trailing tool rows, so the message may be virtualized away.
    const source = [
      ...ownerDocument.querySelectorAll<HTMLElement>("[data-assistant-citation-source]"),
    ].find(
      (element) =>
        element.dataset.assistantCitationSource === message.id &&
        element.dataset.assistantCitationThread === threadRef.threadId &&
        element.dataset.assistantCitationEnvironment === threadRef.environmentId,
    );
    const opening = captureAssistantMessageOpening(source ?? null, message.text);
    if (!opening) return;
    onReplyToResponse(
      responseContextRecord({
        citation: { version: 1, ...threadRef, messageId: message.id, ...opening },
        itemId,
        subagents: readResponseSubagents(threadRef, itemId),
      }),
    );
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          onClick={(event) => reply(event.currentTarget.ownerDocument)}
          aria-label={gt`Reply to this response`}
        />
      }
      label={
        <>
          <T>Reply to this response</T>
        </>
      }
    >
      <ReplyIcon className="size-3" />
    </SharedTooltipTrigger>
  );
}

function AssistantStatusBadge({ status }: { status: string }) {
  return (
    <span className="rounded-full border border-border/70 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
      {status}
    </span>
  );
}

function AssistantCopyButton({
  message,
  showCopyButton,
  streaming,
}: {
  message: ChatMessage;
  showCopyButton: boolean;
  streaming: boolean;
}) {
  const assistantCopyState = resolveAssistantMessageCopyState({
    text: message.text ?? null,
    showCopyButton,
    streaming,
  });

  if (!assistantCopyState.visible) {
    return null;
  }

  return <MessageCopyButton text={assistantCopyState.text ?? ""} variant="ghost" />;
}

export function ProposedPlanTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "proposed-plan" }>;
}) {
  const ctx = use(TimelineRowCtx);

  return (
    <div className="min-w-0 px-1 py-0.5">
      <ProposedPlanCard
        planMarkdown={row.proposedPlan.planMarkdown}
        environmentId={ctx.activeThreadEnvironmentId}
        threadRef={ctx.threadRef ?? undefined}
        cwd={ctx.markdownCwd}
        workspaceRoot={ctx.workspaceRoot}
        findActive={ctx.findActive}
        citationSource={{
          messageId: MessageId.make(row.id),
          ...(ctx.threadRef ? { threadRef: ctx.threadRef } : {}),
          itemKey: row.id,
          request: ctx.citationRequest,
          listRef: ctx.listRef,
        }}
      />
    </div>
  );
}

export function HtmlRenderTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "html-render" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const active = use(ThreadFindTimelineContext)?.activeFindMatch?.entryId === row.id;
  const { onAppFullscreenChange } = ctx;
  const onFullscreenChange = (fullscreen: boolean) => onAppFullscreenChange(row.id, fullscreen);
  const { threadRef } = ctx;
  const selectionAction = (action: typeof ctx.onCiteAssistantText) =>
    threadRef && action
      ? (text: string, sourceAnchor?: AssistantCitationSourceAnchor) =>
          action(htmlRenderCitation(threadRef, row.id, text), sourceAnchor)
      : undefined;

  if (ctx.renderHtmlRender) {
    return <div className="min-w-0 px-1">{ctx.renderHtmlRender(row)}</div>;
  }
  return (
    <div className="html-preview-lane relative min-w-0 px-1">
      <AssistantCitationSource
        messageId={MessageId.make(row.id)}
        itemKey={row.id}
        {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
        request={ctx.citationRequest}
        listRef={ctx.listRef}
        textInFrame
      >
        <HtmlRenderFrame
          onCite={selectionAction(ctx.onCiteAssistantText)}
          onAskInSideChat={selectionAction(ctx.onAskAssistantTextInSideChat)}
          key={row.htmlRender.attachmentId}
          environmentId={ctx.activeThreadEnvironmentId}
          htmlRender={row.htmlRender}
          threadRef={ctx.threadRef ?? undefined}
          onFullscreenChange={onFullscreenChange}
        />
      </AssistantCitationSource>
      {/* The highlight observer needs a data-thread-find-text node to notice this row mounting. */}
      <span
        aria-hidden
        data-thread-find-text
        data-thread-find-visual
        className={cn(
          "pointer-events-none absolute inset-0 rounded-md",
          active &&
            "outline-2 outline-(color:--app-theme-search-match-active-background,oklch(0.774202_0.151946_74.331))",
        )}
      />
    </div>
  );
}

export function McpAppTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "mcp-app" }> }) {
  const ctx = use(TimelineRowCtx);
  const { awaitingUser } = use(TimelineRowActivityCtx);

  return (
    <div className="min-w-0 px-1">
      <McpAppFrame
        key={row.mcpApp.attachmentId}
        environmentId={ctx.activeThreadEnvironmentId}
        threadId={row.sourceThreadId}
        conversationThreadId={ctx.threadRef?.threadId ?? row.sourceThreadId}
        itemId={row.itemId}
        revision={row.revision}
        app={row.mcpApp}
        onSendMessage={ctx.onSendAppMessage}
        awaitingUser={awaitingUser}
        onFullscreenChange={(fullscreen) => ctx.onAppFullscreenChange(row.id, fullscreen)}
      />
    </div>
  );
}

import {
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2ProjectedTurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { createRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import type { ExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { ComposerPrimaryActions } from "~/components/chat/ComposerPrimaryActions";
import { MessagesTimeline } from "~/components/chat/MessagesTimeline";
import { resolveChatPresentationPolicy } from "./chatPresentation";
import { deriveTimelineEntriesFromVisibleTurnItems } from "~/session-logic";
import type { ChatFileAttachment } from "~/types";
import { render } from "../../../test/render";

const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

vi.mock(import("~/assets/assetUrls"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAssetUrls: ((_environmentId, resources) =>
      resources.map(() => PNG_DATA_URL)) as typeof actual.useAssetUrls,
  };
});

const environmentId = EnvironmentId.make("chat-rows-env");
const threadId = ThreadId.make("chat-rows-thread");
const runId = RunId.make("run-1");
const nodeId = NodeId.make("node-1");

function makeProjectedAssistant(input: {
  readonly position: number;
  readonly key: string;
  readonly text: string;
  readonly editedAt?: string;
  readonly attachments?: ReadonlyArray<
    | {
        readonly type: "image";
        readonly id: string;
        readonly name: string;
        readonly mimeType: string;
        readonly sizeBytes: number;
      }
    | {
        readonly type: "file";
        readonly id: string;
        readonly name: string;
        readonly mimeType: string;
        readonly sizeBytes: number;
      }
  >;
}): OrchestrationV2ProjectedTurnItem {
  const at = DateTime.makeUnsafe(`2026-11-21T00:00:0${input.position}.000Z`);
  const id = TurnItemId.make(`turn-item:chat-reply:${input.key}`);
  return {
    position: input.position,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: id,
    item: {
      id,
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      title: null,
      ordinal: input.position,
      type: "assistant_message",
      status: "completed",
      startedAt: at,
      updatedAt: at,
      completedAt: at,
      messageId: MessageId.make(`chat-reply:${input.key}`),
      text: input.text,
      attachments: input.attachments ?? [],
      streaming: false,
      ...(input.editedAt === undefined ? {} : { editedAt: input.editedAt }),
    },
  };
}

describe("Chat assistant rows", () => {
  it("renders assistant image lightbox, non-image file open/download, EditedMark, and multi-reply divider", async () => {
    const expanded: ExpandedImagePreview[] = [];
    const openedFiles: ChatFileAttachment[] = [];
    const downloadedFiles: ChatFileAttachment[] = [];

    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        makeProjectedAssistant({
          position: 0,
          key: "r1",
          text: "Here are the artifacts.",
          editedAt: "2026-11-21T00:02:00.000Z",
          attachments: [
            {
              type: "image",
              id: "att-img-1",
              name: "chart.png",
              mimeType: "image/png",
              sizeBytes: 128,
            },
            {
              type: "file",
              id: "att-file-1",
              name: "report.pdf",
              mimeType: "application/pdf",
              sizeBytes: 2048,
            },
          ],
        }),
        makeProjectedAssistant({
          position: 1,
          key: "r2",
          text: "",
          attachments: [
            {
              type: "image",
              id: "att-img-2",
              name: "only-image.png",
              mimeType: "image/png",
              sizeBytes: 64,
            },
          ],
        }),
      ],
      optimisticMessages: [],
    });

    await using screen = await render(
      <div className="h-[600px] w-[720px]">
        <MessagesTimeline
          listRef={createRef()}
          timelineEntries={entries}
          isWorking={false}
          chatPresentation
          latestRun={{
            runId,
            status: "completed",
            startedAt: "2026-11-21T00:00:00.000Z",
            completedAt: "2026-11-21T00:00:02.000Z",
          }}
          turnDiffSummaries={[]}
          runs={[]}
          routeThreadKey={`${environmentId}:${threadId}`}
          activeThreadEnvironmentId={environmentId}
          markdownCwd={undefined}
          resolvedTheme="light"
          timestampFormat="24-hour"
          workspaceRoot={undefined}
          anchorMessageId={null}
          onAnchorReady={() => {}}
          onAnchorSizeChanged={() => {}}
          contentInsetEndAdjustment={0}
          emptyPlaceholderInset={0}
          liveFollowEnabled={false}
          onIsAtEndChange={() => {}}
          onOpenThread={() => {}}
          supportsConversationRollback={false}
          onRevertToTurnCount={() => {}}
          isRevertingCheckpoint={false}
          onImageExpand={(preview) => expanded.push(preview)}
          onFileOpen={(file) => openedFiles.push(file)}
          onFileDownload={(file) => downloadedFiles.push(file)}
        />
      </div>,
    );

    await expect.element(page.getByText("Here are the artifacts.")).toBeVisible();
    await expect.element(page.getByText("Edited", { exact: true })).toBeVisible();
    expect(page.getByText("(empty response)").query()).toBeNull();
    expect(screen.container.querySelector("hr")).not.toBeNull();
    const hiddenEmptyBody = screen.container.querySelector<HTMLElement>(
      '[data-thread-find-text="true"][hidden]',
    );
    expect(hiddenEmptyBody).not.toBeNull();
    expect(hiddenEmptyBody?.getBoundingClientRect().height).toBe(0);

    await userEvent.click(page.getByRole("button", { name: "Preview chart.png" }));
    expect(expanded).toHaveLength(1);
    expect(expanded[0]?.images[0]?.name).toBe("chart.png");
    expect(expanded[0]?.images[0]?.src).toBe(PNG_DATA_URL);

    await userEvent.click(page.getByRole("button", { name: "Preview report.pdf" }));
    expect(openedFiles.map((file) => file.name)).toEqual(["report.pdf"]);

    await userEvent.click(page.getByRole("button", { name: "Download report.pdf" }));
    expect(downloadedFiles.map((file) => file.name)).toEqual(["report.pdf"]);
  });

  it("hides the Fork button on Chat replies both while active and once settled, while keeping Classic Fork visible", async () => {
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        makeProjectedAssistant({
          position: 0,
          key: "r-live",
          text: "Published progress update",
        }),
      ],
      optimisticMessages: [],
    });

    const renderTimeline = (running: boolean, chatPresentation: boolean) => (
      <div className="h-[600px] w-[720px]">
        <MessagesTimeline
          listRef={createRef()}
          timelineEntries={entries}
          isWorking={running}
          chatPresentation={chatPresentation}
          runningRunId={running ? runId : null}
          latestRun={{
            runId,
            status: running ? "running" : "completed",
            startedAt: "2026-11-21T00:00:00.000Z",
            completedAt: running ? null : "2026-11-21T00:00:05.000Z",
          }}
          turnDiffSummaries={[]}
          runs={[]}
          routeThreadKey={`${environmentId}:${threadId}`}
          activeThreadEnvironmentId={environmentId}
          markdownCwd={undefined}
          resolvedTheme="light"
          timestampFormat="24-hour"
          workspaceRoot={undefined}
          anchorMessageId={null}
          onAnchorReady={() => {}}
          onAnchorSizeChanged={() => {}}
          contentInsetEndAdjustment={0}
          emptyPlaceholderInset={0}
          liveFollowEnabled={false}
          onIsAtEndChange={() => {}}
          onOpenThread={() => {}}
          onForkFromRun={async () => {}}
          onReplyToResponse={() => true}
          supportsConversationRollback={false}
          onRevertToTurnCount={() => {}}
          isRevertingCheckpoint={false}
          onImageExpand={() => {}}
        />
      </div>
    );

    await using screen = await render(renderTimeline(true, true));
    await expect.element(page.getByText("Published progress update")).toBeVisible();
    expect(screen.container.querySelector('button[aria-label="Copy message"]')).not.toBeNull();
    expect(
      screen.container.querySelector('button[aria-label="Reply to this response"]'),
    ).not.toBeNull();
    expect(page.getByRole("button", { name: "Fork from this response" }).query()).toBeNull();

    await screen.rerender(renderTimeline(false, true));
    expect(page.getByRole("button", { name: "Fork from this response" }).query()).toBeNull();
    expect(screen.container.querySelector('button[aria-label="Copy message"]')).not.toBeNull();
    expect(
      screen.container.querySelector('button[aria-label="Reply to this response"]'),
    ).not.toBeNull();

    await screen.rerender(renderTimeline(false, false));
    expect(
      screen.container.querySelector('button[aria-label="Fork from this response"]'),
    ).not.toBeNull();
  });

  it("hides Steer, Sent by T3 Code, status pills, Edit from here, and Copy prompt link in Chat mode while keeping Classic intact", async () => {
    const t0 = DateTime.makeUnsafe("2026-11-21T00:00:00.000Z");
    const t1 = DateTime.makeUnsafe("2026-11-21T00:00:01.000Z");
    const t2 = DateTime.makeUnsafe("2026-11-21T00:00:02.000Z");
    const userStart: OrchestrationV2ProjectedTurnItem = {
      position: 0,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make("item-u-start"),
      item: {
        id: TurnItemId.make("item-u-start"),
        threadId,
        runId,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        ordinal: 0,
        type: "user_message",
        status: "completed",
        startedAt: t0,
        updatedAt: t0,
        completedAt: t0,
        messageId: MessageId.make("u-start"),
        text: "Start task",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
      },
    };
    const userSteer: OrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make("item-u-steer"),
      item: {
        id: TurnItemId.make("item-u-steer"),
        threadId,
        runId,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        ordinal: 1,
        type: "user_message",
        status: "interrupted",
        startedAt: t1,
        updatedAt: t1,
        completedAt: t1,
        messageId: MessageId.make("u-steer"),
        text: "Adjust course",
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        inputIntent: "steer",
      },
    };
    const interruptedAssistant: OrchestrationV2ProjectedTurnItem = {
      position: 2,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make("turn-item:chat-reply:r-int"),
      item: {
        id: TurnItemId.make("turn-item:chat-reply:r-int"),
        threadId,
        runId,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        ordinal: 2,
        type: "assistant_message",
        status: "interrupted",
        startedAt: t2,
        updatedAt: t2,
        completedAt: t2,
        messageId: MessageId.make("chat-reply:r-int"),
        text: "Partial answer",
        attachments: [],
        streaming: false,
      },
    };

    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [userStart, userSteer, interruptedAssistant],
      optimisticMessages: [],
    });

    const renderTimeline = (chatPresentation: boolean) => (
      <div className="h-[600px] w-[720px]">
        <MessagesTimeline
          listRef={createRef()}
          timelineEntries={entries}
          isWorking={false}
          chatPresentation={chatPresentation}
          latestRun={{
            runId,
            status: "interrupted",
            startedAt: "2026-11-21T00:00:00.000Z",
            completedAt: "2026-11-21T00:00:02.000Z",
          }}
          turnDiffSummaries={[
            {
              runId,
              checkpointTurnCount: 1,
              checkpointRef: "checkpoint-1" as never,
              status: "ready",
              files: [],
              assistantMessageId: MessageId.make("chat-reply:r-int"),
              completedAt: "2026-11-21T00:00:02.000Z",
            },
          ]}
          runs={[]}
          routeThreadKey={`${environmentId}:${threadId}`}
          activeThreadEnvironmentId={environmentId}
          markdownCwd={undefined}
          resolvedTheme="light"
          timestampFormat="24-hour"
          workspaceRoot={undefined}
          anchorMessageId={null}
          onAnchorReady={() => {}}
          onAnchorSizeChanged={() => {}}
          contentInsetEndAdjustment={0}
          emptyPlaceholderInset={0}
          liveFollowEnabled={false}
          onIsAtEndChange={() => {}}
          onOpenThread={() => {}}
          supportsConversationRollback
          threadStartCheckpointAvailable
          onRevertToTurnCount={() => {}}
          isRevertingCheckpoint={false}
          onImageExpand={() => {}}
        />
      </div>
    );

    await using screen = await render(renderTimeline(true));
    await expect.element(page.getByText("Start task")).toBeVisible();
    await expect.element(page.getByText("Adjust course")).toBeVisible();
    await expect.element(page.getByText("Partial answer")).toBeVisible();
    expect(screen.container.querySelector("[data-user-message-intent]")).toBeNull();
    expect(screen.container.querySelector('[data-user-message-attribution="t3code"]')).toBeNull();
    expect(screen.container.querySelector('button[aria-label="Edit from here"]')).toBeNull();
    expect(screen.container.querySelector('button[aria-label="Copy prompt link"]')).toBeNull();
    expect(page.getByText("interrupted", { exact: true }).query()).toBeNull();
    expect(screen.container.querySelectorAll('button[aria-label="Copy message"]').length).toBe(3);

    await screen.rerender(renderTimeline(false));
    expect(screen.container.querySelector("[data-user-message-intent]")).not.toBeNull();
    expect(
      screen.container.querySelector('[data-user-message-attribution="t3code"]'),
    ).not.toBeNull();
    expect(screen.container.querySelector('button[aria-label="Edit from here"]')).not.toBeNull();
    expect(screen.container.querySelector('button[aria-label="Copy prompt link"]')).not.toBeNull();
    expect(page.getByText("interrupted", { exact: true }).all().length).toBeGreaterThan(0);
  });

  it("renders plain Submit message without Steer/Queue chrome during active runs while keeping Stop and pre-send compaction opt-out", async () => {
    const chatPolicy = resolveChatPresentationPolicy(true);
    const classicPolicy = resolveChatPresentationPolicy(false);
    const baseProps = {
      compact: false,
      canOperateThread: true,
      pendingAction: null,
      canInterrupt: true,
      followUpBehavior: "steer" as const,
      canSteer: true,
      isSendBusy: false,
      sendDisabledReason: null,
      isEnvironmentUnavailable: false,
      isPreparingWorktree: false,
      hasSendableContent: true,
      onPreviousPendingQuestion: () => {},
      onInterrupt: () => {},
    };

    await using screen = await render(
      <ComposerPrimaryActions {...baseProps} isRunning={chatPolicy.showActiveTurnDispatchChrome} />,
    );
    await expect.element(page.getByRole("button", { name: "Submit message" })).toBeVisible();
    expect(page.getByRole("button", { name: "Steer message" }).query()).toBeNull();

    await screen.rerender(
      <ComposerPrimaryActions
        {...baseProps}
        isRunning={chatPolicy.showActiveTurnDispatchChrome}
        hasSendableContent={false}
      />,
    );
    await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

    await screen.rerender(
      <ComposerPrimaryActions
        {...baseProps}
        isRunning={chatPolicy.showActiveTurnDispatchChrome}
        isEditingQueuedMessage
      />,
    );
    await expect.element(page.getByRole("button", { name: "Update queued message" })).toBeVisible();

    await screen.rerender(
      <ComposerPrimaryActions
        {...baseProps}
        isRunning={false}
        canInterrupt={false}
        compactBeforeSendTokens={120_000}
      />,
    );
    await expect.element(page.getByRole("button", { name: "Compact and send" })).toBeVisible();
    expect(
      screen.container.querySelector('[data-chat-composer-compact-send="true"]'),
    ).not.toBeNull();

    await screen.rerender(
      <ComposerPrimaryActions
        {...baseProps}
        isRunning={classicPolicy.showActiveTurnDispatchChrome}
      />,
    );
    await expect.element(page.getByRole("button", { name: "Steer message" })).toBeVisible();
  });
});

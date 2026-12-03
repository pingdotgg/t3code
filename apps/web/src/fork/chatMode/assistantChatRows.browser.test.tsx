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
import { MessagesTimeline } from "~/components/chat/MessagesTimeline";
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

  it("hides the Fork button on published Chat replies while their run is active and reveals it once settled (#522)", async () => {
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

    const renderTimeline = (running: boolean) => (
      <div className="h-[600px] w-[720px]">
        <MessagesTimeline
          listRef={createRef()}
          timelineEntries={entries}
          isWorking={running}
          chatPresentation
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
          supportsConversationRollback={false}
          onRevertToTurnCount={() => {}}
          isRevertingCheckpoint={false}
          onImageExpand={() => {}}
        />
      </div>
    );

    await using screen = await render(renderTimeline(true));
    await expect.element(page.getByText("Published progress update")).toBeVisible();
    expect(screen.container.querySelector('button[aria-label="Copy message"]')).not.toBeNull();
    expect(page.getByRole("button", { name: "Fork from this response" }).query()).toBeNull();

    await screen.rerender(renderTimeline(false));
    expect(
      screen.container.querySelector('button[aria-label="Fork from this response"]'),
    ).not.toBeNull();
  });
});

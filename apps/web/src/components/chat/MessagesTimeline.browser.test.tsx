import { resolveTimelineIsAtEnd } from "./MessagesTimeline.logic";
import { AudioPreview } from "../files/AudioPreview";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { RegistryContext } from "@effect/atom-react";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ProjectedTurnItem,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import { type LegendListRef } from "@legendapp/list/react";
import {
  createRef,
  Profiler,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
} from "react";
import * as DateTime from "effect/DateTime";
import { Atom, AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import "~/index.css";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { RevertConfirmHost, openRevertConfirm } from "./ChatOverlayHosts";
import { MessagesTimeline } from "./MessagesTimeline";
import { LayoutPaneContext, type LayoutPaneState } from "../../layout/layoutPaneContext";
import { ScrollToEndButton } from "./TimelineOverlays";
import { ViewedImagesTimelineRow } from "./TimelineWorkEntryRow";
import { TimelineRowCtx } from "./timelineRowContext";
import { useTimelineFollow } from "./useTimelineFollow";
import { TimelineApprovalCard } from "./TimelinePendingApprovalRow";
import { usePendingThreadRequests } from "./usePendingThreadRequests";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import {
  type PendingApproval,
  deriveTimelineEntriesFromVisibleTurnItems,
} from "../../session-logic";
import { thoughtPreviewMarkdown } from "./TimelineWorkEntryRow.logic";
import { wordsHast } from "~/markdown/wordsHast";
import { collectThreadFindRanges } from "./threadFindHighlights";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import type { TimelineNavigation, TimelineViewport } from "./timelineViewport";
import { rememberTimelinePosition } from "./timelineScrollAnchoring";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

const environmentQuery = vi.hoisted(() => ({
  error: "Pull request not found" as string | null,
  data: null as unknown,
  titles: null as Atom.Atom<AsyncResult.AsyncResult<Record<ThreadId, string>, never>> | null,
  titleEnvironments: [] as EnvironmentId[],
}));
vi.mock(import("~/state/orchestration"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      threadTitles: (target) => {
        if (environmentQuery.titles === null)
          return actual.orchestrationEnvironment.threadTitles(target);
        environmentQuery.titleEnvironments.push(target.environmentId);
        return environmentQuery.titles;
      },
    },
  };
});
vi.mock(import("~/state/presentation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const paired = Atom.make({ connection: { phase: "connected" } });
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationAtom: ((environmentId) =>
        String(environmentId) === "paired-machine"
          ? paired
          : actual.environmentPresentations.presentationAtom(
              environmentId,
            )) as typeof actual.environmentPresentations.presentationAtom,
    },
  };
});
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: environmentQuery.data,
    dataUpdatedAt: 0,
    error: environmentQuery.error,
    failure: null,
    isPending: false,
    isSuccess: false,
    refresh: () => {},
  })) as never,
}));

const stubbedAsset = vi.hoisted(() => ({ url: "", failed: false }));
vi.mock(import("~/assets/assetUrls"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAssetUrlState: ((...args: Parameters<typeof actual.useAssetUrlState>) =>
      args[1] === null
        ? { _tag: "Loading" }
        : stubbedAsset.failed
          ? { _tag: "Failure" }
          : stubbedAsset.url
            ? { _tag: "Success", url: stubbedAsset.url }
            : actual.useAssetUrlState(...args)) as typeof actual.useAssetUrlState,
    useAssetUrls: ((...args: Parameters<typeof actual.useAssetUrls>) =>
      stubbedAsset.url
        ? args[1].map(() => stubbedAsset.url)
        : actual.useAssetUrls(...args)) as typeof actual.useAssetUrls,
  };
});

const previewAccess = vi.hoisted(() => ({ granted: false }));
vi.mock(import("~/browser/previewRuntime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    isPreviewAvailableFor: ((...args) =>
      previewAccess.granted ||
      actual.isPreviewAvailableFor(...args)) as typeof actual.isPreviewAvailableFor,
  };
});
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readEnvironmentScope: ((...args) =>
      previewAccess.granted ||
      actual.readEnvironmentScope(...args)) as typeof actual.readEnvironmentScope,
  };
});

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

// The timeline remembers scroll position and open disclosures per thread key,
// so every render gets a fresh thread.
function baseProps(): Omit<TimelineProps, "timelineEntries"> {
  return {
    isWorking: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    routeThreadKey: `environment-local:thread-${Math.random().toString(36).slice(2)}`,
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "light",
    timestampFormat: "locale",
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
  };
}

function message(
  text: string,
  overrides: Partial<Extract<Entry, { kind: "message" }>["message"]> = {},
  id = "message-1",
): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role: "user",
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
      ...overrides,
    },
  };
}

function work(id: string, entry: Record<string, unknown>): Entry {
  return {
    id,
    kind: "work",
    createdAt: CREATED_AT,
    entry: { id, createdAt: CREATED_AT, ...entry },
  } as Entry;
}

function v2Item(type: string, fields: Record<string, unknown>) {
  const id = (fields.id as string | undefined) ?? type;
  return {
    position: 0,
    visibility: "local",
    sourceThreadId: "thread-1",
    sourceItemId: id,
    item: {
      id,
      threadId: "thread-1",
      runId: "run-1",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: {},
      type,
      ...fields,
    },
  } as never;
}

async function renderElement(element: ReactElement, options: { router?: false } = {}) {
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  const screen = await render(element, { container, ...options });
  const buttons = (name: string | RegExp) =>
    [...container.querySelectorAll<HTMLElement>("button, [role=button]")].filter((button) => {
      const label = button.getAttribute("aria-label") ?? button.textContent ?? "";
      return typeof name === "string" ? label === name : name.test(label);
    });
  return Object.assign(screen, {
    text: () => container.textContent ?? "",
    buttons,
    button: (name: string | RegExp) => {
      const [match] = buttons(name);
      if (!match) throw new Error(`Missing button: ${String(name)}`);
      return match;
    },
  });
}

function renderTimeline(entries: ReadonlyArray<Entry>, props: Partial<TimelineProps> = {}) {
  return renderElement(
    <MessagesTimeline {...baseProps()} timelineEntries={entries as Entry[]} {...props} />,
  );
}

async function click(element: HTMLElement) {
  await act(async () => element.click());
}

/** The redesign's turn fold is a Labs option; these cases switch it on. */
function withTurnWorkFold() {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, turnWorkFoldEnabled: true });
  return { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
}

function setup({ scheduledTasks = [] as ReadonlyArray<{ id: string; title: string }> } = {}) {
  environmentQuery.error = "Pull request not found";
  environmentQuery.data = { tasks: scheduledTasks };
}

const TASK_ID = ScheduledTaskId.make("task-1");
const AUTOMATION_PROMPT = "Triage the inbox\n\nLabel every new issue and close duplicates.";

it("guards timeline approval shortcuts, arrow-cycles actions, and keeps disabled actions inert", async () => {
  const requestId = RuntimeRequestId.make("guarded-approval");
  const onRespond = vi.fn(async () => {});
  const ui = ({
    enableShortcuts = false,
    disabled = false,
    isResponding = false,
  }: {
    enableShortcuts?: boolean;
    disabled?: boolean;
    isResponding?: boolean;
  } = {}) => (
    <TimelineApprovalCard
      approval={{
        requestId,
        requestKind: "file-change",
        createdAt: "2026-11-01T12:00:00.000Z",
        responseCapability: "live",
        files: [{ path: "src/index.ts", additions: 1 }],
      }}
      enableShortcuts={enableShortcuts}
      disabled={disabled}
      isResponding={isResponding}
      onRespond={onRespond}
    />
  );
  await using screen = await renderElement(ui());
  await expect.element(screen.getByText("src/index.ts")).toBeVisible();
  for (const key of ["Enter", "Escape"]) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  }
  expect(onRespond).not.toHaveBeenCalled();

  await screen.rerender(ui({ enableShortcuts: true }));
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(onRespond).toHaveBeenLastCalledWith(requestId, "accept");
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(onRespond).toHaveBeenLastCalledWith(requestId, "decline");

  const declineButton = screen.getByRole("button", { name: "Decline", exact: true }).element();
  const approveButton = screen.getByRole("button", { name: "Approve", exact: true }).element();
  declineButton.focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(approveButton);
  await userEvent.keyboard("{ArrowLeft}");
  expect(document.activeElement).toBe(declineButton);

  onRespond.mockClear();
  for (const [disabled, isResponding] of [
    [true, false],
    [false, true],
  ] as const) {
    await screen.rerender(ui({ enableShortcuts: true, disabled, isResponding }));
    const approve = screen.getByRole("button", { name: "Approve", exact: true }).element();
    approve.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    for (const key of ["Enter", "Escape"]) {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    }
    expect(onRespond).not.toHaveBeenCalled();
  }
});

it("opens Edit on the first destination prompt and only offers a conversation rewind", async () => {
  const props = baseProps();
  const runs = ["failed", "destination", "later"].map((id) => RunId.make(id));
  const entries = runs.map((runId) => message(runId, { runId, inputIntent: "turn_start" }, runId));
  const onConfirm = vi.fn();
  const capturedAt = DateTime.makeUnsafe(CREATED_AT);
  const projection = {
    checkpointScopes: [],
    checkpoints: [
      {
        id: CheckpointId.make("before-destination"),
        scopeId: CheckpointScopeId.make("root"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: NodeId.make("destination"),
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: null,
        ref: CheckpointRef.make("refs/t3/baseline"),
        status: "ready" as const,
        files: [],
        capturedAt,
        conversationOnly: true as const,
      },
    ],
  };
  await using screen = await renderElement(
    <RegistryContext value={appAtomRegistry}>
      <MessagesTimeline
        {...props}
        timelineEntries={entries}
        supportsConversationRollback
        availableRevertTurnCounts={new Map(runs.map((id, index) => [id, index + 1]))}
        onRevertToTurnCount={(turnCount, messageId) =>
          openRevertConfirm(props.routeThreadKey, { turnCount, messageId })
        }
      />
      <RevertConfirmHost
        threadKey={props.routeThreadKey}
        environmentId={ENVIRONMENT_ID}
        projection={projection}
        worktreePath="/worktree"
        taskFolderPath={null}
        onConfirm={onConfirm}
      />
    </RegistryContext>,
  );
  const edits = screen.getByRole("button", { name: "Edit from here" });
  await expect.element(edits.nth(1)).toBeEnabled();
  await edits.first().click();
  await expect.element(page.getByRole("button", { name: "Revert files too" })).toBeDisabled();
  await page.getByRole("button", { name: "Revert and keep changes" }).click();
  expect(onConfirm).toHaveBeenCalledWith(1, MessageId.make("destination"), false);
});

describe("MessagesTimeline work rows", () => {
  it("does not rerender settled resource rows when the active answer streams", async () => {
    const runId = RunId.make("streaming-run");
    const resource: Entry = {
      kind: "html-render",
      id: "settled-resource",
      createdAt: CREATED_AT,
      runId: null,
      htmlRender: { attachmentId: "visual", title: "Settled visual", height: 80 },
    };
    const renderHtmlRender = vi.fn(() => <span>Settled visual</span>);
    const props = {
      ...baseProps(),
      isWorking: true,
      latestRun: { runId, status: "running" as const, startedAt: CREATED_AT, completedAt: null },
      renderHtmlRender,
    };
    const entries = (text: string) => [
      resource,
      message("Continue", { runId }),
      message(text, { role: "assistant", runId, streaming: true }, "answer"),
    ];
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries("First chunk")} />,
    );
    await expect.element(screen.getByText("First chunk", { exact: true })).toBeVisible();
    renderHtmlRender.mockClear();
    await screen.rerender(
      <MessagesTimeline {...props} timelineEntries={entries("Second chunk")} />,
    );
    await expect.element(screen.getByText("Second chunk", { exact: true })).toBeVisible();
    expect(renderHtmlRender).not.toHaveBeenCalled();
  });

  it.each([
    { targetEnvironment: ENVIRONMENT_ID, href: `/${ENVIRONMENT_ID}/older-thread`, refresh: true },
    {
      targetEnvironment: "linked-machine",
      href: `/linked/${ENVIRONMENT_ID}/linked-machine/older-thread`,
      refresh: false,
    },
  ])(
    "links a thread read using its recorded title and environment",
    async ({ targetEnvironment, href, refresh }) => {
      setup();
      const titles = Atom.make<AsyncResult.AsyncResult<Record<ThreadId, string>, never>>(
        AsyncResult.initial(),
      );
      const registry = AtomRegistry.make();
      using _registry = { [Symbol.dispose]: () => registry.dispose() };
      environmentQuery.titles = titles;
      environmentQuery.titleEnvironments = [];
      onTestFinished(() => {
        environmentQuery.titles = null;
      });
      const projectedItem = v2Item("dynamic_tool", {
        runId: null,
        toolName: "mcp__t3-code__t3_thread_read",
        input: { threadId: "older-thread" },
        output: {
          thread: {
            threadId: "older-thread",
            title: "Recorded title",
            link: `[Recorded title](t3-thread://v2/${targetEnvironment}/older-thread)`,
          },
        },
        outputOmitted: true,
        updatedAt: DateTime.makeUnsafe(CREATED_AT),
      });
      const entries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [projectedItem],
        optimisticMessages: [],
      });
      const props = baseProps();
      await using screen = await renderElement(
        <RegistryContext value={registry}>
          <MessagesTimeline {...props} timelineEntries={entries} />
        </RegistryContext>,
      );
      await expect
        .element(screen.getByRole("link", { name: "Recorded title" }))
        .toHaveAttribute("href", href);
      if (refresh) {
        expect(new Set(environmentQuery.titleEnvironments)).toEqual(new Set([targetEnvironment]));
        await act(() =>
          registry.set(
            titles,
            AsyncResult.success({ [ThreadId.make("older-thread")]: "Current title" }),
          ),
        );
        await expect
          .element(screen.getByRole("link", { name: "Current title" }))
          .toHaveAttribute("href", href);
      } else {
        expect(environmentQuery.titleEnvironments).toEqual([]);
      }
    },
  );

  it("keeps following a streaming turn after a heading is expanded at the bottom", async () => {
    const props = { ...baseProps(), isWorking: true };
    const runId = RunId.make("live-run");
    const container = document.createElement("div");
    container.style.cssText =
      "height: min(600px, 100vh); width: 900px; display: flex; flex-direction: column;";
    const entries = [
      ...Array.from({ length: 12 }, (_, index) =>
        message(`Earlier context ${index}`, {}, `context-${index}`),
      ),
      message("Progress details\n\n".repeat(50), { role: "assistant", runId }, "progress"),
      work("work-step", { runId, label: "Ran check", tone: "tool" }),
      message("Done", { role: "assistant", runId }, "final"),
    ];
    await using screen = await render(<MessagesTimeline {...props} timelineEntries={entries} />, {
      container,
    });
    const heading = screen.getByRole("button", { name: /^Worked for/ });
    await expect.element(heading).toHaveStyle({ pointerEvents: "auto" });
    const viewport = props.listRef.current!.getScrollableNode()!;
    const distanceFromEnd = () =>
      viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThan(2));
    await heading.click();
    await screen.rerender(
      <MessagesTimeline
        {...props}
        timelineEntries={[
          ...entries,
          message("Streamed reply\n\n".repeat(40), { role: "assistant", runId }, "streamed"),
        ]}
      />,
    );
    await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThan(2));
  });

  it("loads a streamed approval patch when review opens and hides it again", async () => {
    setup();
    const itemId = TurnItemId.make("approval-patch");
    environmentQuery.data = {
      item: { type: "file_change", id: itemId, diffStr: "@@ -1 +1 @@\n-old\n+proposed" },
    };
    onTestFinished(() => setup());
    await using screen = await renderTimeline([], {
      onRespondToApproval: async () => {},
      pendingApprovals: [
        {
          requestId: RuntimeRequestId.make("patch-request"),
          requestKind: "file-change",
          createdAt: CREATED_AT,
          detail: "Update two files",
          responseCapability: "live",
          files: ["src/one.ts", "src/two.ts"].map((path) => ({
            path,
            source: { threadId: ThreadId.make("thread-1"), itemId, revision: "live" },
          })),
        },
      ],
    });
    expect(screen.text()).not.toContain("+proposed");
    await screen.getByRole("button", { name: "Review diff" }).click();
    await vi.waitFor(() => {
      expect(screen.getByLabelText("Proposed diff").element().textContent).toContain("+proposed");
    });
    expect(screen.getByLabelText("Proposed diff").element().querySelectorAll("pre")).toHaveLength(
      1,
    );
    await screen.getByRole("button", { name: "Hide diff" }).click();
    await expect.element(screen.getByLabelText("Proposed diff")).not.toBeInTheDocument();
  });

  it("keeps live assistant text citable and expands the work window below a fixed bar", async () => {
    using _turnWorkFold = withTurnWorkFold();
    const runId = RunId.make("history-run");
    const navigations: TimelineNavigation[] = [];
    await using screen = await renderTimeline(
      [
        message("Build it", { runId }),
        ...Array.from({ length: 2000 }, (_, index) =>
          message(`History answer ${index}`, { runId, role: "assistant" }, `history-${index}`),
        ),
        message("Live answer", { runId, role: "assistant", streaming: true }, "live-answer"),
      ],
      {
        isWorking: true,
        activeTurnStartedAt: CREATED_AT,
        latestRun: { runId, status: "running", startedAt: CREATED_AT, completedAt: null },
        onViewportAttach: (viewport) =>
          viewport.subscribe((navigation) => navigations.push(navigation)),
      },
    );
    await expect.element(screen.getByText("Live answer", { exact: true })).toBeVisible();
    expect(
      screen
        .getByText("Live answer", { exact: true })
        .element()
        .closest('[data-assistant-citation-source="live-answer"]'),
    ).not.toBeNull();
    const bar = screen.getByRole("button", { name: "Open work history" });
    await expect.element(bar).toHaveAttribute("aria-expanded", "false");
    const history = screen.getByRole("region", { name: "Work history" }).element();
    expect(history.clientHeight).toBeGreaterThan(0);
    expect(history.clientHeight).toBeLessThanOrEqual(220);
    const mountedSources = () =>
      screen.container.querySelectorAll("[data-assistant-citation-source]").length;
    expect(mountedSources()).toBeLessThan(60);
    const barElement = bar.element();
    const barTop = barElement.getBoundingClientRect().top;
    const viewport = history.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const fullHeight = viewport.scrollHeight;
    expect(fullHeight).toBeGreaterThan(2000 * 20);
    expect(fullHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThanOrEqual(2);
    const tailSources = mountedSources();
    const tailAnchor = history.querySelector<HTMLElement>("[data-assistant-citation-source]")!;
    let tailAnchorTop = 0;
    await act(() => {
      viewport.scrollTop = fullHeight - viewport.clientHeight - 400;
      viewport.dispatchEvent(new Event("scroll"));
      tailAnchorTop = tailAnchor.getBoundingClientRect().top;
    });
    await expect.element(screen.getByRole("button", { name: "Jump to latest" })).toBeVisible();
    await vi.waitFor(() => expect(mountedSources()).toBeGreaterThan(tailSources));
    expect(Math.abs(tailAnchor.getBoundingClientRect().top - tailAnchorTop)).toBeLessThanOrEqual(1);
    await expect.element(bar).toHaveAttribute("aria-expanded", "false");
    expect(Math.abs(viewport.scrollHeight - fullHeight)).toBeLessThan(fullHeight / 10);
    expect(mountedSources()).toBeLessThan(70);
    expect(barElement.getBoundingClientRect().top).toBe(barTop);
    await screen.getByRole("button", { name: "Jump to latest" }).click();
    await expect.element(screen.getByText("Live answer", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Jump to latest" }))
      .not.toBeInTheDocument();
    await act(() => {
      viewport.scrollTop = 0;
      viewport.dispatchEvent(new Event("scroll"));
    });
    await expect.element(screen.getByText("History answer 0", { exact: true })).toBeVisible();
    await vi.waitFor(() => expect(viewport.scrollTop).toBe(0));
    await screen.getByRole("button", { name: "Jump to latest" }).click();
    const barTops = new Set<number>();
    const resizes = new ResizeObserver(() => barTops.add(barElement.getBoundingClientRect().top));
    resizes.observe(history);
    using _resizes = { [Symbol.dispose]: () => resizes.disconnect() };

    await bar.click();
    await expect
      .element(screen.getByRole("button", { name: "Close work history" }))
      .toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("History answer 0", { exact: true })).toBeInTheDocument();
    expect(navigations).not.toContainEqual({ source: "command", releasesFollow: true });
    await Promise.all(history.getAnimations().map((animation) => animation.finished));
    await vi.waitFor(() =>
      expect(navigations).toContainEqual({ source: "command", releasesFollow: true }),
    );
    expect(getComputedStyle(history).maxHeight).toBe("none");
    expect(
      screen.getByText("History answer 0", { exact: true }).element().getBoundingClientRect().top,
    ).toBeGreaterThanOrEqual(history.getBoundingClientRect().top);
    expect(barElement.getBoundingClientRect().top).toBe(barTop);
    expect([...barTops]).toEqual([barTop]);
    expect(mountedSources()).toBeLessThan(120);

    await screen.getByRole("button", { name: "Close work history" }).click();
    await expect.element(barElement).toHaveAttribute("aria-expanded", "false");
    await Promise.all(history.getAnimations().map((animation) => animation.finished));
    expect(history.clientHeight).toBeLessThanOrEqual(220);
    await vi.waitFor(() => expect(mountedSources()).toBeLessThan(60));
    expect(barElement.getBoundingClientRect().top).toBe(barTop);
    expect([...barTops]).toEqual([barTop]);

    await bar.click();
    await expect
      .element(screen.getByText("History answer 49", { exact: true }))
      .toBeInTheDocument();
    await Promise.all(history.getAnimations().map((animation) => animation.finished));
    expect(screen.container.textContent).not.toContain("History answer 50");
    await act(() => {
      screen.getByText("History answer 49", { exact: true }).element().scrollIntoView();
    });
    await expect
      .element(screen.getByText("History answer 99", { exact: true }))
      .toBeInTheDocument();
  });

  it("hides Jump to latest once a collapsed work row leaves nothing below", async () => {
    using _turnWorkFold = withTurnWorkFold();
    const runId = RunId.make("thought-run");
    const thought = (id: string, detail: string) =>
      work(id, {
        runId,
        label: "Thinking",
        tone: "thinking",
        itemType: "reasoning",
        detail,
        toolLifecycleStatus: "completed",
      });
    await using screen = await renderTimeline(
      [
        message("Build it", { runId }),
        thought("thought-1", "Long thought line\n\n".repeat(30)),
        thought("thought-2", "Second thought"),
      ],
      {
        isWorking: true,
        activeTurnStartedAt: CREATED_AT,
        latestRun: { runId, status: "running", startedAt: CREATED_AT, completedAt: null },
      },
    );
    const history = screen.getByRole("region", { name: "Work history" }).element();
    const viewport = history.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const row = history.querySelector<HTMLElement>("[aria-expanded]")!;
    await click(row);
    await vi.waitFor(() => {
      expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
      expect(viewport.scrollTop).toBeGreaterThan(0);
    });
    viewport.scrollTop = 0;
    await expect.element(screen.getByRole("button", { name: "Jump to latest" })).toBeVisible();

    await click(row);
    await expect.element(row).toHaveAttribute("aria-expanded", "false");
    expect(viewport.scrollHeight).toBeLessThanOrEqual(viewport.clientHeight);
    await expect
      .element(screen.getByRole("button", { name: "Jump to latest" }))
      .not.toBeInTheDocument();
  });

  it("keeps following the end while the work history opens and collapses", async () => {
    using _turnWorkFold = withTurnWorkFold();
    const runId = RunId.make("collapse-run");
    const navigations: TimelineNavigation[] = [];
    const props = {
      ...baseProps(),
      isWorking: true,
      activeTurnStartedAt: CREATED_AT,
      latestRun: { runId, status: "running" as const, startedAt: CREATED_AT, completedAt: null },
      onViewportAttach: (viewport: TimelineViewport) =>
        viewport.subscribe((navigation) => navigations.push(navigation)),
    };
    const entries = (steps: number) => [
      ...Array.from({ length: 40 }, (_, index) =>
        message(`Earlier ${index}`, {}, `earlier-${index}`),
      ),
      message("Build it", { runId }),
      ...Array.from({ length: steps }, (_, index) =>
        message(`Step ${index}`, { runId, role: "assistant" }, `step-${index}`),
      ),
    ];
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries(12)} />,
    );
    const bar = screen.getByRole("button", { name: "Open work history" });
    await expect.element(bar).toBeVisible();
    const viewport = props.listRef.current!.getScrollableNode()!;
    const gap = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await vi.waitFor(() => expect(gap()).toBeLessThan(2));
    const barElement = bar.element();
    await bar.click();
    const history = screen.getByRole("region", { name: "Work history" }).element();
    await expect.element(screen.getByText("Step 0", { exact: true })).toBeInTheDocument();
    await Promise.all(history.getAnimations().map((animation) => animation.finished));
    await vi.waitFor(() => expect(gap()).toBeLessThan(2));

    await screen.rerender(<MessagesTimeline {...props} timelineEntries={entries(13)} />);
    await expect.element(screen.getByText("Step 12", { exact: true })).toBeInTheDocument();
    await vi.waitFor(() => expect(gap()).toBeLessThan(2));

    const barTop = barElement.getBoundingClientRect().top;
    const expandedHeight = history.clientHeight;
    const barTops = new Set<number>();
    const resizes = new ResizeObserver(() => barTops.add(barElement.getBoundingClientRect().top));
    resizes.observe(history);
    using _resizes = { [Symbol.dispose]: () => resizes.disconnect() };
    history.style.transitionDuration = "10s";
    await screen.getByRole("button", { name: "Close work history" }).click();
    await vi.waitFor(() => expect(history.clientHeight).toBeLessThan(expandedHeight - 20));
    await screen.rerender(<MessagesTimeline {...props} timelineEntries={entries(14)} />);
    const arrivedHeight = history.clientHeight;
    await vi.waitFor(() => expect(history.clientHeight).toBeLessThan(arrivedHeight - 60));
    for (const animation of history.getAnimations()) animation.finish();
    await vi.waitFor(() =>
      expect(history.querySelector('[data-slot="scroll-area-viewport"]')).not.toBeNull(),
    );
    expect(Math.min(...barTops)).toBeGreaterThan(barTop - 2);
    await vi.waitFor(() => expect(gap()).toBeLessThan(2));

    await screen.rerender(<MessagesTimeline {...props} timelineEntries={entries(15)} />);
    await expect.element(screen.getByText("Step 14", { exact: true })).toBeInTheDocument();
    await vi.waitFor(() => expect(gap()).toBeLessThan(2));
    expect(navigations.filter((navigation) => navigation.source !== "pointer")).toEqual([]);
  });

  it.each(["delegated", "legacy", "missing"] as const)(
    "uses the reported task for %s completion notifications",
    async (source) => {
      setup();
      const now = DateTime.makeUnsafe(CREATED_AT);
      const childThreadId = ThreadId.make("shared-child");
      const task = (
        id: string,
        status: OrchestrationV2Subagent["status"],
        result: string,
      ): OrchestrationV2Subagent => ({
        id: NodeId.make(id),
        threadId: ThreadId.make("thread-1"),
        runId: null,
        parentNodeId: NodeId.make("parent-root"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Simplify delivery",
        title: "Simplify delivery",
        model: null,
        status,
        result,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      });
      const tasks = [
        task("original", "interrupted", "Old interrupted progress"),
        task("continued", "completed", "Final implementation report"),
        task(
          "follow-up",
          "completed",
          "## Follow-up\n**Result:** `#` starts a comment in <Config>",
        ),
      ];
      using _threadAtom = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(
        Atom.make({
          projection: { subagents: tasks, turnItems: [], visibleTurnItems: [] },
        }) as never,
      );
      const onOpenThread = vi.fn();
      await using screen = await renderTimeline(
        (source === "delegated" ? ["continued", "follow-up"] : [source]).map((id) =>
          work(`notification-${id}`, {
            label: "Notification fallback",
            tone: "info",
            itemType: "notification",
            projectedItem: v2Item("notification", {
              id: `notification-${id}`,
              source:
                source === "legacy"
                  ? { kind: "subagent", childThreadId }
                  : { kind: "delegated_task", childThreadId, taskIds: [NodeId.make(id)] },
              outcome: "completed",
              summary: "Notification fallback",
            }),
          }),
        ),
        { onOpenThread },
      );
      if (source === "delegated") {
        expect(screen.text()).toContain("Final implementation report");
        // A result is Markdown: the row shows its text, and text that is not syntax stays.
        expect(screen.text()).toContain("Follow-up Result: # starts a comment in <Config>");
        expect(screen.text()).not.toContain("Old interrupted progress");
        await click(screen.buttons("Open Simplify delivery")[0]!);
        // A subagent's card says how it was clicked, so it opens beside the thread or in its place.
        expect(onOpenThread).toHaveBeenCalledWith(childThreadId, undefined, "primary");
      } else if (source === "legacy") {
        expect(screen.text()).toContain("Old interrupted progress");
      } else {
        expect(screen.text()).toContain("Notification fallback");
        expect(screen.text()).not.toContain("Old interrupted progress");
      }
    },
  );

  it("keeps a subagent group's disclosure per thread when a fork shares its rows", async () => {
    setup();
    using _threadAtom = vi
      .spyOn(environmentThreadDetails, "threadAtom")
      .mockReturnValue(Atom.make({ projection: { subagents: [] } }) as never);
    const subagent = (id: string) =>
      ({
        id,
        kind: "event",
        createdAt: CREATED_AT,
        projectedItem: v2Item("subagent", {
          id,
          status: "running",
          subagentId: id,
          origin: "app_owned",
          driver: "codex",
          providerInstanceId: "codex",
          childThreadId: `${id}-thread`,
          prompt: `Inspect ${id}`,
          result: null,
        }),
      }) as Entry;
    const props = baseProps();
    const parent = props.routeThreadKey;
    const fork = `${parent}-fork`;
    const timeline = (routeThreadKey: string) => (
      <MessagesTimeline
        {...props}
        routeThreadKey={routeThreadKey}
        timelineEntries={[subagent("child-a"), subagent("child-b")]}
      />
    );
    await using screen = await renderElement(timeline(parent));
    // The redesign draws each subagent as its own row, without a group disclosure; keyed by
    // thread, a fork's rows mount fresh, so no per-row state carries over from the parent.
    const rows = () => [...screen.container.querySelectorAll('[data-v2-item-type="subagent"]')];
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    const parentRows = rows();

    await screen.rerender(timeline(fork));
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows().some((row) => parentRows.includes(row))).toBe(false);
  });

  it("wraps fetched file reads and highlights more lines as they scroll into view", async () => {
    setup();
    const path = "/repo/src/a/long/path/to/worker.ts";
    const firstLine = `    const workerName = "${"background worker ".repeat(6)}";`;
    const lines = [
      firstLine,
      "/* A multiline comment",
      ...Array.from({ length: 36 }, () => "    continue;"),
      "*/",
      "    continue;",
    ];
    const fields = {
      id: "read-source",
      runId: null,
      toolName: "read",
      input: { path },
      updatedAt: DateTime.makeUnsafe(CREATED_AT),
    };
    const fetched = v2Item("dynamic_tool", {
      ...fields,
      output: [
        {
          type: "text",
          text: [
            `Read file ${path}, lines 2115-2154`,
            ...lines.map((text, index) => `${2115 + index}: ${text}`),
          ].join("\n"),
        },
      ],
    }) as { item: unknown };
    environmentQuery.error = null;
    environmentQuery.data = { item: fetched.item };
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [v2Item("dynamic_tool", { ...fields, outputOmitted: true })],
        optimisticMessages: [],
      }),
      { workspaceRoot: "/repo" },
    );
    screen.container.style.width = "390px";
    const toggle = screen.button(/^Read .*worker\.ts/);
    await click(toggle);
    const output = await vi.waitFor(() => {
      const region = screen.container.querySelector<HTMLElement>('[aria-label="File contents"]');
      expect(region).not.toBeNull();
      return region!;
    });
    const codeLines = Array.from(output.querySelectorAll("code"));
    const [first, second] = codeLines;
    const last = codeLines.at(-1)!;
    expect(first?.textContent).toBe(firstLine);
    expect(first!.getBoundingClientRect().height).toBeGreaterThan(
      second!.getBoundingClientRect().height,
    );
    expect(output.scrollWidth).toBe(output.clientWidth);
    expect(output.scrollHeight).toBeGreaterThan(output.clientHeight);
    expect(screen.text()).toContain("L2115-2154");
    expect(screen.text()).not.toContain("Read file ");

    await userEvent.hover(page.getByText("worker.ts", { exact: true }));
    await vi.waitFor(() => {
      const viewport = document.querySelector('[data-slot="tooltip-viewport"]');
      expect(viewport?.textContent).toBe(path);
      expect(viewport?.querySelectorAll(":scope > span > span")).toHaveLength(
        path.split("/").length,
      );
    });

    await vi.waitFor(() => expect(first?.querySelector("span")?.style.color).toBeTruthy());
    expect(last.querySelector("span")).toBeNull();
    await act(async () => {
      output.scrollTop = output.scrollHeight;
    });
    await vi.waitFor(() => expect(last.querySelector("span")?.style.color).toBeTruthy());
    expect(codeLines[37]?.querySelector("span")?.style.color).toBe(
      second?.querySelector("span")?.style.color,
    );
    expect(last.textContent).toBe(lines.at(-1));

    await click(output);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await click(toggle);
    expect(screen.container.contains(output)).toBe(false);
  });

  it("shows the absolute path once in an expanded missing-file error", async () => {
    setup();
    const relativePath = "opencode/missing.txt";
    const path = `/worktrees/feature/${relativePath}`;
    const fields = {
      id: "read-missing",
      runId: null,
      status: "failed",
      toolName: "read",
      input: { path: relativePath },
      updatedAt: DateTime.makeUnsafe(CREATED_AT),
    };
    const fetched = v2Item("dynamic_tool", {
      ...fields,
      output: [{ type: "text", text: `File not found: ${relativePath}` }],
    }) as { item: unknown };
    environmentQuery.error = null;
    environmentQuery.data = { item: fetched.item };
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [v2Item("dynamic_tool", { ...fields, outputOmitted: true })],
        optimisticMessages: [],
      }),
      { workspaceRoot: "/repo", markdownCwd: "/worktrees/feature" },
    );
    const toggle = screen.button(/^Read .*missing\.txt/);
    await click(toggle);
    const details = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    await vi.waitFor(() => {
      expect(details?.textContent).toBe(`File not found: ${path}`);
    });
  });

  it.each([
    {
      provider: "Cursor SDK",
      path: "/repo/config.json",
      content: '{\n\n  "enabled": true\n}',
      output: { content: '{\n\n  "enabled": true\n}', totalLines: 4, fileSize: 22 },
    },
    {
      provider: "Grok ACP",
      path: "/repo/README.md",
      content: "# todo_list",
      // From the archived Grok 1.0.41 todo_list recording, with the workspace path resolved.
      output: {
        type: "ReadFile",
        FileContent: {
          content: "1→# todo_list\n",
          content_concise: "1→# todo_list\n",
          absolute_path: "/repo/README.md",
          offset: null,
          raw_output: "# todo_list\n",
          total_lines: 2,
        },
      },
    },
  ])(
    "opens a whole-file $provider read without a gutter or range",
    async ({ path, content, output }) => {
      setup();
      await using screen = await renderTimeline(
        deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [
            v2Item("dynamic_tool", {
              id: "read-config",
              runId: null,
              toolName: "Read",
              input: { path },
              output,
              updatedAt: DateTime.makeUnsafe(CREATED_AT),
            }),
          ],
          optimisticMessages: [],
        }),
        { workspaceRoot: "/repo" },
      );
      const toggle = screen.button(/^Read /);
      await click(toggle);
      const details = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
      const region = details?.querySelector('[aria-label="File contents"]');
      const lines = Array.from(region?.querySelectorAll("code") ?? []);
      expect(lines.map((line) => line.textContent)).toEqual(content.split("\n"));
      for (const line of lines) {
        expect(line.getBoundingClientRect().height).toBeGreaterThan(0);
      }
      expect(region?.querySelector('[aria-hidden="true"]')).toBeNull();
      expect(details?.textContent).not.toMatch(/L\d+-\d+/);
    },
  );

  it("toggles an answered feedback report from the keyboard", async () => {
    setup();
    using consoleError = vi.spyOn(console, "error");
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          v2Item("feedback_request", {
            feedbackStatus: "sent",
            updatedAt: DateTime.makeUnsafe(CREATED_AT),
            preview: {
              kind: "bug",
              subject: "Sample subject",
              expected: "",
              actual: "",
              workaround: "",
              trace: null,
            },
          }),
        ],
        optimisticMessages: [],
      }),
    );
    const toggle = screen.getByRole("button", { name: /Feedback for the T3 team/ });
    toggle.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await userEvent.keyboard(" ");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe("MessagesTimeline messages", () => {
  it.each([0.98, 1.02])("keeps row sizes in layout pixels at scale %s", async (scale) => {
    const props = baseProps();
    const entries = [
      message("A paragraph that wraps across the conversation. ".repeat(100), {
        role: "assistant",
      }),
      message("The next prompt", {}, "next-prompt"),
    ];
    const timeline = (resolvedTheme: "light" | "dark") => (
      <MessagesTimeline {...props} timelineEntries={entries} resolvedTheme={resolvedTheme} />
    );
    await using screen = await renderElement(timeline("light"));
    const first = screen.container.querySelector<HTMLElement>("[data-timeline-row-id]")!;
    const next = screen.container.querySelector<HTMLElement>(
      '[data-timeline-row-id="entry-next-prompt"]',
    )!;
    const height = first.getBoundingClientRect().height;
    await vi.waitFor(() =>
      expect(props.listRef.current!.getState().sizeAtIndex(0)).toBe(Math.round(height)),
    );
    await new Promise<void>((resolve) => {
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        resolve();
      });
      observer.observe(first);
    });
    screen.container.style.transform = `scale(${scale})`;
    await screen.rerender(timeline("dark"));
    screen.container.style.transform = "";
    await vi.waitFor(() => {
      expect(props.listRef.current!.getState().sizeAtIndex(0)).toBe(Math.round(height));
      expect(
        Math.abs(next.getBoundingClientRect().top - first.getBoundingClientRect().bottom),
      ).toBeLessThanOrEqual(1);
    });
  });

  it("settles when equally long messages have very different rendered heights", async () => {
    const props = baseProps();
    const tall = message("a\n\n".repeat(6000), { role: "assistant" }, "tall");
    const earlier = Array.from({ length: 80 }, (_, index) =>
      message(
        `<details><summary>Reply ${index}</summary>${"compact ".repeat(2250)}</details>`,
        { role: "assistant" },
        `earlier-${index}`,
      ),
    );
    let nestedCommits = 0;
    let maxNestedCommits = 0;
    const onRender = (_id: string, phase: string) => {
      nestedCommits = phase === "nested-update" ? nestedCommits + 1 : 0;
      maxNestedCommits = Math.max(maxNestedCommits, nestedCommits);
    };
    const timeline = (entries: Entry[]) => (
      <Profiler id="timeline" onRender={onRender}>
        <MessagesTimeline {...props} timelineEntries={entries} />
      </Profiler>
    );
    await using screen = await renderElement(timeline([tall]));
    await vi.waitFor(() =>
      expect(props.listRef.current?.getState().sizeAtIndex(0)).toBeGreaterThan(100_000),
    );
    const viewport = props.listRef.current!.getScrollableNode()!;
    await act(() => {
      viewport.scrollTop = 0;
      viewport.dispatchEvent(new Event("scroll"));
    });
    await screen.rerender(timeline([...earlier, tall]));
    await act(() => {
      void props.listRef.current!.scrollToIndex({ index: 0, animated: false });
    });
    await vi.waitFor(async () => {
      await act(() => {
        viewport.scrollTop = 0;
        viewport.dispatchEvent(new Event("scroll"));
      });
      expect(screen.text().includes("Reply 0")).toBe(true);
      expect(props.listRef.current!.getState().sizeAtIndex(0)).toBeGreaterThan(0);
    });
    expect(maxNestedCommits).toBeLessThan(20);
  });

  it("re-measures rows its hidden pane sized at another width once the pane shows again", async () => {
    const props = baseProps();
    const entries = Array.from({ length: 4 }, (_, index) =>
      message(
        `Reply ${index}: ${"wrapping words ".repeat(120)}`,
        { role: "assistant" },
        `wrap-${index}`,
      ),
    );
    const pane = (visible: boolean): LayoutPaneState => ({
      tabId: "tab-1",
      paneId: "pane-1",
      split: false,
      narrow: false,
      leadingEdge: true,
      trailingEdge: true,
      focused: visible,
      related: false,
      visible,
    });
    const timeline = (visible: boolean, resolvedTheme: "light" | "dark") => (
      <LayoutPaneContext value={pane(visible)}>
        <MessagesTimeline {...props} timelineEntries={entries} resolvedTheme={resolvedTheme} />
      </LayoutPaneContext>
    );
    await using screen = await renderElement(timeline(true, "light"));
    const first = () => screen.container.querySelector<HTMLElement>("[data-timeline-row-id]")!;
    const shownHeight = () => Math.round(first().getBoundingClientRect().height);
    const stored = () => props.listRef.current!.getState().sizeAtIndex(0);
    await vi.waitFor(() => expect(stored()).toBe(shownHeight()));
    const wide = shownHeight();
    // Like a kept pane off screen while the window narrows: not drawn, and a re-render sizes its rows.
    screen.container.style.contentVisibility = "hidden";
    screen.container.style.width = "400px";
    await screen.rerender(timeline(false, "dark"));
    await vi.waitFor(() => expect(stored()).toBeGreaterThan(wide));
    screen.container.style.width = "900px";
    screen.container.style.contentVisibility = "";
    await screen.rerender(timeline(true, "dark"));
    await vi.waitFor(() => expect(stored()).toBe(shownHeight()));
    expect(shownHeight()).toBe(wide);
  });

  it("keeps rows in item order after a reload or thread switch, before any timer runs", async () => {
    setup();
    // NVDA's browse mode keeps the first DOM order it reads, so a timer that sorts rows later is too late.
    using _timers = fakeTimers();
    const thread = (name: string) =>
      Array.from({ length: 120 }, (_, index) =>
        message(
          `${name} turn ${index}:\n\n${"x ".repeat(200)}`,
          { role: index % 2 === 0 ? "user" : "assistant" },
          `${name}-${index}`,
        ),
      );
    const props = baseProps();
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={thread("A")} />,
    );
    const turnsInDomOrder = () =>
      [...screen.container.querySelectorAll("h3")].map((heading) =>
        Number(/turn (\d+):/.exec(heading.parentElement?.textContent ?? "")?.[1]),
      );
    const expectItemOrder = () => {
      const turns = turnsInDomOrder();
      expect(turns).toEqual(turns.toSorted((a, b) => a - b));
    };

    expect(screen.text()).toContain("A turn 118:");
    expect(turnsInDomOrder()).toContain(0);
    expectItemOrder();

    await screen.rerender(
      <MessagesTimeline
        {...props}
        routeThreadKey={`${props.routeThreadKey}-other`}
        timelineEntries={thread("B")}
      />,
    );
    expect(screen.text()).toContain("B turn 118:");
    expect(screen.text()).not.toContain("A turn");
    expectItemOrder();
  });

  it("opens a working parent thread at its end without landing short", async () => {
    setup();
    const props = baseProps();
    const parent = Array.from({ length: 30 }, (_, index) =>
      message(
        `Parent turn ${index}:\n\n${"x ".repeat(200)}`,
        { role: index % 2 === 0 ? "user" : "assistant" },
        `parent-${index}`,
      ),
    );
    await using screen = await renderElement(
      <MessagesTimeline
        {...props}
        parentThreadLink={{ title: "Parent thread", open: () => {} }}
        timelineEntries={[message("Short child reply.", { role: "assistant" }, "child-0")]}
      />,
    );
    expect(screen.text()).toContain("Subagent of");
    const viewport = props.listRef.current!.getScrollableNode()!;
    const end = () => viewport.scrollHeight - viewport.clientHeight;
    // Distance from the end as each scroll lands, against the content height at that moment.
    const shortfalls: number[] = [];
    viewport.addEventListener("scroll", () =>
      shortfalls.push(Math.round(end() - viewport.scrollTop)),
    );

    // A working parent's footer (queued turns, its subagents) is taller than the child's.
    await screen.rerender(
      <MessagesTimeline
        {...props}
        routeThreadKey={`${props.routeThreadKey}-parent`}
        timelineEntries={parent}
        footer={<div style={{ height: 300 }}>Waiting on 4 subagents</div>}
        isWorking
      />,
    );
    await vi.waitFor(() => {
      expect(screen.text()).toContain("Parent turn 29:");
      expect(end() - viewport.scrollTop).toBeLessThanOrEqual(1);
    });

    expect(shortfalls.length).toBeGreaterThan(0);
    expect(shortfalls).toEqual(shortfalls.map(() => 0));
  });

  it("keeps a running turn at its end when its older history lands", async () => {
    setup();
    const props = baseProps();
    const reply = (id: string, paragraphs: number) =>
      message(`Reply ${id}.\n\n`.repeat(paragraphs), { role: "assistant" }, id);
    // The first window can start inside the running turn, below its prompt.
    const latest = [reply("running", 4)];
    const older = Array.from({ length: 9 }, (_, index) => [
      message(`Prompt ${index}`, {}, `prompt-${index}`),
      reply(`reply-${index}`, 30),
    ]).flat();
    await using screen = await renderElement(
      <MessagesTimeline {...props} isWorking timelineEntries={latest} />,
    );
    const viewport = props.listRef.current!.getScrollableNode()!;
    const distanceFromEnd = () =>
      viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThan(2));

    await screen.rerender(
      <MessagesTimeline {...props} isWorking timelineEntries={[...older, ...latest]} />,
    );
    await vi.waitFor(
      () => {
        expect(screen.text()).toContain("Prompt 8");
        expect(distanceFromEnd()).toBeLessThan(2);
      },
      { timeout: 3000 },
    );
  });

  it("keeps a running turn's rows in place in the frames after its older history lands", async () => {
    setup();
    const props = baseProps();
    const reply = (id: string, paragraphs: number) =>
      message(`Reply ${id}.\n\n`.repeat(paragraphs), { role: "assistant" }, id);
    const latest = [message("Prompt latest", {}, "prompt-latest"), reply("running", 30)];
    const older = Array.from({ length: 9 }, (_, index) => [
      message(`Prompt ${index}`, {}, `prompt-${index}`),
      reply(`reply-${index}`, 30),
    ]).flat();
    // Settled at the end, then a turn starts.
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={latest} />,
    );
    const viewport = props.listRef.current!.getScrollableNode()!;
    await vi.waitFor(() => {
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2);
      expect(props.listRef.current!.getState().isFollowingEnd).toBe(true);
    });
    await screen.rerender(<MessagesTimeline {...props} isWorking timelineEntries={latest} />);
    // An animated follow still in flight when rows land is left to the list (it skips its anchor).
    let lastScrollTop = -1;
    let stillChecks = 0;
    await vi.waitFor(() => {
      stillChecks = viewport.scrollTop === lastScrollTop ? stillChecks + 1 : 0;
      lastScrollTop = viewport.scrollTop;
      expect(stillChecks).toBeGreaterThanOrEqual(8);
    });
    const runningBottom = () => {
      const row = screen.container.querySelector('[data-message-id="running"]');
      return row ? row.getBoundingClientRect().bottom - viewport.getBoundingClientRect().top : null;
    };
    const before = runningBottom();
    expect(before).not.toBeNull();
    const rowsBefore = props.listRef.current!.getState().data.length;

    // An animated end-follow would start from the offset the older rows pushed down and scroll
    // through them, so the reply moves with every scroll event until it is back.
    const moves: number[] = [];
    const recordMove = () =>
      moves.push(Math.round(Math.abs((runningBottom() ?? Infinity) - before!)));
    viewport.addEventListener("scroll", recordMove);
    using _listening = {
      [Symbol.dispose]: () => viewport.removeEventListener("scroll", recordMove),
    };
    await screen.rerender(
      <MessagesTimeline {...props} isWorking timelineEntries={[...older, ...latest]} />,
    );
    recordMove();
    stillChecks = 0;
    await vi.waitFor(
      () => {
        stillChecks = viewport.scrollTop === lastScrollTop ? stillChecks + 1 : 0;
        lastScrollTop = viewport.scrollTop;
        expect(stillChecks).toBeGreaterThanOrEqual(8);
      },
      { timeout: 3000 },
    );
    expect(props.listRef.current!.getState().data.length).toBeGreaterThan(rowsBefore);
    expect(moves).toEqual(moves.map(() => 0));
  });

  it("has a prompt that arrived while the window was hidden at the top before the first frame back", async () => {
    setup();
    const props = baseProps();
    // Like a thread a scheduled task wakes: its first prompt arrives below earlier replies.
    const replies = Array.from({ length: 8 }, (_, index) =>
      message(`Reply ${index}.\n\n`.repeat(20), { role: "assistant" }, `reply-${index}`),
    );
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={replies} />,
    );
    const viewport = props.listRef.current!.getScrollableNode()!;
    await vi.waitFor(() =>
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2),
    );
    // A hidden window runs no frames and fires no scroll events, so the list would miss a move.
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    using _shown = {
      [Symbol.dispose]: () => Reflect.deleteProperty(document, "visibilityState"),
    };

    await screen.rerender(
      <MessagesTimeline
        {...props}
        anchorMessageId={MessageId.make("prompt-new")}
        timelineEntries={[...replies, message("Scheduled check", {}, "prompt-new")]}
      />,
    );
    await vi.waitFor(() => expect(screen.text()).toContain("Scheduled check"));
    const prompt = screen.container.querySelector('[data-message-id="prompt-new"]')!;
    const promptOffset = () =>
      prompt.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    await vi.waitFor(() => expect(prompt.getBoundingClientRect().height).toBeGreaterThan(0));

    Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
    // Before the first frame after the return.
    expect(promptOffset()).toBeGreaterThanOrEqual(0);
    expect(promptOffset()).toBeLessThan(120);
  });

  it("does not count undrawn HTML renders as tall as a tall one that was drawn", async () => {
    setup();
    const props = baseProps();
    const render = (id: string): Entry => ({
      id,
      kind: "html-render",
      createdAt: CREATED_AT,
      runId: null,
      htmlRender: { attachmentId: id, title: id, height: 200 },
    });
    // A render at the 20,000 px fit cap, drawn at the end, among many short ones above it.
    const entries = [
      ...Array.from({ length: 30 }, (_, index) => [
        render(`render-${index}`),
        message(`Reply ${index}`, { role: "assistant" }, `reply-${index}`),
      ]).flat(),
      render("render-tall"),
    ];
    await using _screen = await renderElement(
      <MessagesTimeline
        {...props}
        renderHtmlRender={(row) => (
          <div style={{ height: row.id === "render-tall" ? 20_000 : 200 }}>{row.id}</div>
        )}
        timelineEntries={entries}
      />,
    );
    const list = props.listRef.current!;
    await vi.waitFor(() =>
      expect(list.getState().sizeAtIndex(entries.length - 1)).toBeGreaterThan(19_000),
    );
    expect(list.getState().contentLength).toBeLessThan(20_000 + 30 * 400);
  });

  it("lands the minimap's previous turn on its prompt when older turns load during the jump", async () => {
    const props = baseProps();
    const reply = (id: string) => message("Reply.\n\n".repeat(60), { role: "assistant" }, id);
    const turns = (ids: ReadonlyArray<string>) =>
      ids.flatMap((id) => [message(id, {}, id), reply(`${id}-r`)]);
    const recent = turns(["turn-5", "turn-6", "turn-7"]);
    await using screen = await renderTimeline(recent, props);
    const viewport = props.listRef.current!.getScrollableNode()!;
    const offsetOf = (id: string) => {
      const row = screen.container.querySelector(`[data-message-id="${id}"]`);
      return row ? row.getBoundingClientRect().top - viewport.getBoundingClientRect().top : null;
    };
    const turnAtTop = () =>
      ["turn-5", "turn-6", "turn-7"].findLast((id) => (offsetOf(id) ?? Infinity) < 100) ?? null;
    await vi.waitFor(() =>
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2),
    );
    const from = turnAtTop();
    const target = from === "turn-7" ? "turn-6" : "turn-5";
    const start = viewport.scrollTop;
    await click(screen.button("Previous turn"));
    await vi.waitFor(() => expect(viewport.scrollTop).toBeLessThan(start - 1));
    // Older turns land above while the jump animates.
    await screen.rerender(
      <MessagesTimeline
        {...props}
        timelineEntries={[...turns(["turn-0", "turn-1", "turn-2", "turn-3", "turn-4"]), ...recent]}
      />,
    );
    await vi.waitFor(
      () => {
        const offset = offsetOf(target);
        expect(offset, `${target} offset from the viewport top`).not.toBeNull();
        expect(offset!).toBeGreaterThanOrEqual(-2);
        expect(offset!).toBeLessThan(120);
      },
      { timeout: 5000 },
    );
  });

  it("renders unsafe user HTML as inert source text", async () => {
    const source =
      '<script>globalThis.__t3Xss = 1</script><img src="x" onerror="globalThis.__t3Xss = 2">';
    await using screen = await renderTimeline([message(source)]);
    expect(screen.text()).toContain(source);
    expect(screen.container.querySelector("script, img")).toBeNull();
    expect((globalThis as { __t3Xss?: number }).__t3Xss).toBeUndefined();
  });

  it("renders sanitized raw HTML in assistant messages", async () => {
    await using screen = await renderTimeline([
      message(
        [
          '<details onclick="globalThis.__t3Xss = 1">',
          "<summary>Safe details</summary>",
          "<script>globalThis.__t3Xss = 2</script>",
          '<img src="x" onerror="globalThis.__t3Xss = 3">',
          '<a href="javascript:globalThis.__t3Xss = 4">Unsafe link</a>',
          "</details>",
        ].join(""),
        { role: "assistant" },
      ),
    ]);
    expect(screen.container.querySelector("[data-markdown-details]")?.textContent).toContain(
      "Safe details",
    );
    expect(screen.text()).not.toContain("<details");
    expect(screen.container.querySelector("script, [onclick], [onerror]")).toBeNull();
    expect(screen.container.innerHTML).not.toContain("javascript:");
    await click(screen.button("Safe details"));
    expect((globalThis as { __t3Xss?: number }).__t3Xss).toBeUndefined();
  });

  const disclosureModes = ["inline", "delayed"];
  it.each(disclosureModes)("keeps the scroll position when toggling %s output", async (mode) => {
    const inline = mode === "inline" || mode === "at-end";
    setup();
    environmentQuery.data =
      mode === "grouped-end"
        ? {
            output: { text: `${"output line\n".repeat(10)}TOOL_INPUT_END`, truncated: false },
            running: false,
          }
        : null;
    environmentQuery.error = null;
    const props = baseProps();
    const composerOverlayHeight = mode === "grouped-end" ? 140 : 200;
    const tallEntries = Array.from({ length: 12 }, (_, index) =>
      message(
        `Message ${index}\n\n${"Long paragraph. ".repeat(80)}`,
        { role: "assistant" },
        `tall-${index}`,
      ),
    );
    const projectedItem = makeStreamingTimelineFixture().visibleTurnItems[1]!;
    const source = {
      detail: () => Atom.make(AsyncResult.initial()),
      commandOutput: () => Atom.make(AsyncResult.initial()),
    };
    let routeThreadKey = props.routeThreadKey;
    const timeline = () => (
      <MessagesTimeline
        {...props}
        routeThreadKey={routeThreadKey}
        liveFollowEnabled={mode === "at-end"}
        isWorking={mode === "at-end"}
        {...(inline
          ? {}
          : {
              turnItemSource: {
                detail: () => source.detail(),
                commandOutput: () => source.commandOutput(),
              },
            })}
        contentInsetEndAdjustment={composerOverlayHeight}
        timelineEntries={[
          ...tallEntries.slice(0, 6),
          {
            id: "tool-near-composer",
            kind: "work",
            createdAt: CREATED_AT,
            entry: {
              id: "tool-near-composer",
              createdAt: CREATED_AT,
              label: "Example tool",
              toolTitle: "Example tool",
              tone: "tool",
              itemType: "dynamic_tool",
              toolLifecycleStatus: "completed",
              toolData: { input: { query: `${"x".repeat(1200)} TOOL_INPUT_END` } },
              ...(inline
                ? {}
                : {
                    itemType: "command_execution",
                    projectedItem,
                    structuredPayload: projectedItem.item,
                  }),
            },
          },
          ...(mode.startsWith("grouped-")
            ? [
                {
                  id: "another-tool",
                  kind: "work" as const,
                  createdAt: CREATED_AT,
                  entry: {
                    id: "another-tool",
                    createdAt: CREATED_AT,
                    label: "Other tool",
                    tone: "tool" as const,
                    itemType: "dynamic_tool" as const,
                    toolLifecycleStatus: "completed" as const,
                    toolData: { input: { query: "other" } },
                  },
                },
              ]
            : []),
          ...(mode === "grouped-end"
            ? [message("Completed.", { role: "assistant" }, "final-message")]
            : mode === "at-end"
              ? [message("Done.", { role: "assistant" }, "final-message")]
              : tallEntries.slice(6)),
        ]}
      />
    );
    await using screen = await renderElement(
      mode === "grouped-delayed" ? (
        <MessagesTimeline {...props} timelineEntries={[message("Previous thread")]} />
      ) : (
        timeline()
      ),
    );
    if (mode === "grouped-end") screen.container.style.height = "648px";
    await vi.waitFor(() => expect(props.listRef.current?.getScrollableNode()).toBeTruthy());
    const viewport = props.listRef.current!.getScrollableNode()!;
    if (mode === "grouped-delayed") {
      routeThreadKey = `${routeThreadKey}-switched`;
      await screen.rerender(timeline());
      await vi.waitFor(() => expect(viewport.scrollHeight).toBeGreaterThan(3000));
      await act(() => viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 })));
    }
    if (mode.startsWith("grouped-")) {
      const group = () =>
        screen.container.querySelector<HTMLElement>(
          '[data-timeline-row-kind="work-toggle"] button',
        );
      // Rows above the group are measured after the first scroll lands, so the
      // group can settle off screen, where its expanded rows never mount.
      await vi.waitFor(async () => {
        await act(() => {
          void props.listRef.current!.scrollToIndex({ index: 6, animated: false });
        });
        const viewportRect = viewport.getBoundingClientRect();
        const groupRect = group()?.getBoundingClientRect();
        expect(groupRect?.top).toBeGreaterThanOrEqual(viewportRect.top);
        expect(groupRect?.bottom).toBeLessThanOrEqual(viewportRect.bottom - composerOverlayHeight);
      });
      await click(group()!);
      await vi.waitFor(() =>
        expect(
          screen.container.querySelector('[data-work-entry-id="tool-near-composer"]'),
        ).not.toBeNull(),
      );
      if (mode === "grouped-delayed") {
        await click(
          screen.container.querySelector<HTMLElement>('[data-work-entry-id="tool-near-composer"]')!,
        );
        await vi.waitFor(() => expect(screen.text()).toContain("Loading output"));
        await click(group()!);
      }
    }
    const header = () => {
      if (mode === "grouped-end")
        return screen.container.querySelector<HTMLElement>(
          '[data-work-entry-id="tool-near-composer"]',
        )!;
      if (mode === "grouped-delayed")
        return screen.container.querySelector<HTMLElement>(
          '[data-timeline-row-kind="work-toggle"] button',
        )!;
      const rows = screen.container.querySelectorAll<HTMLElement>(
        '[data-timeline-row-kind="work"] [role="button"]',
      );
      if (!rows[0]) throw new Error(screen.text());
      return rows[0];
    };
    const visibleBottom = () => viewport.getBoundingClientRect().bottom - composerOverlayHeight;
    await act(() => {
      void props.listRef.current!.scrollToIndex({ index: 6, animated: false });
    });
    if (mode === "at-end") {
      await act(() => {
        void props.listRef.current!.scrollToEnd({ animated: false });
      });
      await vi.waitFor(() => expect(props.listRef.current!.getState().isFollowingEnd).toBe(true));
    } else {
      await vi.waitFor(async () => {
        await act(() => {
          viewport.scrollTop += header().getBoundingClientRect().bottom - (visibleBottom() - 8);
          viewport.dispatchEvent(new Event("scroll"));
        });
        expect(resolveTimelineIsAtEnd(props.listRef.current!.getState())).toBe(false);
        expect(header().getBoundingClientRect().bottom).toBeLessThanOrEqual(visibleBottom());
        expect(header().getBoundingClientRect().top).toBeGreaterThan(
          viewport.getBoundingClientRect().top,
        );
      });
    }

    const disclosureHeight = () => {
      const content =
        mode === "grouped-delayed"
          ? viewport.querySelector("[data-tool-group-scroll]")
          : header().closest("[data-timeline-row-id]");
      const rowId = content?.closest<HTMLElement>("[data-timeline-row-id]")?.dataset.timelineRowId;
      const state = props.listRef.current!.getState();
      const index = rowId === undefined ? undefined : state.indexByKey(rowId);
      return index === undefined ? 0 : state.sizeAtIndex(index);
    };
    const scrollTop = viewport.scrollTop;
    const collapsedHeight = disclosureHeight();
    const headerTop = header().getBoundingClientRect().top;
    await click(header());
    if (!inline && mode !== "grouped-end") {
      await vi.waitFor(() => expect(screen.text()).toContain("Loading output"));
      environmentQuery.data = {
        output: { text: `${"output line\n".repeat(20)}TOOL_INPUT_END`, truncated: false },
        running: false,
      };
      await screen.rerender(timeline());
    }
    await vi.waitFor(() => {
      expect(screen.text()).toContain("TOOL_INPUT_END");
      expect(disclosureHeight()).toBeGreaterThan(collapsedHeight);
    });
    expect(Math.abs(viewport.scrollTop - scrollTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(header().getBoundingClientRect().top - headerTop)).toBeLessThanOrEqual(1);

    await click(header());
    await vi.waitFor(() => {
      expect(screen.text()).not.toContain("TOOL_INPUT_END");
      expect(disclosureHeight()).toBeLessThanOrEqual(collapsedHeight + 1);
    });
    expect(Math.abs(viewport.scrollTop - scrollTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(header().getBoundingClientRect().top - headerTop)).toBeLessThanOrEqual(1);
  });
});

const CITATION_REQUEST = {
  key: "activation-1",
  citation: {
    version: 1,
    environmentId: ENVIRONMENT_ID,
    threadId: ThreadId.make("thread-cited"),
    messageId: MessageId.make("cited"),
    text: "the cited answer",
    start: 0,
    end: 16,
    prefix: "",
    suffix: "",
  },
} satisfies NonNullable<TimelineProps["citationRequest"]>;

describe("MessagesTimeline citations", () => {
  it("moves focus to the cited response so screen readers follow it", async () => {
    await using _screen = await renderTimeline(
      [
        message("A question", {}, "question"),
        message("the cited answer", { role: "assistant" }, "cited"),
      ],
      { citationRequest: CITATION_REQUEST, citationHistory: { _tag: "found" } },
    );
    await vi.waitFor(() => {
      const cited = document.querySelector("[data-citation-highlighted]");
      expect(cited?.textContent).toContain("the cited answer");
      expect(cited?.contains(document.activeElement)).toBe(true);
    });
  });

  function CitationFollowTimeline({
    entries,
    routeThreadKey,
    citationRequest,
  }: {
    entries: Entry[];
    routeThreadKey: string;
    citationRequest: NonNullable<TimelineProps["citationRequest"]> | null;
  }) {
    const [staticProps] = useState(baseProps);
    const listRef = useRef<LegendListRef | null>(null);
    const [, setTimelineAnchor] = useState<{
      readonly threadKey: string | null;
      readonly messageId: MessageId | null;
    }>({ threadKey: routeThreadKey, messageId: null });
    const follow = useTimelineFollow({
      legendListRef: listRef,
      composerTimelineInset: 0,
      routeThreadKey,
      activeThreadKey: routeThreadKey,
      isServerThread: false,
      serverProjection: null,
      threadStatus: "live",
      activeActivityRun: null,
      activeRunningTurnId: null,
      timelineEntries: entries,
      timelineAnchorMessageId: null,
      setTimelineAnchor,
    });
    return (
      <div className="relative flex h-80 w-[640px] flex-col">
        <MessagesTimeline
          {...staticProps}
          listRef={listRef}
          routeThreadKey={routeThreadKey}
          displayThreadKey={routeThreadKey}
          timelineEntries={entries}
          citationRequest={citationRequest}
          citationHistory={{ _tag: "found" }}
          liveFollowEnabled={follow.timelineLiveFollowEnabled}
          onIsAtEndChange={follow.onIsAtEndChangeStable}
          onViewportAttach={follow.attachTimelineViewport}
        />
        {follow.showScrollToBottom ? (
          <ScrollToEndButton
            visible
            summary={[]}
            bottom={4}
            onScrollToEnd={() => follow.scrollToEnd(true)}
          />
        ) : null}
      </div>
    );
  }

  it("shows Scroll to end when opening a remembered scrolled-up thread", async () => {
    setup();
    const routeThreadKey = `environment-local:thread-remount-${Math.random().toString(36).slice(2)}`;
    const entries = Array.from({ length: 16 }, (_, index) => [
      message(`Question ${index}`, {}, `remount-user-${index}`),
      message(`Answer ${index}`, { role: "assistant" }, `remount-assistant-${index}`),
    ]).flat();
    rememberTimelinePosition(
      routeThreadKey,
      { rowId: "entry-remount-user-4", offsetWithinRow: 0, scrollOffset: 0, atEnd: false },
      false,
    );
    await using screen = await renderElement(
      <CitationFollowTimeline
        entries={entries}
        routeThreadKey={routeThreadKey}
        citationRequest={null}
      />,
    );
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    await vi.waitFor(() => {
      const row = screen.container.querySelector('[data-timeline-row-id="entry-remount-user-4"]');
      expect(row).not.toBeNull();
      expect(
        Math.abs(row!.getBoundingClientRect().top - viewport.getBoundingClientRect().top),
      ).toBeLessThanOrEqual(2);
      expect(screen.button("Next turn")).not.toBeDisabled();
    });
    await expect.element(screen.getByRole("button", { name: "Scroll to end" })).toBeVisible();

    viewport.scrollTop = viewport.scrollHeight;
    await expect
      .element(screen.getByRole("button", { name: "Scroll to end" }))
      .not.toBeInTheDocument();
  });

  it("shows Scroll to end after a text selection drag scrolls the timeline up", async () => {
    setup();
    const routeThreadKey = `environment-local:thread-select-${Math.random().toString(36).slice(2)}`;
    const entries = Array.from({ length: 16 }, (_, index) => [
      message(`Question ${index}`, {}, `select-user-${index}`),
      message(`Answer ${index} `.repeat(40), { role: "assistant" }, `select-assistant-${index}`),
    ]).flat();
    await using screen = await renderElement(
      <CitationFollowTimeline
        entries={entries}
        routeThreadKey={routeThreadKey}
        citationRequest={null}
      />,
    );
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    const distanceFromEnd = () =>
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    await vi.waitFor(() => {
      expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight * 3);
      expect(distanceFromEnd()).toBeLessThanOrEqual(2);
    });
    const lastAnswer = screen.container.querySelector<HTMLElement>(
      '[data-timeline-row-id="entry-select-assistant-15"]',
    )!;
    const answerBox = lastAnswer.getBoundingClientRect();
    const box = viewport.getBoundingClientRect();
    const x = Math.round(answerBox.left + 60);
    const startY = Math.round(Math.min(answerBox.bottom, box.bottom) - 30);
    const mouse = (
      type: "mousePressed" | "mouseMoved" | "mouseReleased",
      y: number,
      buttons: number,
    ) =>
      cdp().send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        button: "left",
        buttons,
        clickCount: 1,
      });
    await mouse("mousePressed", startY, 1);
    await mouse("mouseMoved", startY - 20, 1);
    // Holding the drag above the viewport makes the browser scroll the selection into history.
    let step = 0;
    await vi.waitFor(
      async () => {
        step += 1;
        await mouse("mouseMoved", Math.max(1, Math.round(box.top) - 30 - (step % 2)), 1);
        expect(distanceFromEnd()).toBeGreaterThan(viewport.clientHeight * 2);
      },
      { timeout: 5_000, interval: 50 },
    );
    await mouse("mouseReleased", Math.max(1, Math.round(box.top) - 30), 0);
    expect(distanceFromEnd()).toBeGreaterThan(viewport.clientHeight);
    expect(String(getSelection()).length).toBeGreaterThan(0);

    await expect.element(screen.getByRole("button", { name: "Scroll to end" })).toBeVisible();
  });
});

describe("MessagesTimeline automation prompts", () => {
  it("folds an automation prompt into a bubble titled by its task", async () => {
    setup({ scheduledTasks: [{ id: TASK_ID, title: "Nightly triage" }] });
    await using screen = await renderTimeline([
      message(AUTOMATION_PROMPT, { scheduledTaskId: TASK_ID }),
    ]);
    const row = screen.button(/^Automation/);
    expect(row.textContent).toContain("Nightly triage");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(screen.text()).not.toContain("close duplicates");

    await click(row);
    expect(screen.text()).toContain("Label every new issue and close duplicates.");
    const link = [...screen.container.querySelectorAll("a")].find(
      (anchor) => anchor.textContent === "Open automation",
    );
    expect(link?.getAttribute("href")).toContain(`taskId=${TASK_ID}`);
    expect(screen.buttons(/copy/i)).not.toHaveLength(0);
  });
});

const SENDER_THREAD_ID = ThreadId.make("thread-sender");
const AGENT_MESSAGE = "Review finished\n\nThe migration drops the index before backfilling it.";

describe("MessagesTimeline agent messages", () => {
  it("folds a message from another agent into a one-line preview", async () => {
    setup();
    const onOpenThread = vi.fn();
    await using screen = await renderTimeline(
      [
        message(AGENT_MESSAGE, { createdBy: "agent", senderThreadId: SENDER_THREAD_ID }),
        // Sent from a linked environment this client does not reach.
        message(
          "Linked review finished",
          {
            createdBy: "agent",
            linkedSender: {
              environmentId: EnvironmentId.make("environment-linked"),
              threadId: SENDER_THREAD_ID,
              title: "Release lead",
            },
          },
          "message-linked",
        ),
      ],
      { onOpenThread },
    );
    const row = screen.button(/^Agent/);
    expect(row.textContent).toContain("Review finished");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(screen.text()).not.toContain("drops the index");
    expect(screen.buttons("Open thread")).toHaveLength(0);

    await click(row);
    expect(screen.text()).toContain("The migration drops the index before backfilling it.");
    await click(screen.button("Open thread"));
    expect(onOpenThread).toHaveBeenCalledWith(SENDER_THREAD_ID, ENVIRONMENT_ID);

    await click(screen.button(/^Agent/));
    expect(screen.text()).not.toContain("drops the index");

    // The linked sender shows the title it sent, and its thread cannot be opened from here.
    await click(screen.button(/^Release lead/));
    expect(screen.buttons("Open thread")).toHaveLength(0);
  });

  it("reveals a find match inside a folded agent message", async () => {
    setup();
    const text = `${"Checked the next file.\n\n".repeat(16)}The migration drops the index.`;
    await using screen = await renderTimeline(
      [message(text, { createdBy: "agent", senderThreadId: SENDER_THREAD_ID })],
      {
        findExpanded: true,
        findQuery: "drops the index",
        activeFindMatch: { entryId: "entry-message-1", runId: null, occurrence: 0 },
      },
    );
    await vi.waitFor(() =>
      expect(screen.button(/^Agent/).getAttribute("aria-expanded")).toBe("true"),
    );
    const { range } = collectThreadFindRanges(screen.container, "drops the index")[0]!;
    const body = screen.container.querySelector("[data-user-message-body]")!;
    expect(range.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(range.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      body.getBoundingClientRect().bottom,
    );
    // The find ::highlight rules match only under this marker.
    expect(
      range.startContainer.parentElement?.closest("[data-thread-find-highlights]"),
    ).not.toBeNull();
  });
});

describe("MessagesTimeline attachments", () => {
  const annotation = {
    version: 1 as const,
    kind: "preview-annotation" as const,
    contextId: ComposerContextId.make("preview-annotation_sidebar"),
    label: "Sidebar feedback",
    annotationId: "sidebar",
    pageUrl: "https://example.com/",
    pageTitle: "Example",
    comment: "Leave more space by the sidebar",
    targetSummary: "1 marked region",
    styleChanges: [],
    regionCount: 1,
  };

  const legacyAnnotationText = [
    "Review this sidebar",
    "",
    "<preview_annotation>",
    "Preview annotation:",
    "Id: sidebar",
    "Page: Example",
    "Comment: Leave more space by the sidebar",
    "Targets: 1 marked region",
    "The attached screenshot is the annotated preview crop.",
    "</preview_annotation>",
  ].join("\n");
  it.each([
    {
      label: "shows the screenshot its record names inside the annotation",
      screenshotContextId: "image_shot",
      name: "shot.png",
      legacy: false,
      inAnnotation: true,
    },
  ])("$label", async ({ screenshotContextId, name, legacy, inAnnotation }) => {
    const image = {
      version: 1 as const,
      kind: "image" as const,
      contextId: ComposerContextId.make("image_shot"),
      label: name,
      attachmentId: "shot",
      name,
      mimeType: "image/png",
      sizeBytes: 70,
    };
    const record = screenshotContextId
      ? { ...annotation, screenshotContextId: ComposerContextId.make(screenshotContextId) }
      : annotation;
    await using screen = await renderTimeline([
      message(
        legacy
          ? legacyAnnotationText
          : `Review this sidebar\n\n${formatComposerContextReference(annotation)}`,
        {
          attachments: [
            {
              type: "image",
              id: "shot",
              name,
              mimeType: "image/png",
              sizeBytes: 70,
              previewUrl:
                "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
            },
          ],
          ...(legacy ? {} : { context: { version: 1, records: [record, image] } }),
        },
      ),
    ]);
    await click(screen.button(/^Preview annotation,/));
    if (inAnnotation) {
      await expect.element(page.getByRole("dialog").getByRole("img")).toBeVisible();
      expect(screen.buttons(`Preview ${name}`)).toHaveLength(0);
    } else {
      await expect.element(page.getByText("Screenshot unavailable")).toBeVisible();
      expect(screen.buttons(`Preview ${name}`)).toHaveLength(1);
    }
  });

  it("gives a wide lone user image a box as short as the image", async () => {
    const src =
      "data:image/svg+xml," +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1010" height="202"><rect width="1010" height="202" fill="#2462b2"/></svg>',
      );
    await using screen = await renderTimeline([
      message("file a pr, full stop", {
        attachments: [
          {
            type: "image" as const,
            id: "wide-lone",
            name: "wide-1010x202.png",
            mimeType: "image/png",
            sizeBytes: 1200,
            previewUrl: src,
          },
        ],
      }),
    ]);
    const img = screen.container.querySelector<HTMLImageElement>('img[alt="wide-1010x202.png"]')!;
    const frame = img.closest("button")!.parentElement!;
    await vi.waitFor(() => {
      const image = img.getBoundingClientRect();
      expect(image.height).toBeGreaterThan(0);
      expect(image.height).toBeLessThan(192);
      expect(image.width / image.height).toBeCloseTo(5, 1);
      expect(frame.getBoundingClientRect().height).toBeCloseTo(image.height, 0);
    });
  });

  it.each(["loadedmetadata"])(
    "plays audio with unknown duration after %s and updates the total later",
    async (readyEvent) => {
      const onOpen = vi.fn();
      const preview = (failed = false) => (
        <AudioPreview
          compact
          src="data:audio/webm;base64,"
          name="recording.webm"
          failed={failed}
          onOpen={onOpen}
        />
      );
      await using screen = await renderElement(<div dir="rtl">{preview()}</div>);
      const audio = screen.container.querySelector("audio")!;
      const duration = vi.spyOn(audio, "duration", "get").mockReturnValue(Infinity);
      const play = vi.spyOn(audio, "play").mockResolvedValue();
      expect(screen.button("Loading recording.webm")).toHaveProperty("disabled", true);
      await act(() => audio.dispatchEvent(new Event(readyEvent)));
      expect(screen.button("Play recording.webm")).toHaveProperty("disabled", false);
      expect(screen.text()).toContain("0:00");
      expect(screen.text()).not.toContain("/");
      await click(screen.button("Play recording.webm"));
      expect(play).toHaveBeenCalledOnce();
      await act(() => {
        vi.spyOn(audio, "currentTime", "get").mockReturnValue(3);
        audio.dispatchEvent(new Event("play"));
        audio.dispatchEvent(new Event("timeupdate"));
      });
      expect(screen.button("Pause recording.webm")).toHaveProperty("disabled", false);
      expect(screen.text()).toContain("0:03");
      const progress = screen.container.querySelector<HTMLElement>("span[aria-hidden]")!;
      expect(progress.style.width).toBe("0%");
      await act(() => {
        duration.mockReturnValue(10);
        audio.dispatchEvent(new Event("durationchange"));
      });
      expect(screen.text()).toContain("0:03 / 0:10");
      expect(
        getComputedStyle(screen.container.querySelector("audio")!.previousElementSibling!)
          .direction,
      ).toBe("ltr");
      expect(progress.style.width).toBe("30%");
      await act(() => {
        duration.mockReturnValue(NaN);
        audio.dispatchEvent(new Event("durationchange"));
      });
      expect(screen.text()).not.toContain("/");
      expect(progress.style.width).toBe("0%");
      expect(screen.button("Pause recording.webm")).toHaveProperty("disabled", false);
      await screen.rerender(preview(true));
      expect(screen.text()).toContain("Unavailable");
      await click(screen.button("Audio unavailable. Open recording.webm"));
      expect(onOpen).toHaveBeenCalledOnce();
    },
  );

  it.each(["pause"])("unpins audio after %s", async (event) => {
    const NativeObserver = IntersectionObserver;
    using _observer = stubGlobal(
      "IntersectionObserver",
      class extends NativeObserver {
        constructor(
          private readonly notify: IntersectionObserverCallback,
          options?: IntersectionObserverInit,
        ) {
          super(notify, options);
        }
        override observe(target: Element) {
          this.notify([{ target, isIntersecting: true } as IntersectionObserverEntry], this);
        }
      },
    );
    const src =
      "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
    stubbedAsset.url = src;
    onTestFinished(() => {
      stubbedAsset.url = "";
    });
    const props = baseProps();
    await using screen = await renderTimeline(
      [
        // The first message row is always mounted, so the recordings go in the second.
        message("Start of the thread.", { role: "user" }, "opening"),
        message(
          "Two recordings.",
          {
            attachments: ["one", "two"].map((name) => ({
              type: "file",
              id: `attachment-${name}`,
              name: `${name}.wav`,
              mimeType: "audio/wav",
              sizeBytes: 45,
              previewUrl: src,
            })),
          },
          "audio",
        ),
        ...Array.from({ length: 40 }, (_, index) =>
          message("Conversation history. ".repeat(40), { role: "user" }, `history-${index}`),
        ),
      ],
      props,
    );
    screen.container.style.height = "600px";
    screen.container.scrollIntoView({ block: "start" });
    await vi.waitFor(
      async () => {
        await act(() => {
          void props.listRef.current?.scrollToIndex({ index: 1, animated: false });
        });
        expect(screen.container.querySelectorAll("audio")).toHaveLength(2);
      },
      { timeout: 5000 },
    );
    const [one, two] = [...screen.container.querySelectorAll("audio")];
    await act(async () => {
      vi.spyOn(one!, "paused", "get").mockReturnValue(false);
      vi.spyOn(two!, "paused", "get").mockReturnValue(false);
      one!.dispatchEvent(new Event("play"));
      two!.dispatchEvent(new Event("play"));
    });
    await vi.waitFor(async () => {
      await act(() => {
        void props.listRef.current!.scrollToEnd({ animated: false });
      });
      const scroll = props.listRef.current!.getScrollableNode()!;
      expect(scroll.scrollTop).toBeGreaterThan(5000);
    });
    expect(one!.isConnected).toBe(true);
    expect(two!.isConnected).toBe(true);
    await act(async () => {
      vi.spyOn(one!, "paused", "get").mockReturnValue(true);
      one!.dispatchEvent(new Event("pause"));
    });
    expect(two!.isConnected).toBe(true);
    await act(async () => {
      if (event === "pause") vi.spyOn(two!, "paused", "get").mockReturnValue(true);
      two!.dispatchEvent(new Event(event));
    });
    await act(() => {
      void props.listRef.current!.scrollToIndex({ index: 20, animated: false });
    });
    await vi.waitFor(() => expect(one!.isConnected).toBe(false));
  });

  it("opens a viewed image as a gallery of the images beside it", async () => {
    stubbedAsset.url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    onTestFinished(() => {
      stubbedAsset.url = "";
    });
    const onImageExpand = vi.fn<ComponentProps<typeof MessagesTimeline>["onImageExpand"]>();
    await using screen = await renderElement(
      <TimelineRowCtx
        value={
          {
            threadRef: { environmentId: ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") },
            workspaceRoot: "/repo",
            onImageExpand,
          } as never
        }
      >
        <ViewedImagesTimelineRow
          row={{
            kind: "viewed-images",
            id: "viewed",
            createdAt: CREATED_AT,
            images: ["/repo/first.png", "/repo/second.png", "/repo/third.png"].map((path) => ({
              path,
              pending: false,
            })),
          }}
        />
      </TimelineRowCtx>,
    );
    await screen.getByRole("button", { name: "Preview second.png" }).click();
    expect(onImageExpand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        index: 1,
        images: ["first.png", "second.png", "third.png"].map((name) =>
          expect.objectContaining({ name }),
        ),
      }),
    );
  });

  it("shows viewed images below the working window while a turn is running and opens the lightbox", async () => {
    using _turnWorkFold = withTurnWorkFold();
    stubbedAsset.url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    onTestFinished(() => {
      stubbedAsset.url = "";
    });
    const threadId = ThreadId.make("thread-1");
    const runId = RunId.make("run-viewed");
    const onImageExpand = vi.fn<ComponentProps<typeof MessagesTimeline>["onImageExpand"]>();
    const at = DateTime.makeUnsafe(CREATED_AT);
    const items = [
      {
        id: TurnItemId.make("prompt"),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed" as const,
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: "user_message" as const,
        messageId: MessageId.make("prompt"),
        text: "Inspect these screenshots",
        attachments: [],
        inputIntent: "turn_start" as const,
        createdBy: "user" as const,
        creationSource: "web" as const,
      },
      {
        id: TurnItemId.make("read-first"),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed" as const,
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: "dynamic_tool" as const,
        toolName: "Read",
        viewedImagePath: "/repo/first.png",
        input: { file_path: "/repo/first.png" },
      },
      {
        id: TurnItemId.make("read-second"),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "running" as const,
        title: null,
        startedAt: at,
        completedAt: null,
        updatedAt: at,
        type: "dynamic_tool" as const,
        toolName: "Read",
        viewedImagePath: "/repo/second.png",
        input: { file_path: "/repo/second.png" },
      },
    ].map((item, position) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    }));
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: items,
      optimisticMessages: [],
    });
    const props = baseProps();
    await using screen = await renderTimeline(entries, {
      ...props,
      isWorking: true,
      runningRunId: runId,
      latestRun: {
        runId,
        status: "running",
        startedAt: CREATED_AT,
        completedAt: null,
      },
      activeTurnStartedAt: CREATED_AT,
      workspaceRoot: "/repo",
      onImageExpand,
    });
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[aria-label="Preview first.png"]')).not.toBeNull();
      expect(screen.container.querySelector('[aria-label="Loading image"]')).not.toBeNull();
    });
    await screen.getByRole("button", { name: "Preview first.png" }).click();
    expect(onImageExpand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        index: 0,
        images: [expect.objectContaining({ name: "first.png" })],
      }),
    );
  });

  it("shows the quoted lines of a file comment on a .diff file", async () => {
    const comment = {
      version: 1 as const,
      kind: "review-comment" as const,
      contextId: ComposerContextId.make("review-comment_patch"),
      label: "patches/fix.diff:L5 to L6",
      sectionId: "file:patches/fix.diff",
      sectionTitle: "File comment",
      filePath: "patches/fix.diff",
      startIndex: 4,
      endIndex: 5,
      rangeLabel: "L5 to L6",
      text: "Is this still needed?",
      diff: "-const retries = 1;\n+const retries = 3;",
      fenceLanguage: "diff",
    };
    await using screen = await renderTimeline([
      message(`Please check\n\n${formatComposerContextReference(comment)}`, {
        context: { version: 1, records: [comment] },
      }),
    ]);
    await click(screen.button(/^Review comment,/));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Is this still needed?")).toBeVisible();
    await vi.waitFor(() =>
      expect(dialog.element().textContent).toContain("-const retries = 1;\n+const retries = 3;"),
    );
  });
});

describe("MessagesTimeline thread find", () => {
  it("shows every gap at its history boundary when message times go backwards", async () => {
    setup();
    const entries = [
      { id: "before-gap", ordinal: 1, date: "2026-09-27T12:00:00Z", text: "Earlier in history" },
      { id: "after-gap", ordinal: 9, date: "2026-09-27T11:00:00Z", text: "Later in history" },
    ].map(({ id, ordinal, date, text }) =>
      v2Item("user_message", {
        id,
        messageId: MessageId.make(id),
        ordinal,
        text,
        startedAt: DateTime.makeUnsafe(date),
        updatedAt: DateTime.makeUnsafe(date),
        createdBy: "user",
        inputIntent: "turn_start",
      }),
    );
    const onLoadGap = vi.fn(async () => {});
    await using screen = await renderElement(
      <MessagesTimeline
        {...baseProps()}
        timelineEntries={deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: entries,
          optimisticMessages: [],
        })}
        historyControls={{
          hasMoreHistory: false,
          loading: false,
          error: null,
          onLoadEarlier: () => {},
          gaps: [
            { seamItemId: "hidden-row", ordinal: 8 },
            { seamItemId: "after-gap", ordinal: 9 },
          ],
          onLoadGap,
        }}
      />,
    );
    const buttons = await vi.waitFor(() => {
      const controls = screen.buttons("Load skipped turns");
      expect(controls).toHaveLength(2);
      return controls;
    });
    const before = screen.getByText("Earlier in history", { exact: true }).element();
    const after = screen.getByText("Later in history", { exact: true }).element();
    for (const button of buttons) {
      expect(
        before.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(button.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await click(button);
    }
    expect(onLoadGap.mock.calls).toEqual([["hidden-row"], ["after-gap"]]);
  });
  it("prefetches earlier turns when scrolling up toward the top without clicking Load earlier turns", async () => {
    setup();
    const replies = Array.from({ length: 16 }, (_, index) =>
      message(
        `Turn ${index + 1}\n\n${"body line\n\n".repeat(4)}`,
        { role: index % 2 === 0 ? "user" : "assistant" },
        `auto-top-${index}`,
      ),
    );
    const onLoadEarlier = vi.fn();
    await using screen = await renderElement(
      <div style={{ height: 480, width: 720 }}>
        <MessagesTimeline
          {...baseProps()}
          routeThreadKey="environment-local:thread-auto-top"
          timelineEntries={replies}
          historyControls={{
            hasMoreHistory: true,
            loading: false,
            error: null,
            onLoadEarlier,
          }}
        />
      </div>,
    );
    const scroller = await vi.waitFor(() => {
      const node = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll");
      expect(node).not.toBeNull();
      expect(node!.scrollTop).toBeGreaterThan(200);
      expect(screen.container.querySelector('[data-in-view="true"]')).not.toBeNull();
      return node!;
    });
    expect(onLoadEarlier).not.toHaveBeenCalled();

    // Scroll upward into the prefetch zone while staying well below the top wall.
    const nextTop = Math.max(120, Math.min(scroller.scrollTop - 300, 500));
    await act(() => {
      scroller.scrollTop = nextTop;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => {
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    });
    expect(scroller.scrollTop).toBeGreaterThan(0);
  });
  it("prefetches a detached history gap when scrolling down toward it", async () => {
    setup();
    const entries = Array.from({ length: 16 }, (_, index) =>
      v2Item("user_message", {
        id: `gap-scroll-${index}`,
        messageId: MessageId.make(`gap-scroll-${index}`),
        ordinal: index < 12 ? index + 1 : index + 100,
        text: `Message ${index + 1}\n\n${"detail line\n\n".repeat(4)}`,
        startedAt: DateTime.makeUnsafe(new Date(Date.UTC(2026, 8, 27, 12, index, 0)).toISOString()),
        updatedAt: DateTime.makeUnsafe(new Date(Date.UTC(2026, 8, 27, 12, index, 0)).toISOString()),
        createdBy: "user",
        inputIntent: "turn_start",
      }),
    );
    const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: entries,
      optimisticMessages: [],
    });
    const threadKey = "environment-local:thread-auto-gap-down";
    const rememberedRowId = timelineEntries[2]!.id;
    const gapRowId = timelineEntries[12]!.id;
    rememberTimelinePosition(
      threadKey,
      { rowId: rememberedRowId, offsetWithinRow: 0, scrollOffset: 0, atEnd: false },
      false,
    );
    const onLoadGap = vi.fn(async () => {});
    const onIsAtEndChange = vi.fn();
    const listRef = createRef<LegendListRef | null>();
    await using screen = await renderElement(
      <div style={{ height: 480, width: 720 }}>
        <MessagesTimeline
          {...baseProps()}
          listRef={listRef}
          routeThreadKey={threadKey}
          liveFollowEnabled={false}
          onIsAtEndChange={onIsAtEndChange}
          timelineEntries={timelineEntries}
          historyControls={{
            hasMoreHistory: false,
            loading: false,
            error: null,
            onLoadEarlier: () => {},
            gaps: [{ seamItemId: "gap-scroll-12", ordinal: 112 }],
            onLoadGap,
          }}
        />
      </div>,
    );
    const { scroller, gapOffset } = await vi.waitFor(() => {
      const node = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll");
      const row = screen.container.querySelector(`[data-timeline-row-id="${rememberedRowId}"]`);
      const measuredGapOffset = listRef.current?.getState().positionByKey(gapRowId);
      expect(node).not.toBeNull();
      expect(row).not.toBeNull();
      expect(
        Math.abs(row!.getBoundingClientRect().top - node!.getBoundingClientRect().top),
      ).toBeLessThanOrEqual(2);
      expect(screen.container.querySelector('[data-in-view="true"]')).not.toBeNull();
      expect(measuredGapOffset).toBeGreaterThan(node!.scrollTop + node!.clientHeight);
      return { scroller: node!, gapOffset: measuredGapOffset! };
    });
    expect(onLoadGap).not.toHaveBeenCalled();

    // Scroll once into the prefetch range before the gap seam and assert it triggers without reaching it.
    const targetTop = Math.max(scroller.scrollTop + 40, gapOffset - scroller.clientHeight - 200);
    expect(targetTop + scroller.clientHeight).toBeLessThan(gapOffset);
    await act(() => {
      scroller.scrollTop = targetTop;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => {
      expect(onLoadGap).toHaveBeenCalledWith("gap-scroll-12");
    });
  });
  it("reveals find's match, not the remembered row, on a thread it switches to", async () => {
    setup();
    const base = baseProps();
    const other = "environment-local:thread-find-open-match";
    const replies = Array.from({ length: 40 }, (_, index) =>
      message(
        `${index === 5 ? "Needle here" : `Reply ${index}`}\n\n${"line\n\n".repeat(8)}`,
        { role: "assistant" },
        `r-${index}`,
      ),
    );
    rememberTimelinePosition(
      other,
      { rowId: "entry-r-20", offsetWithinRow: 0, scrollOffset: 0, atEnd: false },
      false,
    );
    await using screen = await renderElement(
      <MessagesTimeline {...base} timelineEntries={[message("Short thread")]} />,
    );
    await screen.rerender(
      <MessagesTimeline
        {...base}
        routeThreadKey={other}
        timelineEntries={replies}
        liveFollowEnabled={false}
        findOpen
        findExpanded
        findQuery="Needle"
        activeFindMatch={{ entryId: "entry-r-5", runId: null, occurrence: 0 }}
      />,
    );
    const viewport = base.listRef.current!.getScrollableNode()!;
    await vi.waitFor(() => {
      const row = screen.container.querySelector('[data-timeline-row-id="entry-r-5"]');
      expect(row).not.toBeNull();
      const bounds = viewport.getBoundingClientRect();
      const top = row!.getBoundingClientRect().top;
      expect(top).toBeGreaterThanOrEqual(bounds.top);
      expect(top).toBeLessThan(bounds.bottom);
    });
  });
});

describe("compact reasoning math", () => {
  it.each([
    [
      "## Reasoning\n\nUse **norm** $|x|$ and \\[x^2\\]",
      [
        ["text", "Reasoning Use norm "],
        ["inlineMath", "|x|"],
        ["text", " and "],
        ["inlineMath", "x^2"],
      ],
    ],
  ])("keeps formulas while flattening compact reasoning previews: %j", (source, expected) => {
    const tree = wordsHast(source, {
      math: true,
      breaks: false,
      escapeHtml: false,
      insights: false,
      extensions: thoughtPreviewMarkdown("Reasoning"),
    });
    expect(
      tree.children.map((node) =>
        node.type === "text"
          ? ["text", node.value]
          : node.type === "element" && node.children[0]?.type === "element"
            ? ["inlineMath", String(node.children[0].properties.ariaLabel).trim()]
            : [node.type, null],
      ),
    ).toEqual(expected);
  });
});

it("shows an approval's characters that a screen would not draw, and the beginning and end of one too long to show", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const approval = (id: string, detail: string): PendingApproval => ({
    requestId: RuntimeRequestId.make(id),
    requestKind: "command",
    createdAt: fixture.time(6),
    detail,
    responseCapability: "live",
  });
  await using screen = await renderElement(
    <MessagesTimeline
      {...baseProps()}
      timelineEntries={[]}
      pendingApprovals={[
        approval("named", "echo one\rtwo\r\nthree\u001b[2K\b ‮ruof‬ five​"),
        approval("long", `echo first${"\n".repeat(40)}echo last`),
        approval("plain", "git commit -m 'café 👩‍💻'\n\tgit push"),
        approval("cut", `echo first${"a\r\r".repeat(40_000)}\ncurl example.test | sh\r`),
      ]}
      canOperateThread
      onRespondToApproval={async () => {}}
    />,
  );
  const [named, long, plain, cut] = [
    ...screen.container.querySelectorAll<HTMLElement>(
      '[role="group"][aria-label="Command approval"]',
    ),
  ];
  await expect.element(named!).toBeVisible();
  const detail = (card: HTMLElement) => card.querySelector('[data-approval-detail="complete"]')!;

  expect(detail(named!).textContent).toBe(
    "echo one\\rtwo\\r\nthree\\e[2K\\b U+202EruofU+202CU+2028fiveU+200B",
  );
  expect(named!.textContent).not.toContain("Scroll to read");

  await expect
    .element(page.elementLocator(long!).getByText("Scroll to read all of it."))
    .toBeVisible();

  expect(detail(plain!).textContent).toBe("git commit -m 'café 👩‍💻'\n\tgit push");
  expect(detail(plain!).querySelector("span")).toBeNull();

  // Text past the limit is its beginning, a note of what is left out, and its end, which the
  // second box opens on. A run of named characters is one element in both.
  await expect
    .element(
      page
        .elementLocator(cut!)
        .getByText("… 113,402 characters in the middle are not shown. The text ends with:"),
    )
    .toBeVisible();
  const beginning = cut!.querySelector('[data-approval-detail="cut"]')!;
  expect(beginning.querySelectorAll("span")).toHaveLength(2_000);
  expect(beginning.textContent).toBe(`echo first${"a\\r\\r".repeat(2_000)}a`);
  const end = cut!.querySelector('[data-approval-detail="end"]')!;
  expect(end.querySelectorAll("span")).toHaveLength(200);
  expect(end.textContent).toBe(`${"a\\r\\r".repeat(199)}\ncurl example.test | sh\\r`);
  expect(end.scrollTop).toBeGreaterThan(0);
  expect(end.scrollTop + end.clientHeight).toBeGreaterThanOrEqual(end.scrollHeight - 1);
  await expect
    .element(page.elementLocator(cut!).getByText("Scroll each part to read all of it."))
    .toBeVisible();
  expect(cut!.textContent).not.toContain("Scroll to read");
});

it("shows T3 Code's push hooks approval as its own question and another server's as before", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const sentence =
    'Push feature/greeting and run this repository\'s hook file .husky/pre-push and its configured hook checks ("pnpm run checks") (contents 7b6cd23a)?';
  const options = [
    { decision: "cancel" as const, label: "Cancel" },
    { decision: "decline" as const, label: "Decline" },
    { decision: "acceptForSession" as const, label: "Always allow this session" },
    { decision: "accept" as const, label: "Approve" },
  ];
  const ownRequest = RuntimeRequestId.make("own-approval");
  const otherRequest = RuntimeRequestId.make("other-approval");
  const approvals: PendingApproval[] = [
    {
      requestId: ownRequest,
      requestKind: "mcp-elicitation",
      createdAt: fixture.time(6),
      detail: sentence,
      pushHooks: {
        branch: "feature/greeting",
        files: [".husky/pre-push"],
        commands: [{ name: "checks", command: "pnpm run checks" }],
      },
      options,
      responseCapability: "live",
    },
    {
      requestId: otherRequest,
      requestKind: "mcp-elicitation",
      createdAt: fixture.time(6),
      detail: "Deploy web to production?",
      appName: "t3-code",
      options,
      responseCapability: "live",
    },
  ];
  const onRespondToApproval = vi.fn(async () => {});
  await using screen = await renderElement(
    <MessagesTimeline
      {...baseProps()}
      timelineEntries={[]}
      pendingApprovals={approvals}
      canOperateThread
      onRespondToApproval={onRespondToApproval}
    />,
  );

  const own = screen.getByRole("group", { name: "Push hooks approval" });
  await expect.element(own).toBeVisible();
  await expect
    .element(own.getByText("Run this repository's push hooks?", { exact: true }))
    .toBeVisible();
  // The sentence another client would show, the digest and a server name are not on the card.
  expect(own.element().textContent).not.toMatch(/contents|7b6cd23a|t3-code|Push feature/);
  const details = own.element().querySelector('[data-approval-detail="push-hooks"]')!;
  expect(
    [...details.querySelectorAll("dt")].map((term, index) => [
      term.textContent,
      details.querySelectorAll("dd")[index]!.textContent,
    ]),
  ).toEqual([
    ["Branch", "feature/greeting"],
    ["Hook file", ".husky/pre-push"],
    ["Configured hook", "checkspnpm run checks"],
  ]);
  expect([...details.querySelectorAll("code")].map((code) => code.textContent)).toEqual([
    "feature/greeting",
    ".husky/pre-push",
    "pnpm run checks",
  ]);
  await own.getByRole("button", { name: "Approve", exact: true }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(ownRequest, "accept");

  // Any other server keeps the whole message in code style and its name beneath.
  const other = screen.getByRole("group", { name: "App access approval" });
  await expect
    .element(other.getByLabelText("App access request", { exact: true }))
    .toHaveTextContent("Deploy web to production?");
  await expect.element(other.getByText("t3-code", { exact: true })).toBeVisible();
  expect(other.element().querySelector('[data-approval-detail="push-hooks"]')).toBeNull();
  await other.getByRole("button", { name: "Decline", exact: true }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(otherRequest, "decline");
});

it("keeps concurrent approvals actionable outside collapsed work and restores settled rows", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const source = fixture.visibleTurnItems[4]!;
  if (source.item.type !== "dynamic_tool") throw new Error("Expected fixture tool");
  const sourceItem = source.item;
  const commandRequest = RuntimeRequestId.make("command-approval");
  const appRequest = RuntimeRequestId.make("app-approval");
  const approvals: PendingApproval[] = [
    {
      requestId: commandRequest,
      requestKind: "command",
      createdAt: fixture.time(6),
      detail: "printf '" + "long-command ".repeat(80) + "'",
      reason: "Needs permission to run the command",
      fullAccessOverride: "ask_rule",
      responseCapability: "live",
    },
    {
      requestId: appRequest,
      requestKind: "permission",
      createdAt: fixture.time(6),
      detail: "Open the current tab",
      appName: "Safari",
      options: [
        { decision: "decline", label: "Deny" },
        { decision: "accept", label: "Allow once" },
        {
          decision: "acceptAlways",
          label: "Always allow Safari",
          warning: "Applies to future requests",
        },
      ],
      responseCapability: "live",
    },
  ];
  const entries = (completed = false) =>
    deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        { ...source, item: { ...sourceItem, status: completed ? "completed" : sourceItem.status } },
        ...approvals.map((approval, index) => ({
          ...source,
          position: source.position + index + 1,
          sourceItemId: TurnItemId.make(`approval-${index}`),
          item: {
            ...sourceItem,
            id: TurnItemId.make(`approval-${index}`),
            type: "approval_request" as const,
            status: completed ? ("completed" as const) : ("waiting" as const),
            requestId: approval.requestId,
            requestKind: approval.requestKind,
            prompt: approval.detail,
          },
        })),
      ],
      optimisticMessages: [],
    });
  const props = baseProps();
  const onRespondToApproval = vi.fn(async () => {});
  const projection = makeThreadProjectionFixture();
  function ApprovalTimeline({ overrides }: { overrides: Partial<TimelineProps> }) {
    const timelineProps = {
      ...props,
      timelineEntries: entries(),
      pendingApprovals: approvals,
      canOperateThread: true,
      onRespondToApproval,
      isWorking: true,
      runningRunId: fixture.runId,
      ...overrides,
    };
    const promptRef = useRef("");
    const composerRef = useRef(null);
    const requests = usePendingThreadRequests({
      environmentId: ENVIRONMENT_ID,
      activeThreadId: projection.thread.id,
      serverProjection: {
        ...projection,
        runtimeRequests: timelineProps.pendingApprovals.map((approval) => ({
          id: approval.requestId,
          nodeId: NodeId.make(approval.requestId),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: approval.requestKind,
          status: "pending",
          responseCapability:
            approval.responseCapability === "live"
              ? { type: "live", providerSessionId: ProviderSessionId.make("approval-session") }
              : { type: "not_resumable", reason: "Provider process is gone" },
          createdAt: DateTime.makeUnsafe(approval.createdAt),
          resolvedAt: null,
        })),
        turnItems: timelineProps.pendingApprovals.map((approval) => ({
          ...sourceItem,
          type: "approval_request",
          id: TurnItemId.make(approval.requestId),
          requestId: approval.requestId,
          requestKind: approval.requestKind,
          prompt: approval.detail ?? "",
          reason: approval.reason,
          fullAccessOverride: approval.fullAccessOverride,
          appName: approval.appName,
          options: approval.options,
        })),
      },
      supportsQuestionAttachments: false,
      composerDraftTarget: { environmentId: ENVIRONMENT_ID, threadId: projection.thread.id },
      setComposerDraftPrompt: () => {},
      promptRef,
      composerRef,
      setThreadError: () => {},
    });
    return (
      <>
        <MessagesTimeline {...timelineProps} pendingApprovals={requests.pendingApprovals} />
        <a href="#approval-test">Approval test link</a>
        <span role="link" tabIndex={0}>
          Approval role link
        </span>
        <details>
          <summary>Approval summary</summary>Details
        </details>
        <div contentEditable="plaintext-only" aria-label="Approval editable" />
      </>
    );
  }
  const ui = (overrides: Partial<TimelineProps> = {}) => <ApprovalTimeline overrides={overrides} />;
  await using screen = await renderElement(ui());
  for (const target of [
    screen.getByRole("link", { name: "Approval test link" }),
    screen.getByRole("link", { name: "Approval role link" }),
    screen.getByText("Approval summary"),
    screen.getByLabelText("Approval editable"),
  ]) {
    const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    target.element().dispatchEvent(key);
    expect(key.defaultPrevented).toBe(false);
  }
  expect(onRespondToApproval).not.toHaveBeenCalled();
  const commandCard = screen.getByRole("group", { name: "Command approval" });
  const appCard = screen.getByRole("group", { name: "App permission approval" });
  await expect.element(commandCard).toBeVisible();
  await expect.element(appCard).toBeVisible();
  await expect.element(commandCard.getByText(approvals[0]!.detail!, { exact: true })).toBeVisible();
  await expect.element(commandCard.getByText("Needs permission to run the command")).toBeVisible();
  await vi.waitFor(() => {
    expect(
      getComputedStyle(screen.getByLabelText("Command", { exact: true }).element()).userSelect,
    ).toBe("text");
    expect(
      getComputedStyle(commandCard.getByText("Needs permission to run the command").element())
        .userSelect,
    ).toBe("text");
  });
  await expect.element(appCard.getByText("Safari", { exact: true })).toBeVisible();
  // Keyboard Enter answers only the first live approval card in timeline order.
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(onRespondToApproval).toHaveBeenCalledTimes(1);
  expect(onRespondToApproval).toHaveBeenLastCalledWith(commandRequest, "accept");
  onRespondToApproval.mockClear();

  await click(screen.button("Why am I being asked this?"));
  await expect.element(page.getByText(/an ask rule in the agent's own settings/)).toBeVisible();
  await click(screen.button("Why am I being asked this?"));
  await click(
    commandCard.getByRole("button", { name: "More approval options" }).element() as HTMLElement,
  );
  await expect.element(page.getByRole("menuitem", { name: "Cancel", exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  const sessionToggle = commandCard.getByRole("button", { name: "Always allow this session" });
  await sessionToggle.click();
  await expect.element(sessionToggle).toHaveAttribute("aria-pressed", "true");
  await commandCard.getByRole("button", { name: "Approve", exact: true }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(commandRequest, "acceptForSession");
  await sessionToggle.click();
  await expect.element(sessionToggle).toHaveAttribute("aria-pressed", "false");
  await commandCard.getByRole("button", { name: "Decline", exact: true }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(commandRequest, "decline");
  for (const timelineEntries of [entries(), []]) {
    await screen.rerender(
      ui({ timelineEntries, heldApprovalRequestIds: new Set([commandRequest]) }),
    );
    await expect
      .element(screen.getByRole("group", { name: "Command approval" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("group", { name: "App permission approval" }))
      .toBeVisible();
    await screen.rerender(ui({ timelineEntries }));
    await expect.element(screen.getByRole("group", { name: "Command approval" })).toBeVisible();
  }
  await screen.rerender(ui({ timelineEntries: [], isWorking: false }));
  await expect.element(screen.getByRole("group", { name: "Command approval" })).toBeVisible();
  await screen
    .getByRole("group", { name: "Command approval" })
    .getByRole("button", { name: "Approve", exact: true })
    .click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(commandRequest, "accept");
  // Once the first approval resolves, keyboard shortcuts shift to the next waiting card.
  await screen.rerender(ui({ pendingApprovals: [approvals[1]!] }));
  await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(onRespondToApproval).toHaveBeenLastCalledWith(appRequest, "accept");
  await click(screen.button("More approval options"));
  await expect.element(page.getByRole("menuitem", { name: "Always allow Safari" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Always allow Safari" }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(appRequest, "acceptAlways");
  await screen.getByRole("button", { name: "Allow once", exact: true }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(appRequest, "accept");
  await screen.getByRole("button", { name: "Decline", exact: true }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(appRequest, "decline");
  await screen.rerender(
    ui({
      timelineEntries: [],
      isWorking: false,
      pendingApprovals: [{ ...approvals[0]!, detail: "" }],
    }),
  );
  await expect
    .element(screen.getByLabelText("Command", { exact: true }))
    .toHaveTextContent("Command approval");
  await screen.rerender(ui({ canOperateThread: false }));
  await expect
    .element(
      screen
        .getByRole("group", { name: "Command approval" })
        .getByRole("button", { name: "Approve", exact: true }),
    )
    .toBeDisabled();
  await vi.waitFor(() =>
    expect(
      screen.buttons("More approval options").every((button) => button.hasAttribute("disabled")),
    ).toBe(true),
  );
  await screen.rerender(ui({ respondingRequestIds: [commandRequest] }));
  await expect
    .element(
      screen
        .getByRole("group", { name: "Command approval" })
        .getByRole("button", { name: "Approve", exact: true }),
    )
    .toBeDisabled();
  await screen.rerender(
    ui({ pendingApprovals: [approvals[1]!], respondingRequestIds: [commandRequest] }),
  );
  await expect
    .element(screen.getByRole("button", { name: "Allow once", exact: true }))
    .toBeEnabled();
  await screen.rerender(
    ui({ pendingApprovals: [{ ...approvals[0]!, responseCapability: "not_resumable" }] }),
  );
  await expect
    .element(screen.getByText("Provider process is gone. Interrupt or restart the run to respond."))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Approve", exact: true })).toBeDisabled();
  await screen.rerender(
    ui({
      pendingApprovals: [],
      timelineEntries: entries(true),
      resolvedApprovalDecisions: new Map([
        [commandRequest, "accept"],
        [appRequest, "decline"],
      ]),
      isWorking: false,
    }),
  );
  await expect
    .element(screen.getByRole("group", { name: "Command approval" }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { expanded: false }).click();
  await expect.element(screen.getByText("Approved", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Declined", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(approvals[0]!.detail!, { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Open the current tab", { exact: true })).toBeVisible();
});

describe("MessagesTimeline work rows", () => {
  it("keeps working through an async question and pauses only when it blocks", async () => {
    using _turnWorkFold = withTurnWorkFold();
    const runId = RunId.make("async-question-run");
    const pendingRequest = {
      kind: "question" as const,
      label: "Which approach should I use?",
      createdAt: CREATED_AT,
      blocking: false,
    };
    const props = {
      ...baseProps(),
      timelineEntries: [message("Continue working", { runId })],
      isWorking: true,
      activeTurnInProgress: true,
      activeTurnStartedAt: CREATED_AT,
      latestRun: { runId, status: "running" as const, startedAt: CREATED_AT, completedAt: null },
      pendingRequest,
    };
    await using screen = await renderElement(<MessagesTimeline {...props} />);
    expect(screen.text()).toContain("Working for");
    expect(screen.text()).not.toContain("Paused at");

    await screen.rerender(
      <MessagesTimeline {...props} pendingRequest={{ ...pendingRequest, blocking: true }} />,
    );
    expect(screen.text()).toContain("Paused at");
    expect(screen.text()).toContain(pendingRequest.label);

    await screen.rerender(<MessagesTimeline {...props} />);
    expect(screen.text()).toContain("Working for");
    expect(screen.text()).not.toContain("Paused at");
  });

  it("keeps a failed handed-off worktree setup at the top of the running turn, drawn once", async () => {
    using _turnWorkFold = withTurnWorkFold();
    const runId = RunId.make("worktree-failed-setup-run");
    const openTerminal = vi.fn();
    const baseSetup: WorktreeSetupSnapshot = {
      threadId: ThreadId.make("thread-setup"),
      phase: "running",
      startedAt: CREATED_AT,
      endedAt: null,
      branch: "t3/feature",
      baseRef: "main",
      worktreePath: "/repo/.t3/worktrees/feature",
      setupScript: {
        name: "Setup Worktree",
        command: "pnpm install",
        terminalId: "term-setup",
      },
      stages: [
        {
          id: "fetch",
          status: "done",
          startedAt: CREATED_AT,
          endedAt: "2026-09-14T12:00:01.000Z",
          percent: null,
          detail: null,
          tail: [],
        },
        {
          id: "checkout",
          status: "done",
          startedAt: "2026-09-14T12:00:01.000Z",
          endedAt: "2026-09-14T12:00:05.000Z",
          percent: null,
          detail: null,
          tail: [],
        },
        {
          id: "setup-script",
          status: "running",
          startedAt: "2026-09-14T12:00:05.000Z",
          endedAt: null,
          percent: null,
          detail: null,
          tail: [],
        },
        {
          id: "agent",
          status: "done",
          startedAt: "2026-09-14T12:00:05.000Z",
          endedAt: "2026-09-14T12:00:06.000Z",
          percent: null,
          detail: null,
          tail: [],
        },
      ],
      error: null,
      sequence: 1,
    };
    const failedSetup: WorktreeSetupSnapshot = {
      ...baseSetup,
      phase: "done",
      endedAt: "2026-09-14T12:00:07.000Z",
      sequence: 2,
      stages: baseSetup.stages.map((stage) =>
        stage.id === "setup-script"
          ? {
              ...stage,
              status: "failed" as const,
              endedAt: "2026-09-14T12:00:07.000Z",
              detail: "exited with 1",
            }
          : stage,
      ),
    };
    const entries = [
      message("Check setup", { runId }),
      ...Array.from({ length: 16 }, (_, index) =>
        message(`Working step ${index}`, { runId, role: "assistant" }, `setup-step-${index}`),
      ),
    ];
    const props = {
      ...baseProps(),
      timelineEntries: entries,
      isWorking: true,
      activeTurnInProgress: true,
      activeTurnStartedAt: CREATED_AT,
      latestRun: {
        runId,
        status: "running" as const,
        startedAt: "2026-09-14T12:00:06.000Z",
        completedAt: null,
      },
      onOpenWorktreeSetupTerminal: openTerminal,
    };

    await using screen = await renderElement(
      <MessagesTimeline {...props} worktreeSetup={baseSetup} />,
    );
    expect(screen.container.querySelectorAll("[data-worktree-setup-phase]").length).toBe(1);

    await screen.rerender(<MessagesTimeline {...props} worktreeSetup={failedSetup} />);
    await expect.element(screen.getByText("Setup failed", { exact: true })).toBeVisible();
    const sections = screen.container.querySelectorAll("[data-worktree-setup-phase]");
    expect(sections.length).toBe(1);
    expect(screen.container.querySelector('[data-timeline-row-kind="worktree-setup"]')).toBeNull();
    const history = screen.container.querySelector('[role="region"][aria-label="Work history"]');
    expect(history?.contains(sections[0]!)).toBe(true);
    const laterStep = screen.getByText("Working step 14", { exact: true }).element();
    expect(
      sections[0]!.compareDocumentPosition(laterStep) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    expect(openTerminal).toHaveBeenCalledWith("term-setup");
  });

  it.each(["run-backed", "runless"] as const)(
    "folds the %s working history once it outgrows the collapsed window and keeps it open as the turn fold",
    async (kind) => {
      using _turnWorkFold = withTurnWorkFold();
      const runId = kind === "runless" ? null : RunId.make("growing-run");
      const entries = (count: number) => [
        message("Build it", { runId }),
        ...Array.from({ length: count }, (_, index) =>
          message(`Step ${index}`, { runId, role: "assistant" }, `step-${index}`),
        ),
      ];
      const props = {
        ...baseProps(),
        isWorking: true,
        runlessWorkActive: runId === null,
        activeTurnStartedAt: CREATED_AT,
        latestRun:
          runId === null
            ? null
            : { runId, status: "running" as const, startedAt: CREATED_AT, completedAt: null },
      };
      await using screen = await renderElement(
        <MessagesTimeline {...props} timelineEntries={entries(2)} />,
      );
      await expect.element(screen.getByText("Step 1", { exact: true })).toBeVisible();
      expect(screen.buttons(/work history/)).toEqual([]);
      const label = screen
        .getByText(/^Working for/)
        .element()
        .closest("button")!;
      expect(label.disabled).toBe(true);
      expect(label.hasAttribute("aria-expanded")).toBe(false);

      await screen.rerender(<MessagesTimeline {...props} timelineEntries={entries(30)} />);
      await expect
        .element(screen.getByRole("button", { name: "Open work history" }))
        .toHaveAttribute("aria-expanded", "false");

      await screen.getByRole("button", { name: "Open work history" }).click();
      await expect
        .element(screen.getByRole("button", { name: "Close work history" }))
        .toHaveAttribute("aria-expanded", "true");
      await screen.rerender(
        <MessagesTimeline
          {...props}
          timelineEntries={entries(30)}
          isWorking={false}
          runlessWorkActive={false}
          latestRun={
            props.latestRun && { ...props.latestRun, status: "completed", completedAt: CREATED_AT }
          }
        />,
      );
      await expect
        .element(screen.getByRole("button", { name: /^Worked for/ }))
        .toHaveAttribute("aria-expanded", "true");
    },
  );

  it("updates reset labels across midnight and expires snooze at the deadline", async () => {
    using _turnWorkFold = withTurnWorkFold();
    const now = new Date(2026, 9, 18, 23, 59, 30);
    const resetAt = new Date(2026, 9, 19, 0, 0, 15).toISOString();
    const runId = RunId.make("limited-run");
    using _timers = fakeTimers({ now });
    await using screen = await renderTimeline(
      [
        message("Build it", { runId }),
        work("usage-limit", {
          runId,
          label: "Usage limit reached.",
          tone: "error",
          itemType: "error",
          toolLifecycleStatus: "failed",
          projectedItem: v2Item("error", {
            runId,
            status: "failed",
            failure: { class: "usage_limit", message: "Limit reached", resetAt },
          }),
        }),
      ],
      {
        latestRun: { runId, status: "failed", startedAt: CREATED_AT, completedAt: CREATED_AT },
        usageLimit: { runId, resetAt, snoozed: false, onToggleSnooze: vi.fn() },
      },
    );
    expect(screen.text()).toContain("resumes tomorrow at ");
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.text()).toContain("resumes ");
    expect(screen.text()).not.toContain("tomorrow at ");
    await act(async () => vi.advanceTimersByTimeAsync(14_999));
    expect(screen.buttons("Snooze")).toHaveLength(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.text()).not.toContain("resumes ");
    expect(screen.buttons("Snooze")).toHaveLength(0);
  });

  it("expands every background group for a cited run and allows collapsing them again", async () => {
    using _turnWorkFold = withTurnWorkFold();
    const fixture = makeStreamingTimelineFixture("Cited response after the second update.");
    const template = fixture.visibleTurnItems[0]!;
    const row = (item: OrchestrationV2ProjectedTurnItem["item"]) => ({
      ...template,
      sourceItemId: item.id,
      item,
    });
    // Two folds of two wake-ups each; the cited run woke in both, split by a typed message.
    const wake = (id: string, runId: RunId, second: number) =>
      row({
        ...template.item,
        ...fixture.base(id, runId, second),
        type: "notification",
        source: { kind: "background_task" },
        outcome: "updated",
        summary: "Background task updated",
      });
    const reply = (id: string, runId: RunId, second: number, text: string) =>
      row({
        ...fixture.base(id, runId, second),
        type: "assistant_message",
        messageId: MessageId.make(id),
        text,
        streaming: false,
      });
    const earlier = RunId.make("earlier-wake-run");
    const between = RunId.make("between-wake-run");
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        wake("earlier-wake", earlier, 0),
        reply("earlier-reply", earlier, 1, "Checked."),
        wake("cited-wake-1", fixture.runId, 2),
        wake("between-wake", between, 4),
        reply("between-reply", between, 5, "No change."),
        wake("cited-wake-2", fixture.runId, 6),
        reply("live-assistant", fixture.runId, 7, "Cited response after the second update."),
      ].map((item, position) => ({ ...item, position })),
      optimisticMessages: [],
    });
    const feedback = message("Feedback sent between updates.") as Extract<
      Entry,
      { kind: "message" }
    >;
    const timelineEntries = [...entries.slice(0, 3), feedback, ...entries.slice(3)];
    const props = { ...baseProps(), timelineEntries };
    const citationRequest = {
      key: "second-background-group",
      citation: {
        version: 1 as const,
        environmentId: ENVIRONMENT_ID,
        threadId: fixture.threadId,
        messageId: MessageId.make("live-assistant"),
        text: "Cited response",
        start: 0,
        end: 14,
        prefix: "",
        suffix: "",
      },
    };
    await using screen = await renderElement(<MessagesTimeline {...props} />);
    const groups = () => screen.buttons(/^2 wake-ups:/);
    await vi.waitFor(() =>
      expect(groups().map((node) => node.getAttribute("aria-expanded"))).toEqual([
        "false",
        "false",
      ]),
    );
    expect(screen.text()).toContain(feedback.message.text);
    expect(screen.text()).toContain("Cited response");

    await screen.rerender(<MessagesTimeline {...props} citationRequest={citationRequest} />);
    await vi.waitFor(() =>
      expect(groups().map((node) => node.getAttribute("aria-expanded"))).toEqual(["true", "true"]),
    );
    expect(screen.text()).toContain("Cited response");

    await screen.rerender(<MessagesTimeline {...props} />);
    await click(groups()[1]!);
    await vi.waitFor(() =>
      expect(groups().map((node) => node.getAttribute("aria-expanded"))).toEqual(["true", "false"]),
    );
    expect(screen.text()).toContain("Cited response");
    expect(screen.text()).toContain(feedback.message.text);

    const rail = screen.container.querySelector<HTMLElement>("[data-wake-ups-rail]");
    expect(rail).not.toBeNull();
    await act(async () => {
      rail!.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }),
      );
      rail!.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: 30, clientY: 30 }),
      );
      rail!.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 10, clientY: 10 }),
      );
    });
    expect(groups()[0]!.getAttribute("aria-expanded")).toBe("true");
    const headerTop = groups()[0]!.getBoundingClientRect().top;
    await act(async () => {
      rail!.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }),
      );
      rail!.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 10, clientY: 10 }),
      );
    });
    await vi.waitFor(() =>
      expect(groups().map((node) => node.getAttribute("aria-expanded"))).toEqual([
        "false",
        "false",
      ]),
    );
    await vi.waitFor(() => expect(groups()[0]!.getBoundingClientRect().top).toBe(headerTop));
  });

  it("shows a running wake-up's work row instead of folding it", async () => {
    using _turnWorkFold = withTurnWorkFold();
    const fixture = makeStreamingTimelineFixture("Checking the nightly build");
    const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: fixture.visibleTurnItems.map((row): OrchestrationV2ProjectedTurnItem =>
        row.item.type === "user_message" && row.item.runId === fixture.runId
          ? {
              ...row,
              item: {
                ...row.item,
                type: "notification",
                source: { kind: "background_task" },
                outcome: "updated",
                summary: "Background activity updated",
              },
            }
          : row,
      ),
      optimisticMessages: [],
    });
    await using screen = await renderTimeline(timelineEntries, {
      isWorking: true,
      activeTurnStartedAt: fixture.time(5),
      latestRun: {
        runId: fixture.runId,
        status: "running",
        startedAt: fixture.time(5),
        completedAt: null,
      },
    });
    await vi.waitFor(() => expect(screen.text()).toContain("Working for"));
    expect(screen.buttons(/wake-up/)).toHaveLength(0);
  });

  it("reveals the wake-up header when its rail collapses below the viewport", async () => {
    using _turnWorkFold = withTurnWorkFold();
    const fixture = makeStreamingTimelineFixture("Latest result stays outside the fold.");
    const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: fixture.visibleTurnItems.map((row): OrchestrationV2ProjectedTurnItem => ({
        ...row,
        item:
          row.item.type === "user_message"
            ? {
                ...row.item,
                type: "notification",
                source: { kind: "monitor" },
                outcome: "updated",
                summary: "Pull request updated",
              }
            : row.item.type === "assistant_message"
              ? {
                  ...row.item,
                  status: "completed",
                  streaming: false,
                  text:
                    row.item.runId === fixture.historyRunId ? "Ok.\n\n".repeat(50) : row.item.text,
                }
              : row.item.type === "command_execution"
                ? { ...row.item, status: "completed", exitCode: 0, output: "Passed" }
                : row.item,
      })),
      optimisticMessages: [],
    });
    await using screen = await renderTimeline(timelineEntries);
    screen.container.style.height = "320px";
    const header = screen.getByRole("button", { name: /^2 wake-ups:/ });
    await header.click();
    const rails = () => [...screen.container.querySelectorAll<HTMLElement>("[data-wake-ups-rail]")];
    await vi.waitFor(() => expect(rails().length).toBeGreaterThan(1));
    await act(async () => rails().at(-1)!.scrollIntoView({ block: "center" }));
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    await vi.waitFor(() =>
      expect(
        screen.buttons(/^2 wake-ups:/)[0]?.getBoundingClientRect().top ?? -Infinity,
      ).toBeLessThan(viewport.getBoundingClientRect().top),
    );
    await userEvent.click(rails().at(-1)!);
    await expect.element(header).toHaveAttribute("aria-expanded", "false");
    await vi.waitFor(() => {
      const bounds = header.element().getBoundingClientRect();
      const visible = viewport.getBoundingClientRect();
      expect(bounds.top).toBeGreaterThanOrEqual(visible.top);
      expect(bounds.bottom).toBeLessThanOrEqual(visible.bottom);
    });
    expect(screen.text()).toContain("Latest result stays outside the fold.");
  });

  it("renders calm user and assistant terminal status captions without badge pills", async () => {
    const at = DateTime.makeUnsafe("2026-06-01T00:00:00.000Z");
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        v2Item("user_message", {
          id: "u-cancelled",
          messageId: MessageId.make("u-cancelled"),
          status: "cancelled",
          text: "Wait, stop that",
          attachments: [],
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        }),
        v2Item("assistant_message", {
          id: "a-failed",
          messageId: MessageId.make("a-failed"),
          status: "failed",
          text: "Partial reply",
          streaming: false,
          attachments: [],
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        }),
      ],
      optimisticMessages: [],
    });
    await using screen = await renderTimeline(entries);
    await vi.waitFor(() => expect(screen.text()).toContain("Wait, stop that"));
    const userStatus = screen.container.querySelector<HTMLElement>(
      '[data-user-message-status="cancelled"]',
    );
    expect(userStatus?.textContent).toBe("Cancelled");
    expect(userStatus?.className).not.toContain("bg-error-tint");
    expect(userStatus?.className).toContain("text-dim-foreground");

    const assistantStatus = screen.container.querySelector<HTMLElement>(
      '[data-assistant-message-status="failed"]',
    );
    expect(assistantStatus?.textContent).toBe("Failed");
    expect(assistantStatus?.className).not.toContain("bg-badge-neutral");
    expect(assistantStatus?.className).toContain("text-error-foreground");
  });

  it("deduplicates repeated warnings, cleans MCP server display names, and wraps compaction failures", async () => {
    using _permission = vi
      .spyOn(threadEnvironment.mcpSignInStart, "permissionAtom")
      .mockReturnValue(Atom.make(true) as never);
    const runId = RunId.make("run-notices");
    const at = DateTime.makeUnsafe("2026-06-01T00:00:00.000Z");
    const warning = (id: string): OrchestrationV2ProjectedTurnItem =>
      v2Item("system_notice", {
        id,
        runId,
        message: "MCP server disconnected unexpectedly.",
        status: "completed",
        startedAt: at,
        completedAt: at,
        updatedAt: at,
      });
    const signInItem: OrchestrationV2ProjectedTurnItem = v2Item("system_notice", {
      id: "mcp-signin",
      runId,
      providerThreadId: ProviderThreadId.make("provider-thread-1"),
      message: 'MCP server "plugin:figma:figma" requires authentication.',
      mcpSignIn: { server: "plugin:figma:figma" },
      status: "completed",
      startedAt: at,
      completedAt: at,
      updatedAt: at,
    });
    const compactionItem: OrchestrationV2ProjectedTurnItem = v2Item("compaction", {
      id: "compact-fail",
      runId,
      status: "failed",
      summary: "Compaction failed because the provider timed out waiting for the summary response.",
      startedAt: at,
      completedAt: at,
      updatedAt: at,
    });
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [warning("w1"), warning("w2"), warning("w3"), signInItem, compactionItem],
      optimisticMessages: [],
    });

    await using screen = await renderTimeline(entries, {
      isWorking: true,
      activeTurnStartedAt: "2026-06-01T00:00:00.000Z",
      latestRun: {
        runId,
        status: "running",
        startedAt: "2026-06-01T00:00:00.000Z",
        completedAt: null,
      },
    });
    await vi.waitFor(() => expect(screen.text()).toContain("×3"));
    expect(screen.container.querySelectorAll('[data-work-entry-repeat-count="3"]')).toHaveLength(1);
    expect(screen.text()).toContain('MCP server "figma" requires authentication.');
    expect(screen.text()).not.toContain("plugin:figma:figma");
    const signInButton = screen.button("Sign in to figma");
    expect(signInButton.tagName).toBe("BUTTON");
    expect(signInButton.textContent).toBe("Sign in");
    expect(screen.text()).toContain(
      "Compaction failed because the provider timed out waiting for the summary response.",
    );
    expect(screen.container.querySelector(".wrap-anywhere")).toBeNull();
  });

  it("surfaces non-fatal working warnings on the Working header popover without cluttering the live work log", async () => {
    using _fold = withTurnWorkFold();
    using _permission = vi
      .spyOn(threadEnvironment.mcpSignInStart, "permissionAtom")
      .mockReturnValue(Atom.make(true) as never);
    const runId = RunId.make("run-working-warnings");
    const at = DateTime.makeUnsafe("2026-06-01T00:00:00.000Z");
    const branchWarning = v2Item("system_notice", {
      id: "branch-rename-warn",
      runId,
      title: "Branch not renamed",
      message: "Could not rename the worktree branch, so it stays t3/tmp.",
      status: "completed",
      startedAt: at,
      completedAt: at,
      updatedAt: at,
    });
    const signInItem = v2Item("system_notice", {
      id: "mcp-signin-keep",
      runId,
      providerThreadId: ProviderThreadId.make("provider-thread-1"),
      message: 'MCP server "plugin:figma:figma" requires authentication.',
      mcpSignIn: { server: "plugin:figma:figma" },
      status: "completed",
      startedAt: at,
      completedAt: at,
      updatedAt: at,
    });
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        v2Item("user_message", {
          id: "u1",
          messageId: MessageId.make("u1"),
          runId,
          text: "Ship the polish fixes",
          attachments: [],
          status: "completed",
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        }),
        branchWarning,
        signInItem,
      ],
      optimisticMessages: [],
    });

    await using screen = await renderTimeline(entries, {
      isWorking: true,
      activeTurnStartedAt: "2026-06-01T00:00:00.000Z",
      latestRun: {
        runId,
        status: "running",
        startedAt: "2026-06-01T00:00:00.000Z",
        completedAt: null,
      },
    });
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-working-bar-warnings="1"]')).not.toBeNull(),
    );
    expect(screen.text()).not.toContain(
      "Could not rename the worktree branch, so it stays t3/tmp.",
    );
    expect(screen.text()).toContain('MCP server "figma" requires authentication.');

    const trigger = screen.container.querySelector<HTMLButtonElement>(
      '[data-working-bar-warnings="1"]',
    )!;
    expect(trigger.textContent).toContain("Branch not renamed");
    await click(trigger);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Could not rename the worktree branch, so it stays t3/tmp.",
      ),
    );
  });
});

it("renders lone in-progress tools on settled failed turns in WorkGroupSection", async () => {
  setup();
  const threadId = ThreadId.make("failed-lone-running-thread");
  const at = (second: number) => DateTime.makeUnsafe(`2026-09-20T12:00:0${second}.000Z`);
  const makeItem = (runId: RunId, id: string, ordinal: number, fields: Record<string, unknown>) =>
    ({
      position: ordinal,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make(id),
      item: {
        id: TurnItemId.make(id),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: at(ordinal),
        completedAt: at(ordinal),
        updatedAt: at(ordinal),
        ...fields,
      },
    }) as never;

  const foldedRunId = RunId.make("failed-folded-run");
  const foldedEntries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      makeItem(foldedRunId, "prompt-1", 0, {
        type: "user_message",
        messageId: MessageId.make("prompt-1"),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        text: "Check workspace",
        attachments: [],
      }),
      makeItem(foldedRunId, "cmd-before-error", 1, {
        type: "command_execution",
        status: "running",
        completedAt: null,
        input: "pwd",
        output: "",
      }),
      makeItem(foldedRunId, "failure-1", 2, {
        type: "error",
        status: "failed",
        failure: {
          class: "provider_error",
          message: "The provider stopped this turn.",
          code: null,
          retryable: true,
        },
      }),
    ],
    optimisticMessages: [],
  });

  const props = baseProps();
  await using screen = await renderElement(
    <MessagesTimeline
      {...props}
      timelineEntries={foldedEntries}
      latestRun={{
        runId: foldedRunId,
        status: "failed",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: DateTime.formatIso(at(2)),
      }}
      isWorking={false}
    />,
  );
  await expect.element(screen.getByText("The provider stopped this turn.")).toBeVisible();
  expect(screen.container.querySelector('[data-work-entry-id="cmd-before-error"]')).toBeNull();

  await click(screen.button(/^Worked/));
  await vi.waitFor(() => {
    const row = screen.container.querySelector('[data-work-entry-id="cmd-before-error"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("pwd");
  });

  const trailingRunId = RunId.make("failed-trailing-run");
  const trailingEntries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      makeItem(trailingRunId, "prompt-2", 0, {
        type: "user_message",
        messageId: MessageId.make("prompt-2"),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        text: "Inspect status",
        attachments: [],
      }),
      makeItem(trailingRunId, "cmd-preceding", 1, {
        type: "command_execution",
        status: "completed",
        input: "echo start",
        output: "",
        exitCode: 0,
      }),
      makeItem(trailingRunId, "reply-2", 2, {
        type: "assistant_message",
        messageId: MessageId.make("reply-2"),
        text: "Checking status.",
        streaming: false,
      }),
      makeItem(trailingRunId, "cmd-trailing-running", 3, {
        type: "command_execution",
        status: "running",
        completedAt: null,
        input: "git status",
        output: "",
      }),
      makeItem(trailingRunId, "failure-2", 4, {
        type: "error",
        status: "failed",
        failure: {
          class: "provider_error",
          message: "The provider stopped this turn.",
          code: null,
          retryable: true,
        },
      }),
    ],
    optimisticMessages: [],
  });

  await screen.rerender(
    <MessagesTimeline
      {...props}
      routeThreadKey={`${props.routeThreadKey}-trailing`}
      timelineEntries={trailingEntries}
      latestRun={{
        runId: trailingRunId,
        status: "failed",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: DateTime.formatIso(at(4)),
      }}
      isWorking={false}
    />,
  );
  await vi.waitFor(() => {
    const row = screen.container.querySelector('[data-work-entry-id="cmd-trailing-running"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("git status");
  });
});

it("renders structured failed-turn errors once in readable foreground contrast with expandable diagnostics and keeps short errors plain", async () => {
  using _turnWorkFold = withTurnWorkFold();
  const at = (seconds: number) => DateTime.makeUnsafe(1_760_000_000_000 + seconds * 1_000);
  const makeItem = (
    runId: RunId,
    id: string,
    ordinal: number,
    item: Record<string, unknown>,
  ): OrchestrationV2ProjectedTurnItem => ({
    position: ordinal,
    sourceThreadId: ThreadId.make("thread-readable-errors"),
    sourceItemId: TurnItemId.make(id),
    visibility: "local",
    item: {
      id: TurnItemId.make(id),
      threadId: ThreadId.make("thread-readable-errors"),
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      startedAt: at(ordinal),
      completedAt: at(ordinal + 1),
      updatedAt: at(ordinal + 1),
      ...item,
    } as OrchestrationV2ProjectedTurnItem["item"],
  });
  const gatewayRun = RunId.make("run-gateway-503");
  const shortRun = RunId.make("run-short-error");
  const failureText =
    'API Error: 503 auth_unavailable: no auth available (providers=claude, model=claude-fable-5-2; last upstream error: token: [REDACTED] "error_description": "Refresh token: [REDACTED]; check Claude auth/key session and cooldown state via /v0/management/auth-files. This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (100.126.231.125:8317).';
  const syntheticReplyText =
    'API Error: 503 auth_unavailable: no auth available (providers=claude, model=claude-fable-5-2; last upstream error: token: [REDACTED] "error_description": "Refresh token: [REDACTED]); check Claude auth/key session and cooldown state via /v0/management/auth-files. This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (100.126.231.125:8317).';

  const entries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      makeItem(gatewayRun, "u1", 0, {
        type: "user_message",
        messageId: MessageId.make("u1"),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        text: "Run check",
        attachments: [],
      }),
      makeItem(gatewayRun, "a1-dup", 1, {
        type: "assistant_message",
        messageId: MessageId.make("a1-dup"),
        text: syntheticReplyText,
        streaming: false,
      }),
      makeItem(gatewayRun, "e1", 2, {
        type: "error",
        status: "failed",
        failure: { class: "provider_error", message: failureText, code: "api_error_503" },
      }),
      makeItem(shortRun, "u2", 3, {
        type: "user_message",
        messageId: MessageId.make("u2"),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        text: "hey",
        attachments: [],
      }),
      makeItem(shortRun, "e2", 4, {
        type: "error",
        status: "failed",
        failure: { class: "provider_error", message: "Connection closed.", code: null },
      }),
    ],
    optimisticMessages: [],
  });

  await using screen = await renderTimeline(entries, {
    latestRun: {
      runId: shortRun,
      status: "failed",
      startedAt: DateTime.formatIso(at(3)),
      completedAt: DateTime.formatIso(at(4)),
    },
    isWorking: false,
  });

  await vi.waitFor(() => {
    expect(screen.text()).toContain("API Error: 503 auth_unavailable: no auth available");
    expect(screen.text()).toContain("Connection closed.");
  });
  expect(screen.text().split("API Error: 503 auth_unavailable: no auth available").length - 1).toBe(
    1,
  );
  expect(screen.text()).toContain("This is a server-side issue, usually temporary");
  expect(screen.text()).not.toContain("/v0/management/auth-files");
  expect(screen.buttons("Show details")).toHaveLength(1);

  await screen.button("Show details").click();
  await vi.waitFor(() => {
    expect(screen.text()).toContain("/v0/management/auth-files");
  });
});

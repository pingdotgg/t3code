import { injectHtmlRenderBootstrap } from "@t3tools/shared/htmlRender";
import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { AudioPreview } from "../files/AudioPreview";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  PlanId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2Subagent,
  type ResponseContextRecord,
  type ServerProvider,
} from "@t3tools/contracts";
import { type LegendListRef } from "@legendapp/list/react";
import {
  createRef,
  Profiler,
  StrictMode,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
} from "react";
import * as DateTime from "effect/DateTime";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { RegistryContext } from "@effect/atom-react";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

import "~/index.css";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { ScrollToEndButton } from "./TimelineOverlays";
import { useTimelineFollow } from "./useTimelineFollow";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { createPortal } from "react-dom";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { observeResize } from "~/lib/observeResize";
import { findAssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { RevertConfirmHost, openRevertConfirm } from "./ChatOverlayHosts";
import { MessagesTimeline } from "./MessagesTimeline";
import { SecretRequestCard, fillPendingSecretRequest } from "./SecretRequestCard";
import { TimelineMinimap } from "./TimelineMinimap";
import { V2LifecycleRow } from "./V2LifecycleRow";
import { createWorkspaceFocusController, workspaceAreaProps } from "../../lib/workspaceFocus";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { resolveTimelineIsAtEnd } from "./MessagesTimeline.logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import {
  type PendingApproval,
  deriveTimelineEntriesFromVisibleTurnItems,
} from "../../session-logic";
import { ViewedImagesTimelineRow } from "./TimelineWorkEntryRow";
import {
  THOUGHT_PREVIEW_MAX_LENGTH,
  THOUGHT_PREVIEW_SOURCE_MAX_LENGTH,
  thoughtPreviewMarkdown,
} from "./TimelineWorkEntryRow.logic";
import { wordsHast } from "~/markdown/wordsHast";
import { TimelineRowCtx } from "./timelineRowContext";
import { buildMessageContext } from "~/lib/composerContextRecords";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { collectThreadFindRanges } from "./threadFindHighlights";
import { PortalContainerProvider } from "../ui/portal-container";
import { toastManager } from "../ui/toast";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import type { CitedHistory } from "./citationProcedure";
import type { TimelineNavigation } from "./timelineViewport";
import { rememberTimelinePosition } from "./timelineScrollAnchoring";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";

const environmentQuery = vi.hoisted(() => ({
  error: "Pull request not found" as string | null,
  data: null as unknown,
}));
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

function openThreadsAtLastUserMessage(): Disposable {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, openThreadsAtLastUserMessage: true });
  return { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
}

function setup({ scheduledTasks = [] as ReadonlyArray<{ id: string; title: string }> } = {}) {
  environmentQuery.error = "Pull request not found";
  environmentQuery.data = { tasks: scheduledTasks };
}

const TASK_ID = ScheduledTaskId.make("task-1");
const AUTOMATION_PROMPT = "Triage the inbox\n\nLabel every new issue and close duplicates.";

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
  it("stays at the end when a shorter question reveals an unmeasured earlier reply", async () => {
    setup();
    const props = baseProps();
    const runId = RunId.make("active");
    const entries = [
      message("Run the checks.", {}, "earlier-prompt"),
      message("Previous result.\n\n".repeat(36), { role: "assistant" }, "earlier-reply"),
      message("Start another run.", { runId }, "prompt"),
      ...Array.from({ length: 12 }, (_, i) =>
        message(`Checking ${i}.`, { role: "assistant", runId }, `check-${i}`),
      ),
      work("question", {
        runId,
        label: "Input requested",
        itemType: "user_input_request",
        tone: "tool",
      }),
      message("Still working.", { role: "assistant", runId }, "last"),
    ];
    const initialInset = 500;
    const shrunkInset = 275;
    const timeline = (inset: number) => (
      <div style={{ height: 748, width: 900, display: "flex", flexDirection: "column" }}>
        <MessagesTimeline
          {...props}
          timelineEntries={entries}
          isWorking
          runningRunId={runId}
          awaitingUser="input"
          contentInsetEndAdjustment={inset}
        />
      </div>
    );
    await using screen = await render(timeline(initialInset));
    const viewport = props.listRef.current!.getScrollableNode()!;
    const distance = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("Still working.");
      expect(viewport.scrollTop).toBeGreaterThan(0);
      expect(distance()).toBeLessThanOrEqual(1);
    });
    const shortfalls: number[] = [];
    // Scroll events dispatch a frame late, so one can read the content after the revealed reply
    // grew it but before Legend pins the end. Skip the two positions that were the end when set:
    // the initial pin, and the browser's clamp when the shrinking inset shortens the content.
    const settledScrollTop = viewport.scrollTop;
    const clampedScrollTop = settledScrollTop - (initialInset - shrunkInset);
    viewport.addEventListener("scroll", () => {
      const top = viewport.scrollTop;
      if (top !== settledScrollTop && top !== clampedScrollTop) shortfalls.push(distance());
    });

    await screen.rerender(timeline(shrunkInset));
    await vi.waitFor(() => {
      expect(viewport.textContent).toContain("Previous result.");
      expect(shortfalls.length).toBeGreaterThan(0);
      expect(distance()).toBeLessThanOrEqual(1);
    });
    expect(Math.max(...shortfalls)).toBeLessThanOrEqual(1);
  });

  it("keeps a tall HTML preview in place when its last accordion opens at the bottom", async () => {
    const props = baseProps();
    const html = injectHtmlRenderBootstrap(`<div style="height:1400px">Earlier preview content</div>
      <details><summary>More rows</summary><div style="height:900px">More rows</div></details>
      <script>addEventListener('message', e => { if(e.data === 'toggle') document.querySelector('details').open = !document.querySelector('details').open; }); parent.postMessage('listening', '*');</script>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    // The frame loads on its own clock, and a toggle posted before its script runs is lost.
    const listening = new Promise<void>((resolve) => {
      const onMessage = (event: MessageEvent) => {
        if (event.data !== "listening") return;
        window.removeEventListener("message", onMessage);
        resolve();
      };
      window.addEventListener("message", onMessage);
    });
    function Preview() {
      const [height, setHeight] = useState(1437);
      return (
        <div style={{ height }}>
          <HtmlRenderDocument
            src={src}
            title="Tall preview"
            className="size-full"
            onContentHeight={setHeight}
          />
        </div>
      );
    }
    const container = document.createElement("div");
    container.style.cssText = "height:600px;width:900px;display:flex;flex-direction:column";
    await using screen = await render(
      <MessagesTimeline
        {...props}
        renderHtmlRender={() => <Preview />}
        timelineEntries={[
          {
            id: "preview",
            kind: "html-render",
            createdAt: CREATED_AT,
            runId: RunId.make("preview-run"),
            htmlRender: { attachmentId: "preview", title: "Tall preview", height: 1450 },
          },
          message("Done", { role: "assistant" }, "preview-done"),
        ]}
      />,
      { container },
    );
    const viewport = props.listRef.current!.getScrollableNode()!;
    const frame = screen.getByTitle("Tall preview").element() as HTMLIFrameElement;
    await vi.waitFor(() => {
      expect(frame.clientHeight).toBe(1437);
      expect(viewport.scrollTop).toBeGreaterThan(0);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2);
    });
    await listening;
    const top = frame.getBoundingClientRect().top;
    frame.focus();
    frame.contentWindow!.postMessage("toggle", "*");
    await vi.waitFor(() => {
      expect(frame.clientHeight).toBe(2337);
      expect(frame.getBoundingClientRect().top).toBeCloseTo(top, 0);
    });
    frame.contentWindow!.postMessage("toggle", "*");
    await vi.waitFor(() => {
      expect(frame.clientHeight).toBe(1437);
      expect(frame.getBoundingClientRect().top).toBeCloseTo(top, 0);
    });
  });

  it("keeps the worked-for heading in place when expanded at the bottom", async () => {
    const props = baseProps();
    const runId = RunId.make("completed-run");
    const container = document.createElement("div");
    // Keep the heading on screen so Playwright does not scroll it before clicking.
    container.style.cssText =
      "height: min(600px, 100vh); width: 900px; display: flex; flex-direction: column;";
    await using screen = await render(
      <MessagesTimeline
        {...props}
        timelineEntries={[
          ...Array.from({ length: 12 }, (_, index) =>
            message(`Earlier context ${index}`, {}, `context-${index}`),
          ),
          message("Progress details\n\n".repeat(50), { role: "assistant", runId }, "progress"),
          work("work-step", { runId, label: "Ran check", tone: "tool" }),
          work("work-test", { runId, label: "Ran tests", tone: "tool" }),
          message("Done", { role: "assistant", runId }, "final"),
        ]}
      />,
      { container },
    );
    const heading = screen.getByRole("button", { name: /^Worked for/ });
    // LegendList keeps rows click-through until its initial scroll settles on animation
    // frames, which the fake clock below would freeze.
    await expect.element(heading).toHaveStyle({ pointerEvents: "auto" });
    const viewport = props.listRef.current!.getScrollableNode()!;
    // Legend keeps rows transparent and unclickable until its initial scroll settles.
    await vi.waitFor(() => {
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2);
      expect(heading.element().checkVisibility({ opacityProperty: true })).toBe(true);
    });
    expect(viewport.scrollTop).toBeGreaterThan(0);
    const top = heading.element().getBoundingClientRect().top;
    const height = viewport.scrollHeight;
    using _timers = fakeTimers();
    await heading.click();
    await act(() => vi.advanceTimersByTime(1000));
    await vi.waitFor(() => {
      expect(viewport.scrollHeight).toBeGreaterThan(height + 500);
      expect(heading.element().getBoundingClientRect().top).toBeCloseTo(top, 0);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeGreaterThan(
        500,
      );
    });
  });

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
      // Two tools keep the long progress message folded so the heading is visible at the bottom.
      work("work-step", { runId, label: "Ran check", tone: "tool" }),
      work("work-test", { runId, label: "Ran tests", tone: "tool" }),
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

  it("keeps a turn the reader expanded open when the next run starts", async () => {
    const readRunId = RunId.make("read-run");
    const nextRunId = RunId.make("next-run");
    const settled = { startedAt: CREATED_AT, completedAt: CREATED_AT };
    const entries = [
      message("Check the services", { runId: readRunId }, "prompt"),
      message("Interim findings", { role: "assistant", runId: readRunId }, "interim"),
      work("work-step", { runId: readRunId, label: "Ran check", tone: "tool" }),
      work("work-test", { runId: readRunId, label: "Ran tests", tone: "tool" }),
      message("Done", { role: "assistant", runId: readRunId }, "final"),
    ];
    const props = {
      ...baseProps(),
      latestRun: { runId: readRunId, status: "completed" as const, ...settled },
    };
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries} />,
    );
    await click(screen.button(/^Worked for/));
    expect(screen.text()).toContain("Interim findings");

    await screen.rerender(
      <MessagesTimeline
        {...props}
        isWorking
        runningRunId={nextRunId}
        latestRun={{
          runId: nextRunId,
          status: "running",
          startedAt: CREATED_AT,
          completedAt: null,
        }}
        timelineEntries={[...entries, message("Follow-up", { runId: nextRunId }, "follow-up")]}
      />,
    );

    expect(screen.text()).toContain("Follow-up");
    expect(screen.text()).toContain("Interim findings");
  });

  it("pins the live end immediately when the timeline narrows or shrinks during a turn", async () => {
    const props = { ...baseProps(), isWorking: true };
    const runId = RunId.make("live-run");
    const container = document.createElement("div");
    container.style.cssText =
      "height: min(600px, 100vh); width: 900px; display: flex; flex-direction: column;";
    const wrappedParagraph =
      "Narrowing the chat column during an active turn rewraps every mounted paragraph onto more lines and pushes the latest output below the viewport unless end pinning snaps instead of smooth scrolling. ".repeat(
        8,
      );
    const reply = (id: string) =>
      message(`${wrappedParagraph}\n\n${wrappedParagraph}`, { role: "assistant", runId }, id);
    const entries = [
      ...Array.from({ length: 6 }, (_, index) =>
        message(`Earlier context ${index}: ${wrappedParagraph}`, {}, `context-${index}`),
      ),
      reply("progress"),
    ];
    // The app shell subscribes to the shared resize observer before any list mounts, so it is
    // notified before Legend measures the resized viewport and rewrapped rows.
    const shell = document.body.appendChild(document.createElement("div"));
    onTestFinished(() => shell.remove());
    onTestFinished(observeResize(shell, () => {}));
    await using screen = await render(<MessagesTimeline {...props} timelineEntries={entries} />, {
      container,
    });
    const viewport = props.listRef.current!.getScrollableNode()!;
    const distanceFromEnd = () =>
      viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThan(2));
    using scrollTo = vi.spyOn(viewport, "scrollTo");
    const pinnedEnd = (behavior: ScrollBehavior) =>
      vi.waitFor(() => {
        expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ behavior }));
        expect(distanceFromEnd()).toBeLessThan(2);
      });

    // Read after Legend's resize observers and their microtasks, before the frame paints.
    const distanceAfterResize = (change: () => void) =>
      new Promise<number>((resolve) => {
        const observer = new ResizeObserver(() => {
          observer.disconnect();
          resolve(distanceFromEnd());
        });
        observer.observe(viewport);
        change();
      });

    // Start a smooth streaming pin, then narrow the viewport while it is running.
    await screen.rerender(
      <MessagesTimeline {...props} timelineEntries={[...entries, reply("first")]} />,
    );
    await vi.waitFor(() =>
      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" })),
    );
    expect(
      await distanceAfterResize(() => {
        container.style.width = "380px";
      }),
    ).toBeLessThan(2);
    await pinnedEnd("instant");

    // Normal streaming growth with a steady viewport still scrolls smoothly.
    await screen.rerender(
      <MessagesTimeline
        {...props}
        timelineEntries={[...entries, reply("first"), reply("second")]}
      />,
    );
    await pinnedEnd("smooth");

    // Shrinking height (terminal drawer) pins immediately, including concurrent row growth
    // and while scrollToOffset temporarily clears Legend's isFollowingEnd.
    const newestRow = viewport.querySelectorAll<HTMLElement>("[data-timeline-row-id]");
    const lastRow = newestRow[newestRow.length - 1]!;
    expect(
      await distanceAfterResize(() => {
        lastRow.style.paddingBottom = "180px";
        container.style.height = "300px";
      }),
    ).toBeLessThan(2);
    expect(
      await distanceAfterResize(() => {
        void props.listRef.current!.scrollToOffset({
          offset: viewport.scrollHeight - viewport.clientHeight,
          animated: false,
        });
        expect(props.listRef.current!.getState().isFollowingEnd).toBe(false);
        container.style.width = "320px";
      }),
    ).toBeLessThan(2);

    // A reader scrolled up in history is never pulled back to the end on resize.
    viewport.scrollTop = 0;
    await vi.waitFor(() => expect(props.listRef.current!.getState().isFollowingEnd).toBe(false));
    scrollTo.mockClear();
    expect(
      await distanceAfterResize(() => {
        container.style.width = "640px";
      }),
    ).toBeGreaterThan(500);
    expect(scrollTo).not.toHaveBeenCalled();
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

  it("keeps the work disclosure per thread when a fork shares its agents", async () => {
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
        isWorking
        runningRunId={RunId.make("run-1")}
        timelineEntries={[
          subagent("child-a"),
          subagent("child-b"),
          subagent("child-c"),
          subagent("child-d"),
        ]}
      />
    );
    await using screen = await renderElement(timeline(parent));
    const work = screen.getByRole("button", { name: /Working/ });
    await vi.waitFor(() => expect(screen.buttons("Open Subagent")).toHaveLength(3));
    await screen.getByRole("button", { name: "Show 1 more" }).click();
    await vi.waitFor(() => expect(screen.buttons("Open Subagent")).toHaveLength(4));
    await screen.getByRole("button", { name: "Show less" }).click();
    await vi.waitFor(() => expect(screen.buttons("Open Subagent")).toHaveLength(3));
    await work.click();
    await expect.element(work).toHaveAttribute("aria-expanded", "false");
    await vi.waitFor(() => {
      expect(screen.text()).toContain("4 active agents");
      expect(screen.buttons("Open Subagent")).toHaveLength(0);
    });

    await screen.rerender(timeline(fork));
    await expect.element(work).toHaveAttribute("aria-expanded", "true");

    await screen.rerender(timeline(parent));
    await expect.element(work).toHaveAttribute("aria-expanded", "false");
  });

  it("resolves a remote subagent tooltip against its child environment and drops the remote driver label when disconnected", async () => {
    const now = DateTime.makeUnsafe(CREATED_AT);
    const parentThreadId = ThreadId.make("thread-1");
    const remoteEnvId = EnvironmentId.make("environment-remote");
    const offlineEnvId = EnvironmentId.make("environment-offline");
    const remoteThreadId = ThreadId.make("remote-child");
    const parentProjectId = ProjectId.make("project-parent");
    const remoteProjectId = ProjectId.make("project-remote");
    const instanceId = ProviderInstanceId.make("codex-work");
    const provider = (
      id: ProviderInstanceId,
      driver: ProviderDriverKind,
      displayName: string,
      modelName: string,
    ): ServerProvider => ({
      instanceId: id,
      driver,
      displayName,
      status: "ready",
      enabled: true,
      installed: true,
      version: null,
      auth: { status: "authenticated" },
      checkedAt: CREATED_AT,
      models: [{ slug: "gpt-5.4", name: modelName, isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    });

    const providersByEnv = new Map<EnvironmentId, Atom.Atom<ReadonlyArray<ServerProvider>>>([
      [
        ENVIRONMENT_ID,
        Atom.make([
          provider(
            instanceId,
            ProviderDriverKind.make("claudeAgent"),
            "Parent Stub",
            "Wrong Model",
          ),
        ]),
      ],
      [
        remoteEnvId,
        Atom.make([
          provider(
            ProviderInstanceId.make("codex"),
            ProviderDriverKind.make("codex"),
            "Codex",
            "GPT-5.4",
          ),
          provider(instanceId, ProviderDriverKind.make("codex"), "Work Codex", "GPT-5.4"),
        ]),
      ],
    ]);
    const missing = Atom.make(null);
    using _providers = vi
      .spyOn(serverEnvironment, "providersValueAtom")
      .mockImplementation((envId) => (providersByEnv.get(envId) ?? missing) as never);

    const shells = new Map([
      [
        `${ENVIRONMENT_ID}:${parentThreadId}`,
        Atom.make({
          source: {
            id: parentThreadId,
            projectId: parentProjectId,
            title: "Parent thread",
            branch: "main",
            worktreePath: "/workspace/parent",
          },
        }),
      ],
      [
        `${remoteEnvId}:${remoteThreadId}`,
        Atom.make({
          source: {
            id: remoteThreadId,
            projectId: remoteProjectId,
            title: "Verified remote checkout",
            branch: "feat/remote-branch",
            worktreePath: "/workspace/remote-wt",
          },
        }),
      ],
    ]);
    using _threadShell = vi
      .spyOn(environmentThreadShells, "threadShellAtom")
      .mockImplementation(
        (ref) => (shells.get(`${ref.environmentId}:${ref.threadId}`) ?? missing) as never,
      );

    const remoteProject = Atom.make({
      id: remoteProjectId,
      title: "Remote Repo",
      workspaceRoot: "/workspace/remote",
    });
    using _project = vi
      .spyOn(environmentProjects, "projectAtom")
      .mockImplementation(
        (ref) =>
          (ref.environmentId === remoteEnvId && ref.projectId === remoteProjectId
            ? remoteProject
            : missing) as never,
      );

    const makeSubagent = (
      id: string,
      remoteChild: { environmentId: EnvironmentId; threadId: ThreadId; label: string },
    ): OrchestrationV2Subagent => ({
      id: NodeId.make(id),
      threadId: parentThreadId,
      runId: null,
      parentNodeId: NodeId.make("parent-root"),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("remote"),
      providerInstanceId: instanceId,
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef: null,
      prompt: "Audit remote checkout",
      title: "Initial prompt title",
      model: "gpt-5.4",
      status: "completed",
      result: "Checked remote files",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      remoteChild,
    });
    using _threadAtom = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(
      Atom.make({
        projection: {
          subagents: [
            makeSubagent("remote-connected", {
              environmentId: remoteEnvId,
              threadId: remoteThreadId,
              label: "Remote host",
            }),
            makeSubagent("remote-offline", {
              environmentId: offlineEnvId,
              threadId: ThreadId.make("offline-child"),
              label: "Offline host",
            }),
          ],
        },
      }) as never,
    );
    const makeItem = (subagentId: string, title: string) =>
      ({
        id: TurnItemId.make(subagentId),
        threadId: parentThreadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "subagent",
        subagentId: NodeId.make(subagentId),
        origin: "app_owned",
        driver: ProviderDriverKind.make("remote"),
        providerInstanceId: instanceId,
        childThreadId: null,
        prompt: "Audit remote checkout",
        result: "Checked remote files",
      }) as const;

    await using screen = await render(
      <TimelineRowCtx value={{} as never}>
        <V2LifecycleRow
          environmentId={ENVIRONMENT_ID}
          item={makeItem("remote-connected", "Initial prompt title")}
          runs={[]}
          onOpenThread={() => {}}
        />
        <V2LifecycleRow
          environmentId={ENVIRONMENT_ID}
          item={makeItem("remote-offline", "Offline prompt title")}
          runs={[]}
          onOpenThread={() => {}}
        />
      </TimelineRowCtx>,
    );

    const openPopup = () =>
      document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]:not([data-ending-style])');
    const rows = [
      ...screen.container.querySelectorAll<HTMLElement>('[data-v2-item-type="subagent"]'),
    ];
    expect(rows).toHaveLength(2);
    await userEvent.hover(rows[0]!);
    await vi.waitFor(() => {
      const text = openPopup()?.textContent ?? "";
      expect(text).toContain("Verified remote checkout");
      expect(text).toContain("GPT-5.4 · Work Codex");
      expect(text).toContain("Remote Repo");
      expect(text).toContain("feat/remote-branch");
      expect(text).not.toContain("Wrong Model");
    });

    await userEvent.hover(rows[1]!);
    await vi.waitFor(() => {
      const popup = openPopup();
      const text = popup?.textContent ?? "";
      expect(text).toContain("Offline prompt title");
      expect(text).not.toContain("Wrong Model");
      const iconSlot = popup?.querySelector(".grid > div")?.firstElementChild;
      expect(iconSlot?.matches("svg.lucide-bot")).toBe(true);
      expect(iconSlot?.textContent).toBe("");
    });
  });

  it("keeps expanded tool output outside the row's toggle button", async () => {
    setup();
    await using screen = await renderTimeline([
      work("tool-command", {
        label: "Ran command",
        tone: "tool",
        itemType: "command_execution",
        command: "npm test",
        detail: "TOOL_OUTPUT_MARKER",
      }),
    ]);
    const toggle = screen.button(/npm test/);
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const output = [...document.querySelectorAll("pre")].find((pre) =>
      pre.textContent?.includes("TOOL_OUTPUT_MARKER"),
    );
    expect(output).toBeDefined();
    expect(output!.closest('[role="button"]')).toBeNull();
    expect(document.getElementById(toggle.getAttribute("aria-controls") ?? "")).toContain(output);
  });
  it("opens a web search result in the thread's Browser when links open in AgentVela", async () => {
    setup();
    previewAccess.granted = true;
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, browserLinkTarget: "app" });
    onTestFinished(() => {
      previewAccess.granted = false;
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    });
    await using screen = await renderTimeline([
      work("web-search", {
        label: "https://example.com/",
        tone: "tool",
        itemType: "web_search",
        projectedItem: v2Item("web_search", {
          id: "web-search",
          patterns: ["https://example.com/"],
          results: [{ url: "https://example.com/", title: "Example Domain" }],
        }),
      }),
    ]);
    await click(screen.button("Web search"));
    const link = [...screen.container.querySelectorAll("a")].find(
      (anchor) => anchor.textContent === "Example Domain",
    );
    expect(link).toBeDefined();
    // A _blank click the app leaves to the browser goes to Electron's popup handler, which
    // sends it to the system browser.
    let followedNatively = true;
    await act(async () => {
      followedNatively = link!.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
      );
    });
    expect(followedNatively).toBe(false);
  });

  it("offers no empty details for a file search whose label already shows its pattern", async () => {
    setup();
    const searchRow = (fields: Record<string, unknown>) => {
      const projectedItem = v2Item("file_search", {
        updatedAt: DateTime.makeUnsafe(CREATED_AT),
        ...fields,
      });
      const [derived] = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [projectedItem],
        optimisticMessages: [],
      });
      if (derived?.kind !== "work") throw new Error("Expected a work-log entry");
      const { label, detail, tone, itemType, toolTitle, toolLifecycleStatus } = derived.entry;
      return [
        work("search", {
          label,
          detail,
          tone,
          itemType,
          toolTitle,
          toolLifecycleStatus,
          projectedItem,
        }),
      ];
    };
    // ACP searches put the pattern in the title, so with no results there is nothing to expand.
    for (const [label, fields] of [
      ["Searched FIXME", { title: "Searched FIXME", pattern: "FIXME" }],
      ["Searched TODO", { status: "interrupted", title: "Searched TODO", pattern: "TODO" }],
    ] as const) {
      await using screen = await renderTimeline(searchRow(fields));
      await vi.waitFor(() => expect(screen.text()).toContain(label));
      const toggles = screen
        .buttons(new RegExp(label))
        .filter((button) => button.hasAttribute("aria-expanded"));
      expect(toggles, label).toHaveLength(0);
    }

    await using screen = await renderTimeline(
      searchRow({
        title: "Searched needle",
        pattern: "needle",
        results: [{ fileName: "src/a.ts", line: 3, preview: "const needle = 1;" }],
      }),
    );
    await click(screen.button(/Searched needle/));
    await vi.waitFor(() => expect(screen.text()).toContain("const needle = 1;"));
  });

  it("does not keep showing the full provider retry delay while the wait runs down", async () => {
    setup();
    using _timers = fakeTimers();
    vi.setSystemTime(CREATED_AT);
    const at = DateTime.makeUnsafe(CREATED_AT);
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          v2Item("error", {
            runId: null,
            status: "running",
            startedAt: at,
            updatedAt: at,
            failure: {
              class: "transport_error",
              message: "Provider unreachable.",
              code: null,
              retryable: true,
            },
            retry: { attempt: 6, maxAttempts: 10, retryDelayMs: 30_000 },
          }),
        ],
        optimisticMessages: [],
      }),
    );
    await click(screen.button(/Retrying provider/));
    await act(() => vi.advanceTimersByTimeAsync(100));
    await click(screen.buttons(/Retrying provider/).at(-1)!);
    expect(screen.text()).toContain("Provider unreachable.");

    await act(() => vi.advanceTimersByTimeAsync(20_000));

    expect(screen.text()).toContain("Provider unreachable.");
    expect(screen.text()).not.toContain("Retrying in 30s");
  });

  it("shows empty answers to a question in the row and its details", async () => {
    setup();
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          v2Item("user_input_request", {
            updatedAt: DateTime.makeUnsafe(CREATED_AT),
            requestId: "question",
            questions: [
              {
                id: "target",
                header: "Target",
                question: "Which target?",
                options: [{ label: "Submit empty value", description: "", value: "" }],
              },
              {
                id: "extras",
                header: "Extras",
                question: "Which extras?",
                options: [],
                multiSelect: true,
              },
            ],
            questionAnswer: {
              requestId: "question",
              answers: { target: "", extras: [] },
              attachmentsByQuestionId: {},
              questionTextById: { target: "Which target?", extras: "Which extras?" },
            },
          }),
        ],
        optimisticMessages: [],
      }),
    );
    const row = screen.button(/Which target\?/);
    expect(row.textContent).toContain("Submit empty value · None selected");
    await click(row);
    await vi.waitFor(() => expect(screen.text()).toContain("Which extras?None selected"));
  });
});

describe("MessagesTimeline messages", () => {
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

  it("folds a user message only when the fold hides at least as much as it shows", async () => {
    setup();
    const lines = (count: number) =>
      Array.from({ length: count }, (_, index) => `Line ${index}`).join("\n");
    await using screen = await renderTimeline([
      message(lines(12), {}, "medium"),
      message(lines(60), {}, "long"),
    ]);
    await vi.waitFor(() => expect(screen.buttons("Show full message")).toHaveLength(1));
    const [medium, long] = [
      ...screen.container.querySelectorAll<HTMLElement>("[data-user-message-body]"),
    ];
    expect(medium!.dataset.userMessageCollapsible).toBe("false");
    expect(medium!.textContent).toContain("Line 11");
    const foldedHeight = long!.offsetHeight;
    await click(screen.button("Show full message"));
    expect(long!.offsetHeight).toBeGreaterThanOrEqual(foldedHeight * 2);
  });

  it("keeps the first and last message headings reachable from either end", async () => {
    setup();
    const props = baseProps();
    // Folded messages at both ends: their headings must not live inside the fold.
    const entries = Array.from({ length: 120 }, (_, index) =>
      index === 0
        ? message("First turn", { scheduledTaskId: TASK_ID }, "turn-0")
        : index === 119
          ? message(
              "Last turn",
              { createdBy: "agent", senderThreadId: ThreadId.make("thread-sender") },
              "turn-119",
            )
          : message(
              `Turn ${index}:\n\n${"x ".repeat(200)}`,
              { role: index % 2 === 0 ? "user" : "assistant" },
              `turn-${index}`,
            ),
    );
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries} />,
    );
    const headings = () => [...screen.container.querySelectorAll("h3")];
    const headingFor = (text: string) =>
      headings().find((heading) => heading.parentElement?.textContent?.includes(text));
    const viewport = props.listRef.current!.getScrollableNode()!;
    // A screen reader scrolls the heading it moves to into view.
    const expectHeadingInView = async (text: string, neighbour: string) => {
      await act(() => headingFor(text)!.scrollIntoView({ block: "start" }));
      await vi.waitFor(() => expect(screen.text()).toContain(neighbour));
      const row = headingFor(text)!.parentElement!.getBoundingClientRect();
      const view = viewport.getBoundingClientRect();
      expect(row.top).toBeLessThan(view.bottom);
      expect(row.bottom).toBeGreaterThan(view.top);
    };

    await vi.waitFor(() => expect(screen.text()).toContain("Turn 118:"));
    expect(screen.text()).not.toContain("Turn 60:");
    // Wrapping follows DOM order, so the ends must also sit first and last.
    await vi.waitFor(() => {
      expect(headings()[0]).toBe(headingFor("First turn"));
      expect(headings().at(-1)).toBe(headingFor("Last turn"));
    });

    await expectHeadingInView("First turn", "Turn 1:");
    expect(headingFor("Last turn")).toBeDefined();
    await expectHeadingInView("Last turn", "Turn 118:");
  });

  it("scrolls from the keyboard once F6 moves into the conversation", async () => {
    setup();
    const props = baseProps();
    const entries = Array.from({ length: 40 }, (_, index) =>
      message(`Turn ${index}:\n\n${"x ".repeat(200)}`, {}, `turn-${index}`),
    );
    await using _screen = await renderElement(
      <>
        <div
          {...workspaceAreaProps("conversation", 1, "Conversation")}
          className="relative flex min-h-0 flex-1 flex-col"
        >
          <MessagesTimeline {...props} timelineEntries={entries} />
        </div>
        <div {...workspaceAreaProps("composer", 2, "Message input")}>
          <button type="button">Send</button>
        </div>
      </>,
    );
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    const viewport = props.listRef.current!.getScrollableNode()!;
    await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
    const atEnd = viewport.scrollTop;
    page.getByRole("button", { name: "Send" }).element().focus();
    await userEvent.keyboard("{F6}");
    focus.move(-1);
    expect(viewport).toHaveAttribute("data-workspace-keyboard-focus");
    await userEvent.keyboard("{PageUp}");
    await vi.waitFor(() => expect(viewport.scrollTop).toBeLessThan(atEnd));
  });

  it("keeps the visible sentence in a long message when the chat width changes", async () => {
    setup();
    const size = { width: window.innerWidth, height: window.innerHeight };
    onTestFinished(() => page.viewport(size.width, size.height));
    await page.viewport(1200, 1400);
    const props = { ...baseProps(), liveFollowEnabled: false };
    const paragraphs = Array.from(
      { length: 30 },
      (_, index) =>
        `Paragraph ${index + 1}. ${"A side panel should not move the sentence being read out of view. ".repeat(5)}`,
    );
    await using screen = await renderTimeline(
      [message(paragraphs.join("\n\n"), { role: "assistant" })],
      props,
    );
    screen.container.style.width = "900px";
    const viewport = props.listRef.current!.getScrollableNode()!;
    const target = page.getByText(paragraphs[15]!.trim(), { exact: true }).element();
    await vi.waitFor(() => {
      expect(viewport.scrollHeight).toBeGreaterThan(1000);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2);
    });
    await props.listRef.current!.scrollToOffset({
      offset:
        viewport.scrollTop +
        target.getBoundingClientRect().top -
        viewport.getBoundingClientRect().top -
        24,
      animated: false,
    });
    viewport.dispatchEvent(new Event("scroll"));
    const before = target.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    expect(Math.abs(before - 24)).toBeLessThan(2);
    for (const width of [500, 900]) {
      screen.container.style.width = `${width}px`;
      await vi.waitFor(() => {
        const after = target.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
        expect(Math.abs(after - before)).toBeLessThan(30);
      });
    }
  });

  it("disables the minimap's next turn button at the bottom of the thread", async () => {
    setup();
    const props = baseProps();
    const entries = Array.from({ length: 16 }, (_, index) => [
      message(`Question ${index}`, {}, `user-${index}`),
      message(`Answer ${index}`, { role: "assistant" }, `assistant-${index}`),
    ]).flat();
    await using screen = await renderTimeline(entries, props);
    const viewport = props.listRef.current!.getScrollableNode()!;
    const strips = () => [
      ...screen.container.querySelectorAll<HTMLElement>("[data-minimap-strip]"),
    ];
    // Several final turns share the last screen, so the current turn is not the last one.
    await vi.waitFor(() => {
      expect(viewport.scrollTop).toBeGreaterThan(0);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2);
      expect(strips()[0]?.dataset.inView).toBe("false");
      expect(
        strips()
          .slice(-2)
          .map((strip) => strip.dataset.inView),
      ).toEqual(["true", "true"]);
      expect(screen.button("Previous turn")).not.toBeDisabled();
    });

    expect(screen.button("Next turn")).toBeDisabled();

    viewport.scrollTop -= 30;
    await vi.waitFor(() => expect(screen.button("Next turn")).not.toBeDisabled());
    // Legend keeps its initial end anchor until a scroll leaves the end, and re-pins on resize.
    viewport.scrollTop = 0;
    await vi.waitFor(() => expect(strips()[0]?.dataset.inView).toBe("true"));

    // Shrinking a detached viewport moves the bottom away without a scroll event.
    await screen.rerender(
      <MessagesTimeline {...props} timelineEntries={entries} liveFollowEnabled={false} />,
    );
    viewport.scrollTop = viewport.scrollHeight;
    await vi.waitFor(() => expect(screen.button("Next turn")).toBeDisabled());
    screen.container.style.height = "600px";
    await vi.waitFor(() => {
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeGreaterThan(
        500,
      );
      expect(screen.button("Next turn")).not.toBeDisabled();
    });

    // So does a footer that grows below a detached bottom.
    viewport.scrollTop = viewport.scrollHeight;
    await vi.waitFor(() => expect(screen.button("Next turn")).toBeDisabled());
    await screen.rerender(
      <MessagesTimeline
        {...props}
        timelineEntries={entries}
        liveFollowEnabled={false}
        footer={<div style={{ height: 400 }} />}
      />,
    );
    await vi.waitFor(() => {
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeGreaterThan(
        300,
      );
      expect(screen.button("Next turn")).not.toBeDisabled();
    });
  });

  it("keeps minimap marks apart in a thread with many user messages", async () => {
    setup();
    const entries = Array.from({ length: 400 }, (_, index) =>
      message(`Question ${index}`, {}, `user-${index}`),
    );
    await using screen = await renderTimeline(entries);
    const tops = () =>
      [...screen.container.querySelectorAll<HTMLElement>("[data-minimap-strip]")]
        .map((strip) => strip.getBoundingClientRect().top)
        .sort((a, b) => a - b);
    await vi.waitFor(() => expect(tops().length).toBeGreaterThan(1));
    const markTops = tops();
    const gaps = markTops.slice(1).map((top, index) => top - markTops[index]!);
    // A mark is 2px tall; closer than 4px apart and neighbours read as one bar.
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(4);
  });

  it("keeps the minimap off the copy button when the chat lane is shifted left", async () => {
    setup();
    const pageSize = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _pageSize = {
      [Symbol.asyncDispose]: () => page.viewport(pageSize.width, pageSize.height),
    };
    const props = baseProps();
    const entries = Array.from({ length: 6 }, (_, index) => [
      message(`Question ${index}`, {}, `user-${index}`),
      message(`Answer ${index}`, { role: "assistant" }, `assistant-${index}`),
    ]).flat();
    // ChatCanvas at 1024px with the details card open: a 48px left gutter, not a centered one.
    await using screen = await renderElement(
      <div
        data-chat-canvas
        style={{ display: "flex", flexDirection: "column", height: 800, width: 1024 }}
        className="[--chat-lane-inset-end:276px]"
      >
        <MessagesTimeline {...props} timelineEntries={entries} />
      </div>,
    );
    const viewport = props.listRef.current!.getScrollableNode()!;
    const lane = screen.container.querySelector<HTMLElement>("[data-timeline-root]")!;
    await vi.waitFor(() => {
      expect(screen.container.querySelector("[data-minimap-strip]")).not.toBeNull();
      const laneRect = lane.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      expect(laneRect.left - viewportRect.left).toBeLessThan(viewportRect.right - laneRect.right);
    });

    const jump = screen.buttons(/^Jump to message/)[0]!;
    await vi.waitFor(() =>
      expect(jump.getBoundingClientRect().right).toBeLessThanOrEqual(
        lane.getBoundingClientRect().left,
      ),
    );
  });

  it("moves the minimap off the chat lane when the lane shifts left without resizing", async () => {
    setup();
    const pageSize = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1600, 800);
    await using _pageSize = {
      [Symbol.asyncDispose]: () => page.viewport(pageSize.width, pageSize.height),
    };
    const props = baseProps();
    const entries = Array.from({ length: 6 }, (_, index) => [
      message(`Question ${index}`, {}, `user-${index}`),
      message(`Answer ${index}`, { role: "assistant" }, `assistant-${index}`),
    ]).flat();
    await using screen = await renderElement(
      <div
        data-chat-canvas
        style={{ display: "flex", flexDirection: "column", height: 800, width: 1600 }}
      >
        <MessagesTimeline {...props} timelineEntries={entries} />
      </div>,
    );
    const canvas = screen.container.querySelector<HTMLElement>("[data-chat-canvas]")!;
    const lane = screen.container.querySelector<HTMLElement>("[data-timeline-root]")!;
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-minimap-strip]")).not.toBeNull(),
    );
    const laneWidth = lane.getBoundingClientRect().width;

    // Opening the details card on a wide canvas moves the lane left at full width.
    canvas.style.setProperty("--chat-lane-inset-end", "740px");
    const jump = screen.buttons(/^Jump to message/)[0]!;
    await vi.waitFor(() => {
      expect(lane.getBoundingClientRect().width).toBe(laneWidth);
      expect(jump.getBoundingClientRect().right).toBeLessThanOrEqual(
        lane.getBoundingClientRect().left,
      );
    });
  });

  it("enables the minimap's next turn button on a thread restored above its bottom", async () => {
    setup();
    const base = baseProps();
    const turns = (prefix: string) =>
      Array.from({ length: 16 }, (_, index) => [
        message(`${prefix} question ${index}`, {}, `${prefix}-user-${index}`),
        message(`${prefix} answer ${index}`, { role: "assistant" }, `${prefix}-assistant-${index}`),
      ]).flat();
    const other = "environment-local:thread-minimap-restored";
    rememberTimelinePosition(
      other,
      { rowId: "entry-b-user-4", offsetWithinRow: 0, scrollOffset: 0, atEnd: false },
      false,
    );
    await using screen = await renderElement(
      <MessagesTimeline {...base} timelineEntries={turns("a")} />,
    );
    const viewport = base.listRef.current!.getScrollableNode()!;
    await vi.waitFor(() => {
      expect(viewport.scrollTop).toBeGreaterThan(0);
      expect(screen.button("Next turn")).toBeDisabled();
    });

    await screen.rerender(
      <MessagesTimeline
        {...base}
        routeThreadKey={other}
        timelineEntries={turns("b")}
        liveFollowEnabled={false}
      />,
    );
    await vi.waitFor(() => {
      const row = screen.container.querySelector('[data-timeline-row-id="entry-b-user-4"]');
      expect(row).not.toBeNull();
      expect(
        Math.abs(row!.getBoundingClientRect().top - viewport.getBoundingClientRect().top),
      ).toBeLessThanOrEqual(2);
      expect(screen.button("Next turn")).not.toBeDisabled();
    });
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
      expect(shortfalls.length).toBeGreaterThan(0);
    });

    expect(shortfalls).toEqual(shortfalls.map(() => 0));
  });

  it("puts rows back in item order soon after a continuous scroll stops", async () => {
    setup();
    const props = baseProps();
    await using screen = await renderElement(
      <MessagesTimeline
        {...props}
        timelineEntries={Array.from({ length: 120 }, (_, index) =>
          message(
            `Turn ${index}:\n\n${"x ".repeat(200)}`,
            { role: index % 2 === 0 ? "user" : "assistant" },
            `turn-${index}`,
          ),
        )}
      />,
    );
    await vi.waitFor(() => expect(screen.text()).toContain("Turn 118:"));
    using _timers = fakeTimers();
    const turnsInDomOrder = () =>
      [...screen.container.querySelectorAll("h3")].map((heading) =>
        Number(/Turn (\d+):/.exec(heading.parentElement?.textContent ?? "")?.[1]),
      );
    const viewport = props.listRef.current!.getScrollableNode()!;

    const scroll = async (by: number) => {
      for (let step = 0; step < 40; step++) {
        await act(() => {
          viewport.scrollTop += by;
          viewport.dispatchEvent(new Event("scroll"));
          vi.advanceTimersByTime(16);
        });
      }
      // Wrapping right after a scroll must still reach the first and last message.
      expect(turnsInDomOrder()[0]).toBe(0);
      expect(turnsInDomOrder().at(-1)).toBe(119);
    };

    await act(() => {
      viewport.scrollTop = 0;
      viewport.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(300);
    });
    await scroll(300);
    expect(turnsInDomOrder().filter((turn) => turn > 0 && turn < 100).length).toBeGreaterThan(0);
    await scroll(-300);

    await act(() => vi.advanceTimersByTime(300));
    const turns = turnsInDomOrder();
    expect(turns).toEqual(turns.toSorted((a, b) => a - b));
  });

  it("steps the minimap's next turn past two adjacent user messages", async () => {
    const props = baseProps();
    const reply = (id: string) => message("Reply.\n\n".repeat(120), { role: "assistant" }, id);
    const userIds = ["turn-0", "turn-1", "turn-2", "pair-a", "pair-b", "turn-3", "turn-4"];
    const entries = [
      ...["turn-0", "turn-1", "turn-2"].flatMap((id) => [message(id, {}, id), reply(`${id}-r`)]),
      message("pair-a", {}, "pair-a"),
      message("pair-b", {}, "pair-b"),
      reply("pair-b-r"),
      ...["turn-3", "turn-4"].flatMap((id) => [message(id, {}, id), reply(`${id}-r`)]),
    ];
    const session = cdp();
    await session.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    try {
      await using screen = await renderTimeline(entries, props);
      const viewport = props.listRef.current!.getScrollableNode()!;
      const strips = () => [...screen.container.querySelectorAll("[data-minimap-strip]")];
      const turnAtTop = () =>
        userIds.find((id) => {
          const row = screen.container.querySelector(`[data-message-id="${id}"]`);
          if (!row) return false;
          const offset = row.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
          return offset >= 0 && offset < 100;
        });
      await act(() => {
        void props.listRef.current!.scrollToIndex({ index: 0, animated: false });
      });
      await vi.waitFor(() => expect(strips()[0]?.getAttribute("data-in-view")).toBe("true"));

      // Clicks again while the view has not moved, as a user would.
      for (const id of userIds.slice(1)) {
        const from = turnAtTop();
        await vi.waitFor(async () => {
          if (turnAtTop() === from) await click(screen.button("Next turn"));
          expect(turnAtTop(), "turn at the top after Next turn").toBe(id);
        });
      }
    } finally {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    }
  });

  it("preserves XML-like tags and comparisons in user messages as text", async () => {
    const source = [
      'Without reading a file, do you have <global-agent-instructions scope="workspace">',
      'Before <nested data-value="a&b">inside</nested> after',
      "</global-agent-instructions> in your context?",
      "Comparison: 2 < 3 and 5 > 4.",
    ];
    await using screen = await renderTimeline([message(source.join("\n"))]);
    for (const line of source) expect(screen.text()).toContain(line);
    expect(screen.container.querySelector("global-agent-instructions, nested")).toBeNull();
  });

  it("opens at the last user message and lets go of the end when the reply overflows", async () => {
    using _settings = openThreadsAtLastUserMessage();
    const props = baseProps();
    const onIsAtEndChange = vi.fn();
    await using screen = await renderElement(
      <MessagesTimeline
        {...props}
        onIsAtEndChange={onIsAtEndChange}
        timelineEntries={[
          message("Earlier question.", {}, "question-0"),
          message("Earlier answer.\n\n".repeat(40), { role: "assistant" }, "answer-0"),
          message("Latest question.", {}, "question-1"),
          message("Latest answer.\n\n".repeat(80), { role: "assistant" }, "answer-1"),
        ]}
      />,
    );
    const viewport = props.listRef.current!.getScrollableNode()!;
    await vi.waitFor(() => {
      const question = page.getByText("Latest question.").element();
      const offset = question.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset).toBeLessThan(80);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeGreaterThan(1);
      expect(onIsAtEndChange).toHaveBeenLastCalledWith(false);
    });
    expect(screen.text()).toContain("Latest answer.");
  });

  it.each([
    { role: "assistant" as const, action: "Reply to this response" },
    { role: "user" as const, action: "Copy message" },
  ])("keeps $role message actions visible while the pointer is on their tooltip", async (row) => {
    setup();
    const at = DateTime.makeUnsafe(CREATED_AT);
    const timelineEntries =
      row.role === "user"
        ? [message("A finished message.")]
        : deriveTimelineEntriesFromVisibleTurnItems({
            visibleTurnItems: [
              v2Item("assistant_message", {
                id: "tooltip-reply",
                messageId: MessageId.make("tooltip-reply"),
                text: "A finished message.",
                streaming: false,
                startedAt: at,
                completedAt: at,
                updatedAt: at,
              }),
            ],
            optimisticMessages: [],
          });
    await using screen = await renderElement(
      <SharedTooltipProvider>
        <MessagesTimeline
          {...baseProps()}
          timelineEntries={timelineEntries}
          onReplyToResponse={() => true}
        />
      </SharedTooltipProvider>,
    );
    await userEvent.hover(page.getByText("A finished message.", { exact: true }));
    const button = await vi.waitFor(() => screen.button(row.action));
    const actions = button.closest<HTMLElement>(".transition-opacity")!;
    await expect.element(actions).toHaveStyle({ opacity: "1" });

    await userEvent.hover(button);
    const popup = await vi.waitFor(() => {
      const id = button.getAttribute("aria-describedby");
      const element = id ? document.getElementById(id) : null;
      expect(element).not.toBeNull();
      // Before its first transition the popup has no animations either, and its parent moves it.
      expect(element!.hasAttribute("data-starting-style")).toBe(false);
      expect(element!.parentElement!.getAnimations({ subtree: true })).toHaveLength(0);
      return element!;
    });
    await userEvent.hover(popup);
    await vi.waitFor(() => {
      expect(popup.matches(":hover")).toBe(true);
      expect(actions.getAnimations()).toHaveLength(0);
    });
    expect(button.getAttribute("aria-describedby")).toBe(popup.id);
    expect(getComputedStyle(actions).opacity).toBe("1");
  });

  it("renders unsafe user HTML as inert source text", async () => {
    const source =
      '<script>globalThis.__t3Xss = 1</script><img src="x" onerror="globalThis.__t3Xss = 2">';
    await using screen = await renderTimeline([message(source)]);
    expect(screen.text()).toContain(source);
    expect(screen.container.querySelector("script, img")).toBeNull();
    expect((globalThis as { __t3Xss?: number }).__t3Xss).toBeUndefined();
  });

  it("shows the spaces typed at the start of user lines, where find also matches them", async () => {
    const source = "Plan\n   Step one\n\tDetail";
    await using screen = await renderTimeline([
      message(source),
      message(source, { role: "assistant" }, "assistant-1"),
    ]);
    const [user, assistant] = screen.container.querySelectorAll<HTMLElement>(
      "[data-timeline-row-kind=message]",
    );
    expect(user?.querySelector<HTMLElement>("[data-user-message-body]")?.innerText).toBe(source);
    expect(assistant?.querySelector<HTMLElement>(".chat-markdown")?.innerText).toBe(
      "Plan Step one Detail",
    );
    const query = "   Step one";
    const indexed = [
      ...(searchableMessageSegments({ role: "user", text: source, streaming: false }) ?? []),
      ...(searchableMessageSegments({ role: "assistant", text: source, streaming: false }) ?? []),
    ];
    const ranges = collectThreadFindRanges(screen.container, query);
    expect(ranges.map(({ rowId, range }) => [rowId, range.toString()])).toEqual([
      [user?.closest("[data-timeline-row-id]")?.getAttribute("data-timeline-row-id"), `\n${query}`],
      [
        assistant?.closest("[data-timeline-row-id]")?.getAttribute("data-timeline-row-id"),
        "\nStep one",
      ],
    ]);
    expect(
      indexed.reduce((count, segment) => count + countThreadSearchOccurrences(segment, query), 0),
    ).toBe(ranges.length);
  });

  it("keeps single tildes in user paths literal without changing double tildes or assistant text", async () => {
    const source =
      "Install the skill as ~/folder-a/skills/x, then follow the guide (~/folder-a/guide.md).";
    await using screen = await renderTimeline([
      message(source),
      message("Drop ~~the old plan~~", {}, "message-2"),
      message(source, { role: "assistant" }, "assistant-1"),
    ]);
    const [user, doubleTilde, assistant] = screen.container.querySelectorAll<HTMLElement>(
      "[data-timeline-row-kind=message]",
    );
    expect(user?.textContent).toContain(source);
    expect(user?.querySelector("del")).toBeNull();
    expect(doubleTilde?.querySelector("del")?.textContent).toBe("the old plan");
    expect(assistant?.querySelector("del")?.textContent).toBe(
      "/folder-a/skills/x, then follow the guide (",
    );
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

  const revealModes = ["inline", "at-end", "delayed", "grouped-delayed", "grouped-end"];
  it.each(revealModes)("reveals %s output", async (mode) => {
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
    let outerGrowth = false;
    let routeThreadKey = props.routeThreadKey;
    const timeline = () => (
      <MessagesTimeline
        {...props}
        routeThreadKey={routeThreadKey}
        liveFollowEnabled={false}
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
          ...(outerGrowth
            ? [message("Later output\n\n".repeat(20), { role: "assistant" }, "outer-growth")]
            : []),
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
      await act(() => {
        void props.listRef.current!.scrollToIndex({ index: 6, animated: false });
      });
      await vi.waitFor(() =>
        expect(
          screen.container.querySelector('[data-timeline-row-kind="work-toggle"] button'),
        ).not.toBeNull(),
      );
      const group = () =>
        screen.container.querySelector<HTMLElement>(
          '[data-timeline-row-kind="work-toggle"] button',
        )!;
      await click(group());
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
        await click(group());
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
      await vi.waitFor(() =>
        expect(resolveTimelineIsAtEnd(props.listRef.current!.getState())).toBe(true),
      );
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

    const collapsedScrollTop = viewport.scrollTop;
    using scrollBy = vi.spyOn(viewport, "scrollBy");
    // The nested row can measure before the outer scroller gains its new range.
    if (mode === "grouped-delayed") scrollBy.mockImplementationOnce(() => {});
    await click(header());
    if (mode === "grouped-delayed") {
      await vi.waitFor(() => expect(scrollBy).toHaveBeenCalled());
      outerGrowth = true;
      await screen.rerender(timeline());
      await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(collapsedScrollTop));
    }
    if (!inline && mode !== "grouped-end") {
      await vi.waitFor(() =>
        expect(header().getBoundingClientRect().bottom).toBeLessThanOrEqual(visibleBottom() + 1),
      );
      await vi.waitFor(() => expect(screen.text()).toContain("Loading output"));
      environmentQuery.data = {
        output: { text: `${"output line\n".repeat(20)}TOOL_INPUT_END`, truncated: false },
        running: false,
      };
      await screen.rerender(timeline());
    }
    const inputEnd = () =>
      Array.from(screen.container.querySelectorAll<HTMLElement>("*")).findLast((element) =>
        element.textContent?.includes("TOOL_INPUT_END"),
      )!;
    await vi.waitFor(() =>
      expect(inputEnd().getBoundingClientRect().bottom).toBeLessThanOrEqual(visibleBottom() + 1),
    );
    await vi.waitFor(() =>
      expect(header().getBoundingClientRect().top).toBeGreaterThanOrEqual(
        viewport.getBoundingClientRect().top,
      ),
    );
  });
});

function usageLimitEntries(resetAt: string) {
  const threadId = ThreadId.make("usage-limit-thread");
  const at = DateTime.makeUnsafe(CREATED_AT);
  return deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("usage-limit"),
        item: {
          id: TurnItemId.make("usage-limit"),
          threadId,
          runId: RunId.make("usage-limit-run"),
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
          type: "error",
          status: "failed",
          failure: {
            class: "usage_limit",
            message: "You've hit your usage limit.",
            code: null,
            retryable: true,
            resetAt,
          },
        },
      },
    ],
    optimisticMessages: [],
  });
}

describe("MessagesTimeline usage limit notice", () => {
  it("labels the retry time with the viewer's timezone", async () => {
    await using screen = await renderTimeline(usageLimitEntries("2026-03-17T19:30:00.000Z"));
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(screen.text()).toMatch(/Usage limit reached\. Retry after .+\./);
    expect(screen.text()).toContain(`(${timeZone})`);
  });

  it("keeps the retry time in the named zone after the viewer's timezone changes", async () => {
    const resetAt = "2026-07-01T19:30:00.000Z";
    const session = cdp();
    await session.send("Emulation.setTimezoneOverride", { timezoneId: "Europe/Madrid" });
    try {
      {
        await using _madrid = await renderTimeline(usageLimitEntries(resetAt));
      }
      await session.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
      await using screen = await renderTimeline(usageLimitEntries(resetAt));
      const newYorkTime = new Date(resetAt).toLocaleTimeString(undefined, {
        hour: "numeric",
        minute: "2-digit",
        timeZone: "America/New_York",
      });
      expect(screen.text()).toContain(`${newYorkTime} (America/New_York)`);
    } finally {
      await session.send("Emulation.setTimezoneOverride", { timezoneId: "" });
    }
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
  it("cites selected plan text and reopens the collapsed plan at that text", async () => {
    const props = baseProps();
    const onCite = vi.fn<NonNullable<TimelineProps["onCiteAssistantText"]>>(() => true);
    const text = "Verify the mobile build";
    const plan: Entry = {
      kind: "proposed-plan",
      id: "plan-item",
      createdAt: CREATED_AT,
      proposedPlan: {
        id: PlanId.make("plan"),
        runId: RunId.make("run-plan"),
        planMarkdown: `# Release plan\n\n${"Prepare a build.\n\n".repeat(22)}${text}`,
        status: "active",
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
      },
    };
    const timeline = (citationRequest?: TimelineProps["citationRequest"]) => (
      <MessagesTimeline
        {...props}
        timelineEntries={[plan]}
        onCiteAssistantText={onCite}
        citationHistory={{ _tag: "found" }}
        citationRequest={citationRequest ?? null}
      />
    );
    await using screen = await renderElement(timeline());
    await screen.getByRole("button", { name: "Expand plan" }).click();
    await userEvent.tripleClick(screen.getByText(text));
    await page.getByRole("button", { name: "Cite selection in composer" }).click();
    const citation = onCite.mock.calls[0]?.[0];
    expect(citation).toMatchObject({ messageId: plan.id, text });
    if (!citation) throw new Error("Missing plan citation");
    await screen.getByRole("button", { name: "Collapse plan" }).click();
    await screen.rerender(timeline({ key: "return-to-plan", citation }));
    await vi.waitFor(() =>
      expect(document.querySelector("[data-citation-highlighted]")?.textContent).toContain(text),
    );
  });

  it("offers Cite for text an agent sent with send_to_user", async () => {
    const text = "The draft the next question refers to";
    await using screen = await renderTimeline(
      [
        {
          id: "sent",
          kind: "sent-message",
          createdAt: CREATED_AT,
          runId: RunId.make("run-sent"),
          text,
        },
      ],
      { onCiteAssistantText: () => true },
    );
    await expect.element(screen.getByText(text)).toHaveStyle({ pointerEvents: "auto" });
    await userEvent.tripleClick(screen.getByText(text));
    await expect
      .element(page.getByRole("button", { name: "Cite selection in composer" }))
      .toBeVisible();
  });

  it("lands a citation present at mount under StrictMode", async () => {
    await using _screen = await renderElement(
      <StrictMode>
        <MessagesTimeline
          {...baseProps()}
          timelineEntries={[
            message("A question", {}, "question"),
            message("the cited answer", { role: "assistant" }, "cited"),
          ]}
          citationRequest={CITATION_REQUEST}
          citationHistory={{ _tag: "found" }}
        />
      </StrictMode>,
      // The test router mounts route content without StrictMode's effect replay.
      { router: false },
    );
    // StrictMode replays effect cleanups on mount; the activation must survive them.
    await vi.waitFor(() =>
      expect(document.querySelector("[data-citation-highlighted]")?.textContent).toContain(
        "the cited answer",
      ),
    );
  });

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

  it("keeps the citation highlight through an IME Escape", async () => {
    await using _screen = await renderTimeline(
      [
        message("A question", {}, "question"),
        message("the cited answer", { role: "assistant" }, "cited"),
      ],
      { citationRequest: CITATION_REQUEST, citationHistory: { _tag: "found" } },
    );
    const highlighted = () => document.querySelector("[data-citation-highlighted]");
    await vi.waitFor(() => expect(highlighted()).not.toBeNull());
    const pressEscape = (init: KeyboardEventInit, prevented = false) =>
      act(() => {
        const event = new KeyboardEvent("keydown", {
          key: "Escape",
          ...init,
          bubbles: true,
          cancelable: true,
        });
        // The composer's editor prevents every plain Escape before it reaches the document.
        if (prevented) event.preventDefault();
        document.body.dispatchEvent(event);
      });

    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
      await pressEscape(init);
      expect(highlighted()).not.toBeNull();
    }
    await pressEscape({ keyCode: 27 }, true);
    expect(highlighted()).toBeNull();
  });

  it("opens the superseded attempt that folds the cited response", async () => {
    const runId = RunId.make("run-steered");
    const attempt = (id: string, ordinal: number, status: "superseded" | "running") => ({
      id: RunAttemptId.make(id),
      runId,
      attemptOrdinal: ordinal,
      rootNodeId: `node-${id}` as never,
      status,
      completedAt: null,
    });
    const superseded = attempt("attempt-1", 1, "superseded");
    const active = attempt("attempt-2", 2, "running");
    const inAttempt = (entry: Entry, entryAttempt: typeof superseded): Entry => ({
      ...entry,
      attempt: entryAttempt,
    });
    await using _screen = await renderTimeline(
      [
        inAttempt(message("Build it", { runId }, "question"), superseded),
        inAttempt(message("the cited answer", { role: "assistant", runId }, "cited"), superseded),
        inAttempt(message("Change direction", { runId }, "steer"), active),
        inAttempt(message("Current response", { role: "assistant", runId }, "current"), active),
      ],
      {
        latestRun: { runId, status: "running", startedAt: CREATED_AT, completedAt: null },
        citationRequest: CITATION_REQUEST,
        citationHistory: { _tag: "found" },
      },
    );
    await vi.waitFor(() =>
      expect(document.querySelector("[data-citation-highlighted]")?.textContent).toContain(
        "the cited answer",
      ),
    );
  });

  it("waits for cited history to load before giving up on a response outside the window", async () => {
    using toast = vi.spyOn(toastManager, "add");
    const props = baseProps();
    const citationRequest = CITATION_REQUEST;
    const recent = message("A recent question", {}, "recent");
    const timeline = (entries: Entry[], citationHistory: CitedHistory) => (
      <MessagesTimeline
        {...props}
        timelineEntries={entries}
        citationRequest={citationRequest}
        citationHistory={citationHistory}
      />
    );
    await using screen = await renderElement(timeline([recent], { _tag: "loading" }));
    await expect.element(screen.getByText("A recent question")).toBeVisible();

    await screen.rerender(
      timeline([message("the cited answer", { role: "assistant" }, "cited"), recent], {
        _tag: "found",
      }),
    );
    await expect.element(screen.getByText("the cited answer")).toBeVisible();
    expect(toast).not.toHaveBeenCalled();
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
      detailLoaded: false,
      conversationRows: [],
      workRows: [],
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
            summary={null}
            bottom={4}
            onScrollToEnd={() => follow.scrollToEnd(true)}
          />
        ) : null}
      </div>
    );
  }

  it("releases follow when a diagonal wheel over the minimap scrolls the timeline up", async () => {
    setup();
    const routeThreadKey = `environment-local:thread-wheel-${Math.random().toString(36).slice(2)}`;
    const entries = Array.from({ length: 16 }, (_, index) => [
      message(`Question ${index}`, {}, `user-${index}`),
      message(`Answer ${index}`, { role: "assistant" }, `assistant-${index}`),
    ]).flat();
    await using screen = await renderElement(
      <CitationFollowTimeline
        entries={entries}
        routeThreadKey={routeThreadKey}
        citationRequest={null}
      />,
    );
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
    const start = viewport.scrollTop;
    const reached: WheelEvent[] = [];
    const record = (event: WheelEvent) => reached.push(event);
    viewport.addEventListener("wheel", record);
    using _listener = { [Symbol.dispose]: () => viewport.removeEventListener("wheel", record) };

    await userEvent.wheel(screen.button(/^Jump to message/), { delta: { x: 180, y: -100 } });

    await vi.waitFor(() => expect(viewport.scrollTop).toBeLessThan(start));
    expect(
      reached.map((event) => [
        event.isTrusted,
        event.target instanceof Element &&
          event.target.closest('[data-testid="timeline-minimap"]') !== null,
        event.defaultPrevented,
      ]),
    ).toEqual([[true, true, false]]);
    await expect.element(screen.getByRole("button", { name: "Scroll to end" })).toBeVisible();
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

  it("falls back to the prompt's first line without a task title", async () => {
    setup();
    await using screen = await renderTimeline([
      message(AUTOMATION_PROMPT, { scheduledTaskId: TASK_ID }),
    ]);
    expect(screen.button(/^Automation/).textContent).toContain("Triage the inbox");
  });

  it("leaves ordinary user messages as full bubbles", async () => {
    setup();
    await using screen = await renderTimeline([message(AUTOMATION_PROMPT)]);
    expect(screen.buttons(/^Automation/)).toHaveLength(0);
    expect(screen.text()).toContain("Label every new issue and close duplicates.");
  });

  it("reveals a find match beyond the folded automation prompt's initial viewport", async () => {
    setup();
    const prompt = `${"Inspect the next item.\n\n".repeat(16)}Close duplicates.`;
    await using screen = await renderTimeline([message(prompt, { scheduledTaskId: TASK_ID })], {
      findExpanded: true,
      findQuery: "duplicates",
      activeFindMatch: { entryId: "entry-message-1", runId: null, occurrence: 0 },
    });
    await vi.waitFor(() =>
      expect(screen.button(/^Automation/).getAttribute("aria-expanded")).toBe("true"),
    );
    const { range } = collectThreadFindRanges(screen.container, "duplicates")[0]!;
    const details = screen.container.querySelector("[data-thread-find-text]")!;
    expect(range.getBoundingClientRect().top - details.getBoundingClientRect().top).toBeGreaterThan(
      384,
    );
    expect(range.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      details.getBoundingClientRect().bottom,
    );
  });

  it("shows edit-from-here once an automation prompt is expanded", async () => {
    setup();
    const runId = RunId.make("run-1");
    await using screen = await renderTimeline(
      [
        message(
          AUTOMATION_PROMPT,
          { scheduledTaskId: TASK_ID, runId, inputIntent: "turn_start" },
          "user-1",
        ),
        message("Done", { role: "assistant", runId }, "assistant-1"),
      ],
      {
        supportsConversationRollback: true,
        threadStartCheckpointAvailable: true,
        turnDiffSummaries: [
          {
            runId,
            checkpointTurnCount: 1,
            checkpointRef: "checkpoint-1" as never,
            status: "ready",
            files: [],
            assistantMessageId: MessageId.make("assistant-1"),
            completedAt: CREATED_AT,
          },
        ],
      },
    );
    expect(screen.buttons("Edit from here")).toHaveLength(0);
    await click(screen.button(/^Automation/));
    expect(screen.buttons("Edit from here")).toHaveLength(1);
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
    // The sender's name opens its thread in one click, without unfolding the message.
    await click(screen.button("Agent"));
    expect(onOpenThread).toHaveBeenLastCalledWith(SENDER_THREAD_ID, ENVIRONMENT_ID);
    // The linked sender shows the title it sent; the opener decides how to reach it.
    await click(screen.button("Release lead"));
    expect(onOpenThread).toHaveBeenLastCalledWith(
      SENDER_THREAD_ID,
      EnvironmentId.make("environment-linked"),
    );
    const row = screen.button("Review finished");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(screen.text()).not.toContain("drops the index");

    await click(row);
    expect(screen.text()).toContain("The migration drops the index before backfilling it.");
    await click(row);
    expect(screen.text()).not.toContain("drops the index");
  });

  it("leaves messages sent by AgentVela as full bubbles", async () => {
    setup();
    await using screen = await renderTimeline([
      message(AGENT_MESSAGE, { createdBy: "agent", creationSource: "server" }),
    ]);
    expect(screen.buttons(/^Agent/)).toHaveLength(0);
    expect(screen.text()).toContain("drops the index");
  });

  it("truncates a right-to-left folded preview from its end", async () => {
    setup();
    await using screen = await renderTimeline([
      message("הסקירה הסתיימה\n\nהמיגרציה מוחקת את האינדקס.", {
        createdBy: "agent",
        senderThreadId: SENDER_THREAD_ID,
      }),
    ]);
    const [summary] = screen.button("הסקירה הסתיימה").querySelectorAll("span");
    expect(summary?.getAttribute("dir")).toBe("rtl");
    expect(screen.button("Agent").hasAttribute("dir")).toBe(false);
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
      expect(screen.button("Checked the next file.").getAttribute("aria-expanded")).toBe("true"),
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
  it.each(["image", "file"] as const)(
    "copies only matching context records for a wordless %s attachment",
    async (kind) => {
      const attachment = {
        type: kind,
        id: "media",
        name: kind === "image" ? "photo.png" : "clip.mp4",
        mimeType: kind === "image" ? "image/png" : "video/mp4",
        sizeBytes: 100,
        downloadable: false,
      };
      const record = {
        version: 1 as const,
        ...(kind === "image" ? { kind: "image" as const } : { kind: "file" as const }),
        contextId: ComposerContextId.make("media-context"),
        label: attachment.name,
        attachmentId: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      };
      await using screen = await renderTimeline([message("", { attachments: [attachment] })]);
      expect(screen.buttons("Copy message")).toHaveLength(0);
      await screen.rerender(
        <MessagesTimeline
          {...baseProps()}
          timelineEntries={[
            message("", {
              attachments: [attachment],
              context: { version: 1, records: [{ ...record, attachmentId: "other" }] },
            }),
          ]}
        />,
      );
      expect(screen.buttons("Copy message")).toHaveLength(0);
      await screen.rerender(
        <MessagesTimeline
          {...baseProps()}
          timelineEntries={[
            message("", {
              attachments: [attachment],
              context: {
                version: 1,
                records: [
                  record,
                  {
                    ...record,
                    contextId: ComposerContextId.make("other-context"),
                    attachmentId: "other",
                  },
                ],
              },
            }),
          ]}
        />,
      );
      using write = vi.spyOn(navigator.clipboard, "write").mockResolvedValue();
      await click(screen.button("Copy message"));
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      const [item] = write.mock.calls[0]![0];
      const text = await (await item!.getType("text/plain")).text();
      const fragment = await (await item!.getType(COMPOSER_CONTEXT_CLIPBOARD_MIME)).text();
      expect(
        collectComposerContextReferences(text).map((reference) => reference.contextId),
      ).toEqual([record.contextId]);
      expect(decodeComposerContextFragment(fragment)?.records).toEqual([record]);
    },
  );

  it.each(["loadedmetadata", "loadeddata", "canplay"])(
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

  it.each(["pause", "error"])("unpins audio after %s", async (event) => {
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

  it("keeps an unavailable viewed image inside the 10rem work-log strip", async () => {
    stubbedAsset.failed = true;
    onTestFinished(() => {
      stubbedAsset.failed = false;
    });
    await using screen = await renderElement(
      <TimelineRowCtx
        value={
          {
            threadRef: { environmentId: ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") },
            workspaceRoot: "/repo",
          } as never
        }
      >
        <ViewedImagesTimelineRow
          row={{
            kind: "viewed-images",
            id: "viewed",
            createdAt: CREATED_AT,
            images: ["/repo/step-1.jpg", "/repo/step-3.jpg"].map((path) => ({
              path,
              pending: false,
            })),
          }}
        />
      </TimelineRowCtx>,
    );
    const frame = await vi.waitFor(() => {
      const element = screen.container.querySelector<HTMLElement>(
        '[data-image-gallery] [role="alert"]',
      );
      expect(element).toBeTruthy();
      return element!;
    });
    const size = await vi.waitFor(() => {
      const rect = frame.getBoundingClientRect();
      expect(rect.width).toBeGreaterThan(0);
      return rect;
    });
    expect(size.height).toBeLessThanOrEqual(161);
    expect(size.width).toBeLessThanOrEqual(285);
    expect(Math.abs(size.width / size.height - 16 / 9)).toBeLessThan(0.02);
  });

  it("holds a loading frame for an image a running Read is opening, then shows the image", async () => {
    // The file does not exist yet, so asking for it would fail.
    stubbedAsset.failed = true;
    onTestFinished(() => {
      stubbedAsset.failed = false;
      stubbedAsset.url = "";
    });
    const strip = (pending: boolean) => (
      <TimelineRowCtx
        value={
          {
            threadRef: { environmentId: ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") },
            workspaceRoot: "/repo",
          } as never
        }
      >
        <ViewedImagesTimelineRow
          row={{
            kind: "viewed-images",
            id: "viewed",
            createdAt: CREATED_AT,
            images: [{ path: "/repo/later.png", pending }],
          }}
        />
      </TimelineRowCtx>
    );
    await using screen = await renderElement(strip(true));
    const frame = await vi.waitFor(() => {
      const element = screen.container.querySelector<HTMLElement>(
        '[data-image-gallery] [role="status"]',
      );
      expect(element?.getAttribute("aria-label")).toBe("Loading image");
      return element!;
    });
    expect(screen.container.querySelector('[role="alert"]')).toBeNull();
    expect(screen.text()).not.toContain("Image unavailable");
    const size = await vi.waitFor(() => {
      const rect = frame.getBoundingClientRect();
      expect(rect.width).toBeGreaterThan(0);
      return rect;
    });
    expect(size.height).toBeLessThanOrEqual(161);
    expect(Math.abs(size.width / size.height - 16 / 9)).toBeLessThan(0.02);

    stubbedAsset.failed = false;
    stubbedAsset.url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    await screen.rerender(strip(false));
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector<HTMLImageElement>(
          '[data-image-gallery] img[alt="later.png"]',
        )?.className,
      ).not.toContain("invisible"),
    );
  });

  it("shows a viewed image once when its Read output holds the same image", async () => {
    setup();
    stubbedAsset.url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    environmentQuery.error = null;
    onTestFinished(() => {
      stubbedAsset.url = "";
      environmentQuery.data = null;
    });
    const fields = {
      id: "read-shot",
      runId: null,
      toolName: "Read",
      input: { file_path: "/repo/shot.png" },
      viewedImagePath: "/repo/shot.png",
      updatedAt: DateTime.makeUnsafe(CREATED_AT),
    };
    const fetched = v2Item("dynamic_tool", {
      ...fields,
      output: {
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", sizeBytes: 68 } },
        ],
        structuredContent: {
          type: "image",
          file: { type: "image/png", originalSize: 68, sizeBytes: 68 },
        },
      },
    }) as { item: unknown };
    environmentQuery.data = { item: fetched.item };
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [v2Item("dynamic_tool", { ...fields, outputOmitted: true })],
        optimisticMessages: [],
      }),
      { workspaceRoot: "/repo" },
    );
    await click(screen.button(/^Read/));
    await vi.waitFor(() => expect(screen.text()).toContain("/repo/shot.png"));
    expect(screen.container.querySelector('img[alt="Tool output image"]')).toBeNull();
    expect(screen.text()).not.toContain("originalSize");
    expect(screen.text()).not.toContain("No output.");
  });

  it("opens an image from an expanded tool row as a gallery of the turn's viewed images", async () => {
    stubbedAsset.url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    onTestFinished(() => {
      stubbedAsset.url = "";
    });
    const onImageExpand = vi.fn<ComponentProps<typeof MessagesTimeline>["onImageExpand"]>();
    const read = (name: string) =>
      work(`read-${name}`, {
        label: `Read ${name}`,
        toolTitle: "Read",
        tone: "tool",
        itemType: "dynamic_tool",
        toolLifecycleStatus: "completed",
        viewedImagePath: `/repo/${name}`,
      });
    await using screen = await renderTimeline(
      [read("first.png"), read("second.png"), read("third.png")],
      { onImageExpand, workspaceRoot: "/repo" },
    );
    await click(screen.button(/^Read 3 files/));
    await vi.waitFor(() => expect(screen.buttons("Read")).toHaveLength(3));
    await click(screen.buttons("Read")[1]!);
    const inRow = await vi.waitFor(() => {
      const image = [...screen.container.querySelectorAll("img")].find(
        (img) => img.alt === "second.png" && !img.closest("[data-image-gallery]"),
      );
      expect(image).toBeTruthy();
      return image!;
    });
    await click(inRow.closest<HTMLElement>("button, [role=button]")!);
    expect(onImageExpand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        index: 1,
        images: ["first.png", "second.png", "third.png"].map((name) =>
          expect.objectContaining({ name }),
        ),
      }),
    );
  });

  it("opens a file reference whose attachment also previews as an image", async () => {
    const file = {
      version: 1 as const,
      kind: "file" as const,
      contextId: ComposerContextId.make("file_photo"),
      label: "photo.jfif",
      attachmentId: "photo",
      name: "photo.jfif",
      mimeType: "application/octet-stream",
      sizeBytes: 70,
    };
    const attachment = {
      type: "file" as const,
      id: "photo",
      name: "photo.jfif",
      mimeType: "application/octet-stream",
      sizeBytes: 70,
    };
    const onFileOpen = vi.fn();
    await using screen = await renderTimeline(
      [
        message(`Look at ${formatComposerContextReference(file)} please`, {
          attachments: [attachment],
          context: { version: 1, records: [file] },
        }),
      ],
      { onFileOpen },
    );
    await click(screen.button(/^File attachment, photo\.jfif,/));
    expect(onFileOpen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "photo" }));
  });

  it("expands a photo sent as a generic file beside an image attachment", async () => {
    const previewUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const onImageExpand = vi.fn<ComponentProps<typeof MessagesTimeline>["onImageExpand"]>();
    await using screen = await renderTimeline(
      [
        message("Compare Photo.jpg and Photo.jfif", {
          attachments: [
            {
              type: "image",
              id: "jpg",
              name: "Photo.jpg",
              mimeType: "image/jpeg",
              sizeBytes: 70,
              previewUrl,
            },
            {
              type: "file",
              id: "jfif",
              name: "Photo.jfif",
              mimeType: "application/octet-stream",
              sizeBytes: 70,
              previewUrl,
            },
          ],
        }),
      ],
      { onImageExpand },
    );
    await click(screen.button("Preview Photo.jfif"));
    expect(onImageExpand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        index: 1,
        images: [
          expect.objectContaining({ name: "Photo.jpg" }),
          expect.objectContaining({ name: "Photo.jfif", mimeType: "image/jpeg" }),
        ],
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
  // Opening find is navigation; on a list already showing the thread the open
  // action navigates, so the list itself releases follow only when it starts
  // showing a thread whose find is already open.
  function renderObserved() {
    const navigations: TimelineNavigation[] = [];
    const base = baseProps();
    const element = (next: Partial<TimelineProps>) => (
      <MessagesTimeline
        {...base}
        timelineEntries={[message("Where is the sidebar fix?")]}
        onViewportAttach={(viewport) =>
          viewport.subscribe((navigation) => navigations.push(navigation))
        }
        {...next}
      />
    );
    return { navigations, element };
  }
  const released = { source: "command", releasesFollow: true };

  it("reveals the previous match in a table without scrolling a sibling table", async () => {
    setup();
    const columns = Array.from({ length: 12 }, (_, index) => `DiagnosticsColumn${index}`);
    const cells = ["needle", ...columns.slice(1, -1), "needle"];
    const table = [columns, columns.map(() => "---"), cells]
      .map((row) => `| ${row.join(" | ")} |`)
      .join("\n");
    const entry = message(`${table}\n\n${table}`);
    const props = {
      ...baseProps(),
      timelineEntries: [entry],
      liveFollowEnabled: false,
      findOpen: true,
      findExpanded: true,
      findQuery: "needle",
    };
    const element = (occurrence: number, navigationId: number) => (
      <MessagesTimeline
        {...props}
        activeFindMatch={{ entryId: entry.id, runId: null, occurrence }}
        findNavigationId={navigationId}
      />
    );
    await using screen = await renderElement(element(1, 1));
    const [viewport, sibling] = await vi.waitFor(() => {
      const tables = screen.container.querySelectorAll<HTMLElement>(
        '.chat-markdown-table-container [data-slot="scroll-area-viewport"]',
      );
      expect(tables).toHaveLength(2);
      return [tables[0]!, tables[1]!] as const;
    });
    viewport.scrollLeft = viewport.scrollWidth;
    sibling.scrollLeft = sibling.scrollWidth;
    const siblingOffset = sibling.scrollLeft;
    const clip = viewport.getBoundingClientRect();
    expect(viewport.querySelector("td")!.getBoundingClientRect().right).toBeLessThan(clip.left);
    expect(siblingOffset).toBeGreaterThan(0);

    await screen.rerender(element(0, 2));
    await vi.waitFor(() => {
      const [match] = CSS.highlights.get("t3-thread-find-active") ?? [];
      if (!(match instanceof Range)) throw new Error("Missing active match range");
      expect(match.startContainer.parentElement?.closest("td")).toBe(viewport.querySelector("td"));
      expect(match.getBoundingClientRect().left).toBeGreaterThanOrEqual(clip.left - 1);
    });
    expect(sibling.scrollLeft).toBe(siblingOffset);
  });

  it("reveals a match in a nested table clipped by the outer table", async () => {
    setup();
    const columns = Array.from({ length: 12 }, (_, index) => `<td>DiagnosticsColumn${index}</td>`);
    const entry = message(
      `<table><tbody><tr>${columns.join("")}<td><table><tbody><tr><td>needle</td></tr></tbody></table></td></tr></tbody></table>`,
      { role: "assistant" },
    );
    const props = {
      ...baseProps(),
      timelineEntries: [entry],
      liveFollowEnabled: false,
      findOpen: true,
      findExpanded: true,
      findQuery: "needle",
    };
    await using screen = await renderElement(<MessagesTimeline {...props} />);
    const outerViewport = await vi.waitFor(() => {
      const viewport = screen.container.querySelector(
        '.chat-markdown-table-container [data-slot="scroll-area-viewport"]',
      );
      const nestedCell = viewport?.querySelector("table table td");
      expect(nestedCell?.textContent).toBe("needle");
      expect(nestedCell!.getBoundingClientRect().left).toBeGreaterThan(
        viewport!.getBoundingClientRect().right,
      );
      return viewport!;
    });

    await screen.rerender(
      <MessagesTimeline
        {...props}
        activeFindMatch={{ entryId: entry.id, runId: null, occurrence: 0 }}
        findNavigationId={1}
      />,
    );
    await vi.waitFor(() => {
      const [match] = CSS.highlights.get("t3-thread-find-active") ?? [];
      if (!(match instanceof Range)) throw new Error("Missing active match range");
      const bounds = match.getBoundingClientRect();
      const clip = outerViewport.getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(clip.left - 1);
      expect(bounds.right).toBeLessThanOrEqual(clip.right + 1);
    });
  });

  it("releases follow once when it starts showing a thread whose find is open", async () => {
    setup();
    const { navigations, element } = renderObserved();
    await using screen = await renderElement(element({}));
    expect(navigations).toEqual([]);

    const other = "environment-local:thread-find-open";
    await screen.rerender(element({ routeThreadKey: other, findOpen: true }));
    expect(navigations).toEqual([released]);
    await screen.rerender(element({ routeThreadKey: other, findOpen: false }));
    await screen.rerender(element({ routeThreadKey: other, findOpen: true }));
    expect(navigations).toEqual([released]);
  });

  it("releases follow once when it mounts on a thread whose find is open", async () => {
    setup();
    const { navigations, element } = renderObserved();
    await using screen = await renderElement(element({ findOpen: true }));
    await screen.rerender(element({ findOpen: true }));
    expect(navigations).toEqual([released]);
  });

  it("still restores the position of a thread it switches to whose find is open", async () => {
    setup();
    const base = baseProps();
    const other = "environment-local:thread-find-open-positioned";
    const replies = Array.from({ length: 40 }, (_, index) =>
      message(`Reply ${index}\n\n${"line\n\n".repeat(8)}`, { role: "assistant" }, `r-${index}`),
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
      />,
    );
    const viewport = base.listRef.current!.getScrollableNode()!;
    await vi.waitFor(() => {
      const row = screen.container.querySelector('[data-timeline-row-id="entry-r-20"]');
      expect(row).not.toBeNull();
      expect(
        Math.abs(row!.getBoundingClientRect().top - viewport.getBoundingClientRect().top),
      ).toBeLessThanOrEqual(2);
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
    [
      "  Lead   **bold**\n\n   *em*  `code`  \n\n- one\n-   two\n\n> quote\n> more\n\ntrail   ",
      [["text", "Lead bold em code one two quote more trail"]],
    ],
    [
      "$a$ starts, ends with $b$",
      [
        ["inlineMath", "a"],
        ["text", " starts, ends with "],
        ["inlineMath", "b"],
      ],
    ],
    [
      "before   $x$\n\n$$\ny\n$$\n\n   after",
      [
        ["text", "before "],
        ["inlineMath", "x"],
        ["text", " "],
        ["inlineMath", "y"],
        ["text", " after"],
      ],
    ],
    [
      "a *b*$c$**d** e",
      [
        ["text", "a b"],
        ["inlineMath", "c"],
        ["text", "d e"],
      ],
    ],
    [
      "$a$![](x.png)$b$",
      [
        ["inlineMath", "a"],
        ["text", ""],
        ["inlineMath", "b"],
      ],
    ],
    [
      "| a | b |\n| - | - |\n| $x$ | y  z |",
      [
        ["text", "a b "],
        ["inlineMath", "x"],
        ["text", " y z"],
      ],
    ],
    [
      'See [a  link](https://example.com "t") ![alt   text](img.png) <b>bold</b> <!-- c -->\n\n[ref]: https://example.com\n\n:::note\nbody\n:::',
      [["text", "See a link alt text bold :::note body :::"]],
    ],
    [
      "line one\r\nline two\r\n\r\nnext  nbsp　wide 😀𝑥 end",
      [["text", "line one line two next nbsp wide 😀𝑥 end"]],
    ],
    [
      `${"x".repeat(THOUGHT_PREVIEW_MAX_LENGTH - 1)}😀 tail`,
      [["text", "x".repeat(THOUGHT_PREVIEW_MAX_LENGTH - 1)]],
    ],
    ["\\$5 and \\$6, \\*not em\\*", [["text", "$5 and $6, *not em*"]]],
    ["hard  \nbreak\\\nagain", [["text", "hard break again"]]],
    ["<div>only html</div>", [["text", "Reasoning"]]],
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

  it("does not split a surrogate pair at the reasoning preview source limit", async () => {
    setup();
    const prefix = `[l](${"u".repeat(8_100)}) `;
    const filler = "c".repeat(THOUGHT_PREVIEW_SOURCE_MAX_LENGTH - 1 - prefix.length);
    await using screen = await renderTimeline(
      [
        work("thought-1", {
          label: "Thinking",
          tone: "thinking",
          itemType: "reasoning",
          toolLifecycleStatus: "inProgress",
          detail: `${prefix}${filler}😀 tail`,
        }),
      ],
      { isWorking: true },
    );
    await vi.waitFor(() => {
      expect(screen.text()).toContain(`l ${filler}`);
    });
    expect(screen.text()).not.toContain("\uFFFD");
  });
});

it("renders automatic compaction as one live divider that finishes with its reason and token delta", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const prompt = fixture.visibleTurnItems[3]!;
  const assistant = fixture.visibleTurnItems[5]!;
  if (prompt.item.type !== "user_message" || assistant.item.type !== "assistant_message") {
    throw new Error("Expected streaming fixture messages");
  }
  const promptItem = prompt.item;
  const compaction = {
    ...assistant,
    item: {
      ...assistant.item,
      type: "compaction" as const,
      driver: null,
      beforeTokenCount: 899_000,
    },
  };
  const entries = (completed: boolean) =>
    deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        {
          ...prompt,
          item: { ...promptItem, text: "/compact", idleCompaction: "beforeCacheExpires" },
        },
        {
          ...compaction,
          item: {
            ...compaction.item,
            status: completed ? "completed" : "running",
            afterTokenCount: completed ? 19_000 : undefined,
          },
        },
      ],
      optimisticMessages: [],
    });
  const props = baseProps();
  const ui = (completed: boolean) => (
    <MessagesTimeline
      {...props}
      timelineEntries={entries(completed)}
      isWorking={!completed}
      isCompacting={!completed}
      activeTurnStartedAt={fixture.time(5)}
      latestRun={{
        runId: fixture.runId,
        status: completed ? "completed" : "running",
        startedAt: fixture.time(5),
        completedAt: completed ? fixture.time(9) : null,
      }}
    />
  );
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  await using screen = await render(ui(false), { container });
  await expect
    .element(screen.getByRole("separator", { name: "Compacting before the cache expires…" }))
    .toBeVisible();
  expect(container.textContent).not.toContain("/compact");
  expect(container.textContent).not.toContain("Thinking");
  expect(container.textContent).not.toContain("Working");
  expect(container.querySelectorAll('[role="separator"]')).toHaveLength(1);
  await screen.rerender(ui(true));
  await expect
    .element(
      screen.getByRole("separator", {
        name: "Auto-compacted before cache expiry 899K → 19K tokens",
      }),
    )
    .toBeVisible();
  expect(container.querySelectorAll('[role="separator"]')).toHaveLength(1);
  expect(container.textContent).not.toContain("Compacting before");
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

it("shows a character a screen would not draw at the very end of an approval", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const cases = [
    ["ls\r", "ls\\r", "\\r"],
    ["ls\r\n", "ls\\r\n", "\\r"],
    ["ls\n\r", "ls\n\\r", "\\r"],
    ["ls\u200D", "lsU+200D", "U+200D"],
    ["\r\u200D\u001B", "\\rU+200D\\e", "\\rU+200D\\e"],
  ] as const;
  await using screen = await renderElement(
    <MessagesTimeline
      {...baseProps()}
      timelineEntries={[]}
      pendingApprovals={cases.map(([detail], index) => ({
        requestId: RuntimeRequestId.make(`end-${index}`),
        requestKind: "command",
        createdAt: fixture.time(6),
        detail,
        responseCapability: "live",
      }))}
      canOperateThread
      onRespondToApproval={async () => {}}
    />,
  );
  const cards = [
    ...screen.container.querySelectorAll<HTMLElement>(
      '[role="group"][aria-label="Command approval"]',
    ),
  ];
  expect(cards).toHaveLength(cases.length);
  for (const [index, [, text, name]] of cases.entries()) {
    const detail = cards[index]!.querySelector<HTMLElement>('[data-approval-detail="complete"]')!;
    expect(detail.textContent).toBe(text);
    // The name is the last element of the text, tinted, and takes up room on the screen.
    const last = detail.querySelector<HTMLElement>("span:last-of-type")!;
    expect(last.textContent).toBe(name);
    await expect.element(last).toBeVisible();
    expect(last.getBoundingClientRect().width).toBeGreaterThan(0);
  }
});

it("shows AgentVela's push hooks approval as its own question and another server's as before", async () => {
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
  const ui = (overrides: Partial<TimelineProps> = {}) => (
    <MessagesTimeline
      {...props}
      timelineEntries={entries()}
      pendingApprovals={approvals}
      canOperateThread
      onRespondToApproval={onRespondToApproval}
      isWorking
      runningRunId={fixture.runId}
      {...overrides}
    />
  );
  await using screen = await renderElement(ui());
  await expect.element(screen.getByRole("group", { name: "Command approval" })).toBeVisible();
  await expect
    .element(screen.getByRole("group", { name: "App permission approval" }))
    .toBeVisible();
  await expect.element(screen.getByText(approvals[0]!.detail!, { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Needs permission to run the command")).toBeVisible();
  await vi.waitFor(() => {
    expect(
      getComputedStyle(screen.getByLabelText("Command", { exact: true }).element()).userSelect,
    ).toBe("text");
    expect(
      getComputedStyle(screen.getByText("Needs permission to run the command").element())
        .userSelect,
    ).toBe("text");
  });
  await expect.element(screen.getByText("Safari", { exact: true })).toBeVisible();
  await click(screen.button("Why am I being asked this?"));
  await expect.element(page.getByText(/an ask rule in the agent's own settings/)).toBeVisible();
  await click(screen.button("Why am I being asked this?"));
  await click(screen.buttons("More approval options")[1]!);
  await expect.element(page.getByRole("menuitem", { name: "Always allow Safari" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Always allow Safari" }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(appRequest, "acceptAlways");
  await click(screen.buttons("More approval options")[0]!);
  await expect.element(page.getByRole("menuitem", { name: "Cancel", exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "Always allow this session" }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(commandRequest, "acceptForSession");
  await click(screen.button("Decline"));
  expect(onRespondToApproval).toHaveBeenLastCalledWith(commandRequest, "decline");
  await click(screen.button("Allow once"));
  expect(onRespondToApproval).toHaveBeenLastCalledWith(appRequest, "accept");
  for (const timelineEntries of [entries(), []]) {
    await screen.rerender(
      ui({ timelineEntries, heldApprovalRequestIds: new Set([commandRequest]) }),
    );
    await expect
      .element(screen.getByRole("group", { name: "Command approval" }))
      .not.toBeInTheDocument();
    await vi.waitFor(() => expect(screen.buttons("Approve")).toHaveLength(0));
    await expect
      .element(screen.getByRole("button", { name: "Allow once", exact: true }))
      .toBeVisible();
    await screen.rerender(ui({ timelineEntries }));
    await expect.element(screen.getByRole("group", { name: "Command approval" })).toBeVisible();
    await vi.waitFor(() => expect(screen.buttons("Approve")).toHaveLength(1));
  }
  await screen.rerender(ui({ timelineEntries: [], isWorking: false }));
  await expect.element(screen.getByRole("group", { name: "Command approval" })).toBeVisible();
  await click(screen.button("Approve"));
  expect(onRespondToApproval).toHaveBeenLastCalledWith(commandRequest, "accept");
  await click(screen.button("Deny"));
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
  await expect.element(screen.getByRole("button", { name: "Approve", exact: true })).toBeDisabled();
  await vi.waitFor(() =>
    expect(
      screen.buttons("More approval options").every((button) => button.hasAttribute("disabled")),
    ).toBe(true),
  );
  await screen.rerender(ui({ respondingRequestIds: [commandRequest] }));
  await expect.element(screen.getByRole("button", { name: "Approve", exact: true })).toBeDisabled();
  await expect
    .element(screen.getByRole("button", { name: "Allow once", exact: true }))
    .toBeEnabled();
  await screen.rerender(
    ui({ pendingApprovals: [{ ...approvals[0]!, responseCapability: "not_resumable" }] }),
  );
  await expect
    .element(screen.getByText("Provider process is gone. Interrupt or restart the run to respond."))
    .toBeVisible();
  await vi.waitFor(() => expect(screen.buttons("Approve")).toHaveLength(0));
  await screen.rerender(
    ui({ pendingApprovals: [], timelineEntries: entries(true), isWorking: false }),
  );
  await expect
    .element(screen.getByRole("group", { name: "Command approval" }))
    .not.toBeInTheDocument();
  await vi.waitFor(() => expect(screen.text()).not.toContain("Waiting for approval"));
  await screen.getByRole("button", { expanded: false }).click();
  await expect
    .element(screen.getByRole("button", { name: approvals[0]!.detail!, exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Open the current tab", exact: true }))
    .toBeVisible();
});

it("opens adjacent subagent previews without repeating the hover delay", async () => {
  const entries = ["Review implementation", "Check edge cases"].map((title, index) => ({
    kind: "event" as const,
    id: `hover-agent-${index}`,
    createdAt: CREATED_AT,
    projectedItem: v2Item("subagent", {
      id: `hover-item-${index}`,
      subagentId: `hover-agent-${index}`,
      title,
      providerInstanceId: "codex",
      driver: "codex",
      origin: "app_owned",
      childThreadId: `child-${index}`,
      result: `Result for ${title}`,
    }),
  }));
  await using screen = await renderTimeline(entries);
  await screen.getByRole("button", { name: /Worked for/ }).click();
  using _timers = fakeTimers();
  const first = screen.getByRole("button", { name: "Open Review implementation" });
  const second = screen.getByRole("button", { name: "Open Check edge cases" });
  await userEvent.hover(first);
  await act(() => vi.advanceTimersByTime(200));
  expect(first.element()).toHaveAttribute("data-popup-open");
  await userEvent.hover(second);
  await act(() => vi.advanceTimersByTime(1));
  expect(second.element()).toHaveAttribute("data-popup-open");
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

it("keeps the selected minimap turn on assistive activation without pointer coordinates", async () => {
  const onSelect = vi.fn();
  const items = Array.from({ length: 4 }, (_, index) => ({
    id: `turn-${index}`,
    rowIndex: index,
    userText: `Prompt ${index + 1}`,
    assistantText: null,
  }));
  const ref = createRef<{
    setCurrentIndex(index: number | null): void;
    setAtEnd(atEnd: boolean): void;
    step(direction: "next" | "previous"): boolean;
  }>();
  await using _screen = await render(
    <div style={{ position: "relative", height: "240px", width: "200px" }}>
      <TimelineMinimap
        ref={ref}
        hasPersistentGutter
        hitStrip={{ left: 0, width: 24 }}
        items={items}
        stripMap={new Map()}
        scrollNode={document.body}
        onSelect={onSelect}
      />
    </div>,
    { router: false },
  );
  const button = document.querySelector<HTMLButtonElement>(
    'button[aria-label^="Jump to message"]',
  )!;
  await act(() => ref.current?.setCurrentIndex(2));
  await act(() => button.focus());
  // The accessibility API dispatches activation with no pointer coordinates.
  await act(() => button.click());
  expect(onSelect).toHaveBeenLastCalledWith(items[2]);
  expect(document.activeElement).toBe(button);
  // Escape clears the preview but leaves focus here, so Enter and Space still pick a turn.
  for (const key of ["{Enter}", " "]) {
    onSelect.mockClear();
    await userEvent.keyboard("{Escape}");
    await userEvent.keyboard(key);
    expect(onSelect).toHaveBeenLastCalledWith(items[2]);
  }
});

it("captures rendered opening text when replying to a formatted response in a popped-out panel", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=640,height=480");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };

  const markdown = "## Summary\n\nFixed **clamp** in [foo.ts](https://example.com).";
  const at = DateTime.makeUnsafe(CREATED_AT);
  const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      v2Item("assistant_message", {
        id: "popout-reply",
        messageId: MessageId.make("popout-reply"),
        text: markdown,
        streaming: false,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
      }),
    ],
    optimisticMessages: [],
  });

  const replies: ResponseContextRecord[] = [];
  await using _screen = await render(
    createPortal(
      <PortalContainerProvider value={popoutWindow.document.body}>
        <div style={{ height: "600px", width: "600px", display: "flex", flexDirection: "column" }}>
          <MessagesTimeline
            {...baseProps()}
            timelineEntries={timelineEntries}
            onReplyToResponse={(record) => {
              replies.push(record);
              return true;
            }}
          />
        </div>
      </PortalContainerProvider>,
      popoutWindow.document.body,
    ),
  );

  const replyButton = await vi.waitFor(() => {
    const button = popoutWindow.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Reply to this response"]',
    );
    expect(button).not.toBeNull();
    expect(popoutWindow.document.querySelector("[data-assistant-citation-source]")).not.toBeNull();
    return button!;
  });
  await click(replyButton);

  expect(replies).toHaveLength(1);
  const citation = replies[0]!.citation;
  expect(citation.text).toBe("Summary\n\n\nFixed clamp in foo.ts.");
  expect(findAssistantCitationSourceAnchor(popoutWindow.document, citation)).not.toBeNull();
});

it("copies a user message with its context chip from a popped-out panel", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=640,height=480");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };

  const context = buildMessageContext({
    terminalContexts: [
      {
        id: "term-popout-1",
        threadId: ThreadId.make("thread-1"),
        createdAt: CREATED_AT,
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "echo popout-context-ok",
      },
    ],
    reviewComments: [],
    previewAnnotations: [],
  })!;
  const record = context.records[0]!;
  const text = `Check ${formatComposerContextReference(record)} please`;
  const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      v2Item("user_message", {
        messageId: MessageId.make("popout-user"),
        text,
        context,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        updatedAt: DateTime.makeUnsafe(CREATED_AT),
      }),
    ],
    optimisticMessages: [],
  });
  await using _screen = await render(
    createPortal(
      <PortalContainerProvider value={popoutWindow.document.body}>
        <div style={{ height: "600px", width: "600px", display: "flex", flexDirection: "column" }}>
          <MessagesTimeline {...baseProps()} timelineEntries={timelineEntries} />
        </div>
      </PortalContainerProvider>,
      popoutWindow.document.body,
    ),
  );
  const paragraph = await vi.waitFor(() => {
    const match = [...popoutWindow.document.querySelectorAll("p")].find(
      (node) => node.textContent?.includes("Check") && node.textContent.includes("please"),
    );
    expect(match).toBeDefined();
    return match!;
  });
  const range = popoutWindow.document.createRange();
  range.selectNodeContents(paragraph);
  popoutWindow.getSelection()!.removeAllRanges();
  popoutWindow.getSelection()!.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(
    new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData }),
  );

  expect(clipboardData.getData("text/plain")).toBe(text);
  expect(
    decodeComposerContextFragment(clipboardData.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME))?.records,
  ).toEqual([record]);
});

it("focuses the secret input and respects owning-window text selection in a popped-out panel", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=640,height=480");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };

  const at = DateTime.makeUnsafe(CREATED_AT);
  const item = {
    id: TurnItemId.make("secret-popout-1"),
    threadId: ThreadId.make("thread-secret-popout"),
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "running" as const,
    title: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
    type: "secret_request" as const,
    label: "DEPLOY_TOKEN",
    reason: "Needed to deploy.",
    secretStatus: "pending" as const,
  };

  await using _popoutScreen = await render(
    createPortal(
      <PortalContainerProvider value={popoutWindow.document.body}>
        <SecretRequestCard environmentId={ENVIRONMENT_ID} item={item} visibility="local" />
      </PortalContainerProvider>,
      popoutWindow.document.body,
    ),
    { router: false },
  );

  const input = popoutWindow.document.querySelector<HTMLInputElement>('input[type="password"]');
  const reason = [...popoutWindow.document.querySelectorAll<HTMLElement>("p")].find((node) =>
    node.textContent?.includes("Needed to deploy."),
  );
  if (!input || !reason) throw new Error("expected pop-out secret input and reason");

  // Non-collapsed selection in the main window must not block clicking the card in the pop-out.
  const mainNote = document.body.appendChild(document.createElement("p"));
  mainNote.textContent = "Main window selection";
  using _mainNote = {
    [Symbol.dispose]: () => {
      window.getSelection()?.removeAllRanges();
      mainNote.remove();
    },
  };
  const mainRange = document.createRange();
  mainRange.selectNodeContents(mainNote);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(mainRange);

  await click(reason);
  expect(popoutWindow.document.activeElement).toBe(input);

  // Selecting text inside the pop-out card's reason must not steal focus back to the input.
  input.blur();
  window.getSelection()?.removeAllRanges();
  const popoutRange = popoutWindow.document.createRange();
  popoutRange.selectNodeContents(reason);
  popoutWindow.getSelection()?.removeAllRanges();
  popoutWindow.getSelection()?.addRange(popoutRange);

  await click(reason);
  expect(popoutWindow.document.activeElement).not.toBe(input);
  expect(popoutWindow.getSelection()?.isCollapsed).toBe(false);
});

it("fills a secret request field that holds only whitespace from a composer paste", async () => {
  const at = DateTime.makeUnsafe(CREATED_AT);
  const threadId = ThreadId.make("thread-secret-whitespace");
  const item = {
    id: TurnItemId.make("secret-whitespace-1"),
    threadId,
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "running" as const,
    title: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
    type: "secret_request" as const,
    label: "DEPLOY_TOKEN",
    reason: "Needed to deploy.",
    secretStatus: "pending" as const,
  };

  await using _screen = await render(
    <SecretRequestCard environmentId={ENVIRONMENT_ID} item={item} visibility="local" />,
    { router: false },
  );

  const input = document.querySelector<HTMLInputElement>('input[type="password"]');
  if (!input) throw new Error("expected secret input");
  await userEvent.type(input, "   ");
  expect(input.value).toBe("   ");
  const save = [...document.querySelectorAll<HTMLButtonElement>('button[type="submit"]')][0];
  expect(save?.disabled).toBe(true);

  // Save treats the field as empty, so a paste from the composer should fill it too.
  const filled = await act(() =>
    fillPendingSecretRequest(ENVIRONMENT_ID, threadId, "sk-test-dummy-value"),
  );
  expect(filled).toBe(true);
  expect(input.value).toBe("sk-test-dummy-value");
});
